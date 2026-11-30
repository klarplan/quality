#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
# lib.sh — Runner-Seite der Deploy-Bibliothek, Profil «Image». deploy.sh lädt
# die Datei per source, nach remote.sh. Alles, was auf der Box läuft, steht in remote.sh.
# Die Teile, die beide Profile brauchen, stehen in deploy/gemeinsam/lokal.sh.

# shellcheck source=../gemeinsam/lokal.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../gemeinsam/lokal.sh"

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
}

# ---------- Preflight auf der Box ----------
# box_preflight — mit md5 der Compose-Datei aus dem Commit, wenn COMPOSE_LOKAL gesetzt ist.
box_preflight() {
  local -a args=()
  [ "${DEPLOY_ZUSTAND_FREIGEBEN:-}" = 1 ] && args+=(--zustand-freigeben)
  if [ -n "${COMPOSE_LOKAL:-}" ]; then
    local tmp md5
    tmp="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/deploy-compose.XXXXXX")"
    git -C "$REPO" show "$COMMIT:$COMPOSE_LOKAL" >"$tmp" 2>/dev/null || {
      rm -f "$tmp"
      die "COMPOSE_LOKAL $COMPOSE_LOKAL fehlt in Commit ${COMMIT:0:7}"
    }
    md5="$(md5_von "$tmp")"
    rm -f "$tmp"
    args+=(--compose-md5 "$md5")
  fi
  ziel preflight ${args[@]+"${args[@]}"}
}

# ---------- Stufe 3: Artefakt ----------
# artefakt — setzt DIGEST aus <IMAGE>:<COMMIT>. Die Box zieht das Image und prüft
# das Label. Der Runner braucht so keinen eigenen GHCR-Zugang.
artefakt() {
  step "Artefakt $IMAGE:$COMMIT"
  local out
  out="$(ziel artefakt "$COMMIT")" || die "Artefakt nicht bereit. Nichts geändert."
  DIGEST="$(tail -n 1 <<<"$out")"
  [[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || die "Die Box meldet keinen gültigen Digest: '$DIGEST'"
  ok "Digest $DIGEST"
}

# ---------- Dry-Run ----------
dry_run() {
  step "Dry-Run: Vergleich mit dem laufenden Stand"
  local alt dienste
  alt="$(ziel digest_laufend)" || die "Box nicht erreichbar"
  dienste="$(ziel dienste)" || die "Dienste nicht lesbar"
  log "Dienste: $dienste"
  log "läuft:   ${alt:-kein Digest in .env}"
  log "neu:     $DIGEST"
  ok "Dry-Run fertig. Nichts verändert."
}

# ---------- Stufe 4: Backup ----------
# backup — Dump vor dem Start, wenn eine Migration ansteht. Die Zahl kennt erst das
# neue Image. Darum läuft der Schritt nach dem Stage. Unbekannt (-1) heisst: Dump.
backup() {
  local zahl
  zahl="$(ziel migrationen "$ID" "$DIGEST" | tail -n 1)" || die "Migrationen nicht ermittelt"
  [ -n "${DB_DUMP_CMD:-}" ] || return 0
  if [ "$zahl" = 0 ]; then
    log "keine anstehende Migration, kein Backup"
    return 0
  fi
  step "Backup (anstehende Migrationen: $([ "$zahl" = -1 ] && echo unbekannt || echo "$zahl"))"
  ziel backup "$ID"
}

# ---------- Stufe 6: Prüfung ----------
# release_manifest — Release-Eintrag für die Box nach stdout.
release_manifest() {
  echo "release=$ID"
  echo "commit=$COMMIT"
  echo "image=$IMAGE"
  echo "digest=$DIGEST"
  echo "umgebung=$UMGEBUNG"
  echo "zeit=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "ausloeser=$(ausloeser)"
  echo "gate=$(printf '%s' "${GATE_ZEILE:-}" | tr '\n' ' ')"
}

# ---------- Sperre und Aufräumen ----------
GESPERRT=0
GEPUSHT=0
STAGE_ID=""
# aufraeumen — EXIT-Trap. Er gibt den Code des Laufs weiter. bash 3.2 meldete
# sonst nach einem Fehler den Code des letzten Befehls im Trap, also 0.
aufraeumen() {
  local rc=$?
  if [ -n "$STAGE_ID" ]; then ziel verwerfen "$STAGE_ID" || warn "Release-Eintrag $STAGE_ID nicht entfernt"; fi
  if [ "$GESPERRT" = 1 ]; then ziel freigeben || warn "Sperre auf der Box nicht gelöst"; fi
  if [ "$GEPUSHT" = 1 ]; then ziel werkzeug_weg || true; fi
  exit "$rc"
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
      box_preflight
      artefakt
      ok "check fertig: $UMGEBUNG ist bereit für $DIGEST"
      ;;
    deploy)
      preflight_lokal
      ID="${DEPLOY_TS:-$(date -u +%Y%m%d-%H%M%S)}-${COMMIT:0:7}"
      gate
      push_tools
      sperren
      box_preflight
      artefakt
      if [ "$DRY_RUN" = 1 ]; then
        dry_run
        return 0
      fi
      step "Stage $ID"
      ziel stage "$ID" "$DIGEST"
      backup
      step "Prüfung $ID"
      STAGE_ID="$ID"
      release_manifest | ziel pruefung "$ID"
      step "Umschalten auf $ID"
      ziel umschalten "$ID"
      STAGE_ID=""
      smoke || die "Smoke-Test rot"
      protokoll
      ok "Deploy fertig: $ID läuft auf $UMGEBUNG ($DIGEST)"
      ;;
    *) die "$BEFEHL ist noch nicht umgesetzt" ;;
  esac
}
