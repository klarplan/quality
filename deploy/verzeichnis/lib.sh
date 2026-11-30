#!/usr/bin/env bash
# lib.sh — Runner-Seite der Deploy-Bibliothek. deploy.sh lädt die Datei per
# source, nach remote.sh. Alles, was auf dem Ziel läuft, steht in remote.sh.

# ---------- Aufruf ----------
usage() {
  printf '%s\n' \
    'Aufruf: bin/deploy check    <staging|production>' \
    '        bin/deploy deploy   <staging|production> [--dry-run]' \
    '        bin/deploy rollback <staging|production> [<release-id>] [--with-db]' \
    '        bin/deploy status   <staging|production>' >&2
  exit 2
}

# args_lesen <args…> — setzt BEFEHL, ARG_UMGEBUNG, ARG_RELEASE, WITH_DB, DRY_RUN.
args_lesen() {
  BEFEHL="${1:-}"
  ARG_UMGEBUNG="${2:-}"
  ARG_RELEASE=""
  WITH_DB=0
  DRY_RUN=0
  case "$BEFEHL" in
    check | deploy | rollback | status) ;;
    -h | --help | help | "") usage ;;
    *)
      printf '    FEHLER: unbekannter Befehl %s\n' "$BEFEHL" >&2
      usage
      ;;
  esac
  case "$ARG_UMGEBUNG" in
    staging | production) ;;
    *)
      printf '    FEHLER: Umgebung fehlt oder ist unbekannt: staging oder production\n' >&2
      usage
      ;;
  esac
  shift 2
  local a
  for a in "$@"; do
    case "$a" in
      --with-db) WITH_DB=1 ;;
      --dry-run) DRY_RUN=1 ;;
      --*)
        printf '    FEHLER: unbekannte Option %s\n' "$a" >&2
        usage
        ;;
      *) ARG_RELEASE="$a" ;;
    esac
  done
}

# ---------- Konfiguration ----------
conf_laden() {
  REPO="${DEPLOY_REPO:-$PWD}"
  CONF="$REPO/deploy.conf"
  [ -f "$CONF" ] || die "deploy.conf fehlt in $REPO"
  # shellcheck source=/dev/null
  . "$CONF"
  umgebung_setzen "$ARG_UMGEBUNG"
  LAUF_ID="$(date -u +%Y%m%d%H%M%S)-$$"
  WERKZEUG="$STATE/lauf/$LAUF_ID"
  local n_ziel="${PRAEFIX}_ZIEL" n_url="${PRAEFIX}_URL"
  ZIEL="${!n_ziel}"
  URL="${!n_url}"
  QUALITY="${QUALITY:-$QUALITY_ROOT/bin/quality}"
  quelle_normalisieren
}

# quelle_normalisieren — QUELLE ohne ./ am Anfang und / am Ende. Leer heisst
# Repo-Root. Ein absoluter Pfad oder ein Segment .. bricht ab.
quelle_normalisieren() {
  QUELLE="${QUELLE:-}"
  while [ "${QUELLE#./}" != "$QUELLE" ]; do QUELLE="${QUELLE#./}"; done
  while [ "${QUELLE%/}" != "$QUELLE" ]; do QUELLE="${QUELLE%/}"; done
  [ "$QUELLE" = . ] && QUELLE=""
  # "/$QUELLE/" beginnt mit // genau dann, wenn QUELLE absolut ist.
  case "/$QUELLE/" in
    //?* | */../*) die "QUELLE muss ein Pfad relativ zum Repo sein, ohne .. : $QUELLE" ;;
  esac
}

# quelle_pruefen — QUELLE muss im geprüften Commit ein Verzeichnis sein.
quelle_pruefen() {
  [ -n "$QUELLE" ] || return 0
  local typ
  typ="$(git -C "$REPO" cat-file -t "$COMMIT:$QUELLE" 2>/dev/null)" ||
    die "QUELLE $QUELLE fehlt in Commit ${COMMIT:0:7}"
  [ "$typ" = tree ] || die "QUELLE $QUELLE ist kein Verzeichnis in Commit ${COMMIT:0:7}"
  ok "Release-Wurzel: $QUELLE/"
}

