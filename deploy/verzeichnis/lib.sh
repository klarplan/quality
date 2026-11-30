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
  QUALITY="${QUALITY:-$QUALITY_ROOT/bin/quality}"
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
  local skript="$STATE/remote.sh"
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

# push_tools — remote.sh, deploy.conf und umgebung.env nach <BASIS>/.deploy/.
push_tools() {
  local tmp
  tmp="$(mktemp -d)"
  cp "$DEPLOY_LIB/remote.sh" "$CONF" "$tmp/"
  printf 'UMGEBUNG=%q\n' "$UMGEBUNG" >"$tmp/umgebung.env"
  ziel_rsync -a "$tmp/" "$(ziel_pfad "$STATE/")" ||
    die "Werkzeuge nicht auf das Ziel kopiert. Gibt es BASIS $BASIS?"
  rm -rf "$tmp"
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
build() {
  step "Build $ID"
  EXPORT="$(mktemp -d)"
  trap 'rm -rf "$EXPORT"' EXIT
  git -C "$REPO" archive --format=tar "$COMMIT" | tar -x -C "$EXPORT" || die "git archive fehlgeschlagen"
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

stage() {
  step "Stage $ID nach $RELEASES/$ID"
  ziel vorbereiten "$ID"
  rsync_args
  if ziel live_vorhanden; then
    # --link-dest: unveränderte Dateien werden Hardlinks auf die laufende Instanz.
    RSYNC_ARGS+=("--link-dest=$LIVE/")
  fi
  ziel_rsync "${RSYNC_ARGS[@]}" "$EXPORT/" "$(ziel_pfad "$RELEASES/$ID/")" || die "rsync in den Stage fehlgeschlagen"
  ziel stage "$ID"
}

dry_run() {
  step "Dry-Run: Vergleich mit der laufenden Instanz"
  rsync_args
  if ziel live_vorhanden; then
    ziel_rsync -n -i "${RSYNC_ARGS[@]}" "$EXPORT/" "$(ziel_pfad "$LIVE/")"
  else
    log "keine laufende Instanz. Der erste Deploy liefert $(find "$EXPORT" -type f | wc -l | tr -d ' ') Dateien aus."
  fi
  ok "Dry-Run fertig. Nichts verändert."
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

# ==================================================================================
main() {
  args_lesen "$@"
  conf_laden
  notweg_pruefen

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
      ID="${DEPLOY_TS:-$(date +%Y%m%d-%H%M%S)}-${COMMIT:0:7}"
      gate
      push_tools
      ziel preflight
      build
      if [ "$DRY_RUN" = 1 ]; then
        dry_run
        return 0
      fi
      stage
      step "Prüfung $ID"
      ziel verify "$ID"
      step "Umschalten auf $ID"
      ziel umschalten "$ID"
      protokoll
      ok "Deploy fertig: $ID läuft auf $UMGEBUNG"
      ;;
    *)
      die "$BEFEHL ist noch nicht umgesetzt"
      ;;
  esac
}
