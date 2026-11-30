#!/usr/bin/env bash
# lokal.sh — gemeinsame Runner-Seite beider Profile der Deploy-Bibliothek.
# deploy.sh jedes Profils lädt die Datei per source, nach remote.sh und vor lib.sh.
# Erwartet von lib.sh des Profils: conf_laden (setzt REPO, über conf_pfad CONF, ZIEL, URL, STATE,
# LAUF_ID, WERKZEUG, QUALITY) und die Variablen BEFEHL, UMGEBUNG, ID, COMMIT.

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
# conf_pfad — setzt CONF und CONF_EIGEN. Erwartet REPO.
# DEPLOY_CONF nennt die Konfiguration relativ zum Repo, Standard deploy.conf.
# So hält ein Repo mit mehreren Images eine Datei je Image.
# Ein absoluter Pfad, ein Segment .. oder eine fehlende Datei enden mit Exit 2.
# CONF_EIGEN ist 1, wenn DEPLOY_CONF auf eine andere Datei als deploy.conf zeigt.
conf_pfad() {
  local pfad="${DEPLOY_CONF:-}"
  while [ "${pfad#./}" != "$pfad" ]; do pfad="${pfad#./}"; done
  if [ -z "$pfad" ] || [ "$pfad" = deploy.conf ]; then
    CONF="$REPO/deploy.conf"
    CONF_EIGEN=0
    [ -f "$CONF" ] || die "deploy.conf fehlt in $REPO"
    return 0
  fi
  # "/$pfad/" beginnt mit // genau dann, wenn der Pfad absolut ist.
  case "/$pfad/" in
    //?* | */../*)
      printf '    FEHLER: DEPLOY_CONF muss ein Pfad relativ zum Repo sein, ohne .. : %s\n' "$DEPLOY_CONF" >&2
      exit 2
      ;;
  esac
  CONF="$REPO/$pfad"
  CONF_EIGEN=1
  if [ ! -f "$CONF" ]; then
    printf '    FEHLER: DEPLOY_CONF %s fehlt in %s\n' "$pfad" "$REPO" >&2
    exit 2
  fi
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

# push_tools — remote.sh, ziel.sh, deploy.conf und umgebung.env nach
# <BASIS>/.deploy/lauf/<LAUF_ID>/. Jeder Lauf hat sein eigenes Verzeichnis. So
# überschreibt ein zweiter Lauf nie die Werkzeuge eines laufenden.
push_tools() {
  local tmp
  tmp="$(mktemp -d)"
  mkdir -p "$tmp/lauf/$LAUF_ID"
  cp "$DEPLOY_LIB/remote.sh" "$QUALITY_ROOT/deploy/gemeinsam/ziel.sh" "$tmp/lauf/$LAUF_ID/"
  # remote.sh liest immer deploy.conf, auch bei DEPLOY_CONF=deploy/<name>.conf.
  cp "$CONF" "$tmp/lauf/$LAUF_ID/deploy.conf"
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

# ausloeser — wer den Lauf gestartet hat, in einer Zeile.
ausloeser() {
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    printf 'github:%s %s/%s/actions/runs/%s' "${GITHUB_ACTOR:-?}" "${GITHUB_SERVER_URL:-}" \
      "${GITHUB_REPOSITORY:-}" "${GITHUB_RUN_ID:-}"
  else
    printf 'notfall:%s@%s %s' "$(id -un)" "$(hostname -s 2>/dev/null || hostname)" "${DEPLOY_NOTFALL:-}" | tr '\n' ' '
  fi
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

# ---------- Stufe 9: Protokoll ----------
# Jeder Prod-Deploy setzt einen Git-Tag. Fehlt er, läuft der Deploy trotzdem.
# TAG_PRAEFIX setzt conf_laden des Profils, Standard deploy/production.
protokoll() {
  [ "$UMGEBUNG" = production ] || return 0
  local tag="${TAG_PRAEFIX:-deploy/production}/$ID"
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