# ---------- Notweg ----------
# deploy und rollback laufen nur auf dem Deploy-Runner. Lokal braucht es einen Grund.
notweg_pruefen() {
  case "$BEFEHL" in check | status) return 0 ;; esac
  if [ "${GITHUB_ACTIONS:-}" = true ]; then return 0; fi
  [ -n "${DEPLOY_NOTFALL:-}" ] ||
    die "$BEFEHL läuft nur über den Knopf in GitHub. Notweg: DEPLOY_NOTFALL=\"<Grund>\" bin/deploy $BEFEHL $UMGEBUNG"
  warn "NOTWEG: lokaler Lauf. Grund: $DEPLOY_NOTFALL"
}

# ---------- Transport ----------
# ziel <befehl> [args] — führt remote.sh auf dem Ziel aus.
ziel() {
  local skript="$WERKZEUG/remote.sh"
  if [ "$ZIEL" = lokal ]; then
    bash "$skript" "$@"
  else
    local cmd a
    cmd="bash $(printf '%q' "$skript")"
    for a in "$@"; do cmd="$cmd $(printf '%q' "$a")"; done
    ssh -o BatchMode=yes -o ConnectTimeout=20 "$ZIEL" "$cmd"
  fi
}

# ziel_pfad <pfad> — Pfad in der Schreibweise von rsync.
ziel_pfad() {
  if [ "$ZIEL" = lokal ]; then printf '%s' "$1"; else printf '%s:%s' "$ZIEL" "$1"; fi
}

# ziel_rsync <rsync-args…> — rsync mit SSH ohne Terminal.
ziel_rsync() {
  if [ "$ZIEL" = lokal ]; then
    rsync "$@"
  else
    rsync -e 'ssh -o BatchMode=yes -o ConnectTimeout=20' "$@"
  fi
}

# push_tools — remote.sh, deploy.conf und umgebung.env nach
# <BASIS>/.deploy/lauf/<LAUF_ID>/. Jeder Lauf hat sein eigenes Verzeichnis. So
# überschreibt ein zweiter Lauf nie die Werkzeuge eines laufenden.
push_tools() {
  local tmp
  tmp="$(mktemp -d)"
  mkdir -p "$tmp/lauf/$LAUF_ID"
  cp "$DEPLOY_LIB/remote.sh" "$CONF" "$tmp/lauf/$LAUF_ID/"
  printf 'UMGEBUNG=%q\nLAUF_ID=%q\n' "$UMGEBUNG" "$LAUF_ID" >"$tmp/lauf/$LAUF_ID/umgebung.env"
  ziel_rsync -r "$tmp/" "$(ziel_pfad "$STATE/")" ||
    die "Werkzeuge nicht auf das Ziel kopiert. Gibt es BASIS $BASIS?"
  rm -rf "$tmp"
  GEPUSHT=1
}

# ---------- Stufe 1: Preflight ----------
preflight_lokal() {
  step "Preflight"
  local t
  for t in git rsync curl tar; do command -v "$t" >/dev/null || die "$t fehlt"; done
  git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1 || die "$REPO ist kein Git-Repo"

  local dirty
  dirty="$(git -C "$REPO" status --porcelain)"
  [ -z "$dirty" ] || die "uncommittete Änderungen im Arbeitsbaum. Ausgeliefert wird nur ein Commit auf main."

  git -C "$REPO" fetch -q origin main || die "git fetch origin main fehlgeschlagen"
  COMMIT="$(git -C "$REPO" rev-parse HEAD)"
  local origin_sha tag
  origin_sha="$(git -C "$REPO" rev-parse origin/main)"
  if [ "$COMMIT" != "$origin_sha" ]; then
    tag="$(git -C "$REPO" describe --tags --exact-match HEAD 2>/dev/null || true)"
    if [ -z "$tag" ] || ! git -C "$REPO" ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null 2>&1; then
      die "HEAD ($COMMIT) ist nicht origin/main ($origin_sha) und kein Tag auf origin"
    fi
    ok "Quelle: Tag $tag ($COMMIT)"
  else
    ok "Quelle: main == origin/main ($COMMIT)"
  fi
  quelle_pruefen
}

