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
  conf_pfad
  # shellcheck source=/dev/null
  . "$CONF"
  umgebung_setzen "$ARG_UMGEBUNG"
  # TAG_ZIEL nennt im Prod-Tag das Ziel, wenn ein Image auf mehrere Boxen geht.
  # Erlaubt sind Kleinbuchstaben, Ziffern und Bindestrich. Leer heisst: kein Ziel im Tag.
  TAG_ZIEL="${TAG_ZIEL:-}"
  [ -z "$TAG_ZIEL" ] || [[ "$TAG_ZIEL" =~ ^[a-z0-9][a-z0-9-]*$ ]] ||
    die "$(basename "$CONF"): TAG_ZIEL erlaubt nur a-z, 0-9 und -, nicht '$TAG_ZIEL'"
  TAG_PRAEFIX=deploy/production
  [ -z "$TAG_ZIEL" ] || TAG_PRAEFIX="$TAG_PRAEFIX/$TAG_ZIEL"
  # Mit einer eigenen Konfiguration je Image nennt der Prod-Tag das Image.
  [ "$CONF_EIGEN" = 0 ] || TAG_PRAEFIX="$TAG_PRAEFIX/$NAME"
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
  dienste="$(ziel dienste "$DIGEST")" || die "Dienste nicht lesbar"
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

# ---------- Stufe 8: Auto-Rollback ----------
# auto_rollback <grund> — nach rotem Umschalten oder rotem Smoke-Test zurück auf den
# vorigen Digest. Endet immer mit Exit 1.
auto_rollback() {
  local migration=""
  warn "$1. Auto-Rollback auf den vorigen Digest."
  if [ -n "${MIGRATE_CMD:-}" ] || [ -n "${DB_DUMP_CMD:-}" ]; then
    migration=" Eine Migration des neuen Image bleibt in der DB. Prüfe, ob der vorige Stand damit läuft. Sonst: bin/deploy rollback $UMGEBUNG <id> --with-db."
  fi
  ziel rollback --auto || die "Deploy $ID rot, und der Auto-Rollback ist gescheitert. Bitte sofort prüfen: bin/deploy status $UMGEBUNG.$migration"
  if smoke; then
    die "Deploy $ID rot. Auto-Rollback auf den vorigen Digest ist erfolgt.$migration"
  fi
  die "Deploy $ID rot. Auto-Rollback ist erfolgt, aber der Smoke-Test bleibt rot. Bitte prüfen.$migration"
}

# umschalten — Stufe 7 auf der Box. Code 255 kommt von ssh und heisst:
# Verbindung weg. Jeder andere Code heisst: Das Umschalten ist rot zu Ende
# (Health, Digest, compose). Dann folgt der Auto-Rollback. Code 3 heisst: Ein fremder
# Docker-Lauf hielt das Umschalten vor dem Start an. Nichts ist geändert, kein Auto-Rollback. Bei 255 gilt: Das Umschalten läuft auf der Box vielleicht noch weiter.
# Ein Rollback parallel dazu wäre ein zweiter Eingriff. Darum nur Abbruch.
umschalten() {
  step "Umschalten auf $ID"
  local rc=0
  ziel umschalten "$ID" || rc=$?
  case "$rc" in
    0) return 0 ;;
    255)
      # Die Sperre bleibt liegen: Ein Rollback darf nicht parallel zum Umschalten laufen.
      GESPERRT=0
      die "Verbindung zur Box im Umschalten verloren (Code $rc). Das Umschalten läuft dort vielleicht weiter. Die Sperre bleibt. Prüfe mit bin/deploy status $UMGEBUNG. Ist das Umschalten dort zu Ende (Log in .deploy/log/): rollback mit DEPLOY_SPERRE_BRECHEN=1 oder DEPLOY_ZUSTAND_FREIGEBEN=1."
      ;;
    3) die "Umschalten nicht begonnen: Auf der Box läuft ein fremder Docker-Lauf (Code 3). Die laufenden Container sind unverändert. Starte den Deploy neu, wenn der Lauf fertig ist." ;;
    *) auto_rollback "Umschalten rot (Code $rc: Health, Digest oder compose)" ;;
  esac
}

# rollback_befehl — der Befehl rollback.
rollback_befehl() {
  if [ "$WITH_DB" = 1 ]; then
    warn "rollback --with-db spielt den Dump von vor dem Deploy ein. Alle Daten seit dem Deploy gehen verloren."
  fi
  push_tools
  sperren
  local -a args=()
  [ -z "${ARG_RELEASE:-}" ] || args+=("$ARG_RELEASE")
  [ "$WITH_DB" = 1 ] && args+=(--with-db)
  step "Rollback ${ARG_RELEASE:-auf den vorigen Digest}"
  ziel rollback ${args[@]+"${args[@]}"}
  smoke || die "Smoke-Test nach dem Rollback rot. Bitte prüfen."
  ok "Rollback fertig"
}

# ---------- Nach Stufe 9: alte Images ----------
# images_aufraeumen — ausser mit IMAGES_AUFRAEUMEN=0. Ein Fehler ist nur eine Warnung:
# Das neue Release läuft schon, und ein liegengebliebenes Image schadet nicht.
images_aufraeumen() {
  [ "$IMAGES_AUFRAEUMEN" = 1 ] || return 0
  step "Alte Images"
  ziel images_aufraeumen || warn "Alte Images nicht vollständig gelöscht. Der Deploy ist trotzdem fertig. Prüfe mit docker images $IMAGE auf der Box."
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
      umschalten
      STAGE_ID=""
      smoke || auto_rollback "Smoke-Test rot"
      protokoll
      images_aufraeumen
      ok "Deploy fertig: $ID läuft auf $UMGEBUNG ($DIGEST)"
      ;;
    rollback)
      rollback_befehl
      ;;
    status)
      push_tools
      ziel status
      ;;
  esac
}
