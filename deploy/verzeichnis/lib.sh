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
    *)
      preflight_lokal
      gate
      push_tools
      ziel preflight
      die "$BEFEHL ist noch nicht umgesetzt"
      ;;
  esac
}