# ---------- Stufe 2: Gate ----------
gate() {
  step "Gate: quality deploy-check"
  GATE_ZEILE="$(cd "$REPO" && "$QUALITY" deploy-check HEAD --wait 900)" || {
    [ -z "${GATE_ZEILE:-}" ] || log "$GATE_ZEILE"
    die "Gate nicht grün. Deploy abgebrochen."
  }
  log "$GATE_ZEILE"
}


# ---------- Stufe 3: Build ----------
# Ausgeliefert wird git archive des geprüften Commits, nie der Arbeitsbaum.
# Mit QUELLE exportiert git archive nur diesen Unterbaum. Er ist die Wurzel des Release.
build() {
  step "Build $ID"
  # Auf einem GitHub-Runner liegt der Export unter RUNNER_TEMP, also auf der Platte.
  # /tmp ist auf Ubuntu ab 25.10 ein tmpfs im RAM. Dort füllte BUILD_LOKAL
  # (npm ci, webpack) den Speicher des Deploy-Runners (OOM am 30.11.2026).
  EXPORT="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/deploy-export.XXXXXX")"
  # mktemp -d legt 0700 an. rsync -p überträgt den Modus auf releases/<id>.
  # Mit 0700 durchquert der Webserver die Instanz nicht und liefert 404.
  chmod 755 "$EXPORT" || die "chmod auf den Export fehlgeschlagen"
  local baum="$COMMIT"
  [ -z "$QUELLE" ] || baum="$COMMIT:$QUELLE"
  git -C "$REPO" archive --format=tar "$baum" | tar -x -C "$EXPORT" || die "git archive fehlgeschlagen"
  if [ -n "${BUILD_LOKAL:-}" ]; then
    log "BUILD_LOKAL: $BUILD_LOKAL"
    (cd "$EXPORT" && bash -euo pipefail -c "$BUILD_LOKAL") || die "BUILD_LOKAL fehlgeschlagen"
  fi
  release_schreiben
  ok "Artefakt aus $COMMIT gebaut"
}

# ausloeser — wer den Lauf gestartet hat, in einer Zeile.
ausloeser() {
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    printf 'github:%s %s/%s/actions/runs/%s' "${GITHUB_ACTOR:-?}" "${GITHUB_SERVER_URL:-}" \
      "${GITHUB_REPOSITORY:-}" "${GITHUB_RUN_ID:-}"
  else
    printf 'notfall:%s@%s %s' "$(id -un)" "$(hostname -s 2>/dev/null || hostname)" "${DEPLOY_NOTFALL:-}" | tr '\n' ' '
  fi
}

release_schreiben() {
  {
    echo "release=$ID"
    echo "commit=$COMMIT"
    echo "umgebung=$UMGEBUNG"
    echo "zeit=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "ausloeser=$(ausloeser)"
    echo "gate=$(printf '%s' "${GATE_ZEILE:-}" | tr '\n' ' ')"
  } >"$EXPORT/RELEASE"
}

# ---------- Stufe 5: Stage ----------
# rsync_args — gemeinsame Argumente für Stage und Dry-Run.
# git archive gibt jeder Datei die Zeit des Commits. Darum vergleicht rsync den
# Inhalt (--checksum) und übernimmt die Zeit nicht (-rlpD statt -a). Mit -t
# verlinkte --link-dest nie, denn die Zeit ändert sich mit jedem Commit.
rsync_args() {
  RSYNC_ARGS=(-rlpD --delete --checksum)
  local ex
  for ex in ${RSYNC_EXCLUDES:-}; do RSYNC_ARGS+=("--exclude=$ex"); done
}

