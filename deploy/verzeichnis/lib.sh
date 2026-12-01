#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
# lib.sh — Runner-Seite der Deploy-Bibliothek. deploy.sh lädt die Datei per
# source, nach remote.sh. Alles, was auf dem Ziel läuft, steht in remote.sh.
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

# ==================================================================================
main() {
  args_lesen "$@"
  conf_laden
  notweg_pruefen
  trap aufraeumen EXIT

  case "$BEFEHL" in
    check)
      preflight_lokal
      quelle_pruefen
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
      quelle_pruefen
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
      # Mit BACKUP_NUR_BEI_MIGRATION zieht der Lauf das Backup erst nach der Prüfung.
      # Erst dann kennt das Ziel die Zahl der Migrationen. Bis zum Umschalten
      # bleiben die laufende Instanz und die DB unverändert.
      if [ "${BACKUP_NUR_BEI_MIGRATION:-}" != 1 ]; then
        step "Backup"
        ziel backup "$ID"
      fi
      stage
      step "Prüfung $ID"
      ziel verify "$ID"
      if [ "${BACKUP_NUR_BEI_MIGRATION:-}" = 1 ]; then
        step "Backup"
        ziel backup "$ID" --nur-bei-migration
      fi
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