# live_da — Exit 0, wenn auf dem Ziel eine Instanz läuft, 1, wenn nicht.
# Jeder andere Code (SSH 255) ist ein Fehler, keine fehlende Instanz.
live_da() {
  local rc=0
  ziel live_vorhanden || rc=$?
  case "$rc" in
    0) return 0 ;;
    1) return 1 ;;
    *) die "Ziel nicht erreichbar (Code $rc). Abbruch, bevor etwas geändert wird." ;;
  esac
}

stage() {
  step "Stage $ID nach $RELEASES/$ID"
  ziel vorbereiten "$ID"
  # Bis zum Umschalten gilt der Stage als offen. Scheitert der Lauf, verwirft aufraeumen ihn.
  STAGE_ID="$ID"
  rsync_args
  if live_da; then
    # --link-dest: unveränderte Dateien werden Hardlinks auf die laufende Instanz.
    RSYNC_ARGS+=("--link-dest=$LIVE/")
  fi
  ziel_rsync "${RSYNC_ARGS[@]}" "$EXPORT/" "$(ziel_pfad "$RELEASES/$ID/")" || die "rsync in den Stage fehlgeschlagen"
  ziel stage "$ID"
}

dry_run() {
  step "Dry-Run: Vergleich mit der laufenden Instanz"
  rsync_args
  if live_da; then
    ziel_rsync -n -i "${RSYNC_ARGS[@]}" "$EXPORT/" "$(ziel_pfad "$LIVE/")"
  else
    log "keine laufende Instanz. Der erste Deploy liefert $(find "$EXPORT" -type f | wc -l | tr -d ' ') Dateien aus."
  fi
  ok "Dry-Run fertig. Nichts verändert."
}

# ---------- Stufe 8: Smoke-Test ----------
# smoke — SMOKE_CHECKS gegen URL. Rückgabe != 0 bei jeder Abweichung.
smoke() {
  step "Smoke-Test $URL"
  [ -n "${SMOKE_CHECKS:-}" ] || {
    warn "SMOKE_CHECKS ist leer. Kein Smoke-Test."
    return 0
  }
  local rc=0 chk method pfad soll ist
  local -a checks=()
  IFS='|' read -r -a checks <<<"$SMOKE_CHECKS"
  for chk in "${checks[@]}"; do
    read -r method pfad soll <<<"$chk"
    [ -n "${soll:-}" ] || die "SMOKE_CHECKS: '$chk' hat nicht die Form 'METHODE PFAD CODE'"
    ist="$(curl -s -o /dev/null -w '%{http_code}' -X "$method" --max-time 30 "$URL$pfad" || true)"
    if [ "$ist" = "$soll" ]; then
      ok "$method $pfad -> $ist"
    else
      warn "$method $pfad -> ${ist:-000} (erwartet $soll)"
      rc=1
    fi
  done
  return "$rc"
}

# auto_rollback — nach rotem Smoke-Test zurück auf das vorige Release.
auto_rollback() {
  local vorher migration=""
  vorher="$(ziel vorher)" || die "Smoke-Test rot, und das vorige Release ist nicht lesbar (Ziel nicht erreichbar?). $ID bleibt aktiv."
  [ -n "$vorher" ] || die "Smoke-Test rot, und es gibt kein voriges Release für den Auto-Rollback. $ID bleibt aktiv."
  warn "Smoke-Test rot. Auto-Rollback auf $vorher."
  if [ -n "${MIGRATE_CMD:-}" ]; then
    migration=" Die Migration von $ID lief schon. Prüfe, ob $vorher mit diesem DB-Stand läuft."
  fi
  ziel rollback "$vorher" --auto
  if smoke; then
    die "Deploy $ID rot. Auto-Rollback auf $vorher ist erfolgt.$migration"
  fi
  die "Deploy $ID rot. Auto-Rollback auf $vorher erfolgt, aber der Smoke-Test bleibt rot. Bitte prüfen.$migration"
}

# rollback_befehl — der Befehl rollback.
rollback_befehl() {
  if [ "$WITH_DB" = 1 ]; then
    warn "rollback --with-db spielt den Dump von vor dem Deploy ein. Alle Daten seit dem Deploy gehen verloren."
  fi
  push_tools
  sperren
  local -a args=("${ARG_RELEASE:-}")
  [ "$WITH_DB" = 1 ] && args+=(--with-db)
  step "Rollback ${ARG_RELEASE:-auf das vorige Release}"
  ziel rollback "${args[@]}"
  smoke || die "Smoke-Test nach dem Rollback rot. Bitte prüfen."
  ok "Rollback fertig"
}

# ---------- Stufe 9: Protokoll ----------
# Jeder Prod-Deploy setzt einen Git-Tag. Fehlt er, läuft der Deploy trotzdem.
protokoll() {
  [ "$UMGEBUNG" = production ] || return 0
  local tag="deploy/production/$ID"
  local -a ident=()
  if [ -z "$(git -C "$REPO" config user.email || true)" ]; then
    ident=(-c user.name=standout-deploy -c user.email=deploy@standout.invalid)
  fi
  if git -C "$REPO" "${ident[@]}" tag -a "$tag" -m "${GATE_ZEILE:-deploy $ID}" "$COMMIT" &&
    git -C "$REPO" push -q origin "refs/tags/$tag"; then
    ok "Tag $tag gesetzt"
  else
    warn "Tag $tag nicht gesetzt. Das Release läuft. Tag von Hand nachholen."
  fi
}

# ---------- Sperre und Aufräumen ----------
GESPERRT=0
EXPORT=""
GEPUSHT=0
STAGE_ID=""
aufraeumen() {
  if [ -n "$STAGE_ID" ]; then ziel verwerfen "$STAGE_ID" || warn "Stage $STAGE_ID nicht entfernt"; fi
  if [ "$GESPERRT" = 1 ]; then ziel freigeben || warn "Sperre auf dem Ziel nicht gelöst"; fi
  if [ "$GEPUSHT" = 1 ]; then ziel werkzeug_weg || true; fi
  if [ -n "$EXPORT" ]; then rm -rf "$EXPORT"; fi
}

# ascii <text> — ersetzt jedes Zeichen ausserhalb von druckbarem ASCII durch ?.
# printf %q machte daraus sonst $'…', und das versteht nur bash.
ascii() {
  printf '%s' "$1" | LC_ALL=C tr -c ' -~' '?'
}

sperren() {
  ziel sperren "$(ascii "$(ausloeser)")" "${DEPLOY_SPERRE_BRECHEN:-}"
  GESPERRT=1
}

# ziel_preflight — Preflight auf dem Ziel, mit Freigabe eines offenen Zustands.
ziel_preflight() {
  if [ "${DEPLOY_ZUSTAND_FREIGEBEN:-}" = 1 ]; then
    ziel preflight --zustand-freigeben
  else
    ziel preflight
  fi
}

# ==================================================================================
main() {
  args_lesen "$@"
  conf_laden
  notweg_pruefen
  trap aufraeumen EXIT

  case "$BEFEHL" in
    check)
      preflight_lokal
      gate
      push_tools
      ziel preflight
      ok "check fertig: $UMGEBUNG ist bereit"
      ;;
    status)
      push_tools
      ziel status
      ;;
    deploy)
      preflight_lokal
      ID="${DEPLOY_TS:-$(date -u +%Y%m%d-%H%M%S)}-${COMMIT:0:7}"
      gate
      push_tools
      sperren
      ziel_preflight
      build
      if [ "$DRY_RUN" = 1 ]; then
        dry_run
        return 0
      fi
      step "Backup"
      ziel backup "$ID"
      stage
      step "Prüfung $ID"
      ziel verify "$ID"
      step "Umschalten auf $ID"
      ziel umschalten "$ID"
      STAGE_ID=""
      smoke || auto_rollback
      protokoll
      ok "Deploy fertig: $ID läuft auf $UMGEBUNG"
      ;;
    rollback)
      rollback_befehl
      ;;
  esac
}
