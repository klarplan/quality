#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
# remote.sh — Ziel-Seite der Deploy-Bibliothek, Profil «Verzeichnis».
# deploy.sh kopiert die Datei mit deploy.conf und umgebung.env nach
# <BASIS>/.deploy/ und ruft sie dort auf:  bash <BASIS>/.deploy/remote.sh <befehl> [args]
# deploy.sh lädt dieselbe Datei auch per source. Dann definiert sie nur Funktionen.
#
# Befehle:
#   preflight [--zustand-freigeben]   Werkzeuge, Platz und Zustand prüfen.
#   sperren <lauf>     Sperre .deploy/lock nehmen. Ein zweiter Lauf bricht ab.
#   freigeben          Sperre lösen.
#   vorbereiten <id>   releases/, shared/, backups/ anlegen; id darf nicht existieren.
#   live_vorhanden     Exit 0, wenn eine laufende Instanz existiert.
#   stage <id>         SHARED_PATHS verlinken, COPY_PATHS kopieren, BUILD_ZIEL ausführen.
#   verify <id>        RELEASE prüfen, VERIFY_CMD, anstehende Migrationen zeigen.
#   umschalten <id>    Tausch mit Migration und Cache, danach alte Releases aufräumen.
#   backup <id> [--nur-bei-migration]
#                      DB-Dump nach backups/<id>/db.sql.gz, auf Vollständigkeit geprüft.
#                      Mit --nur-bei-migration nur, wenn im Stage eine Migration ansteht.
#   vorher             ID des vorigen Release (leer, wenn es keines gibt).
#   rollback <id> [--with-db]   Tausch zurück auf releases/<id>, optional mit Dump.
#                      Läuft <id> schon, spielt --with-db nur den Dump ein.
#   status             laufendes Release, Releases, Backups, Zustand, Platz.
set -euo pipefail

# Gemeinsame Ziel-Seite. Im Lauf-Verzeichnis liegt ziel.sh neben remote.sh,
# im quality-Paket unter deploy/gemeinsam/.
_hier="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$_hier/ziel.sh" ]; then
  # shellcheck source=../gemeinsam/ziel.sh
  . "$_hier/ziel.sh"
else
  # shellcheck source=../gemeinsam/ziel.sh
  . "$_hier/../gemeinsam/ziel.sh"
fi
unset _hier

# ---------- Konfiguration ----------
# umgebung_setzen <staging|production> — setzt PRAEFIX, BASIS und LIVE aus den
# Schlüsseln mit Präfix STAGING_ oder PRODUCTION_ und prüft die Pflichtschlüssel.
# ZIEL und URL braucht nur die Runner-Seite. lib.sh liest sie selbst.
umgebung_setzen() {
  UMGEBUNG="$1"
  case "$UMGEBUNG" in
    staging) PRAEFIX=STAGING ;;
    production) PRAEFIX=PRODUCTION ;;
    *) die "Umgebung '$UMGEBUNG' unbekannt: erlaubt sind staging oder production" ;;
  esac
  local v name
  for v in ZIEL BASIS URL; do
    name="${PRAEFIX}_$v"
    [ -n "${!name:-}" ] || die "deploy.conf: $name ist leer"
  done
  local n_basis="${PRAEFIX}_BASIS" n_live="${PRAEFIX}_LIVE"
  BASIS="${!n_basis}"
  UMSCHALTEN="${UMSCHALTEN:-symlink}"
  case "$UMSCHALTEN" in
    symlink) LIVE="$BASIS/current" ;;
    mv)
      [ -n "${!n_live:-}" ] || die "deploy.conf: $n_live ist leer (Pflicht bei UMSCHALTEN=mv)"
      LIVE="${!n_live}"
      ;;
    *) die "deploy.conf: UMSCHALTEN ist '$UMSCHALTEN', erlaubt sind mv oder symlink" ;;
  esac
  case "$BASIS" in /*) ;; *) die "deploy.conf: ${PRAEFIX}_BASIS muss ein absoluter Pfad sein" ;; esac
  KEEP_RELEASES="${KEEP_RELEASES:-5}"
  KEEP_BACKUPS="${KEEP_BACKUPS:-5}"
  [ "$KEEP_RELEASES" -ge 2 ] 2>/dev/null || die "deploy.conf: KEEP_RELEASES muss mindestens 2 sein"
  RELEASES="$BASIS/releases"
  SHARED="$BASIS/shared"
  BACKUPS="$BASIS/backups"
  STATE="$BASIS/.deploy"
}

# release_von <verzeichnis> — Release-ID aus dem RELEASE-Manifest, sonst leer.
release_von() {
  [ -f "$1/RELEASE" ] || return 0
  sed -n 's/^release=//p' "$1/RELEASE" | head -n 1
}

# laufend — Release-ID der laufenden Instanz, sonst leer. Ein Manifest aus einem
# früheren Ablauf (z. B. release=v1.1.0-70-g<sha>) zählt wie kein Manifest.
# Der Tausch nennt die Instanz dann <ts>-vorher, und rollback nimmt sie an.
laufend() {
  [ -e "$LIVE" ] || return 0
  local id
  id="$(release_von "$LIVE")"
  if id_gueltig "$id"; then printf '%s\n' "$id"; fi
}

# release_loeschen <name> — löscht releases/<name>. Die laufende App legt im Release
# Ordner mit eigenen Rechten an, z. B. www-data mit 0755. rm -rf als SSH-Benutzer
# scheitert daran. Dann läuft RELEASE_LOESCHEN_CMD in releases/, DEPLOY_RELEASE nennt
# das Release. Danach löscht rm -rf den Rest. Bleibt etwas liegen, gibt es nur eine
# Warnung: Der Tausch ist fertig, Smoke-Test und Protokoll sollen noch laufen.
# Der nächste Deploy versucht es wieder.
release_loeschen() {
  local name="$1" pfad="$RELEASES/$1"
  rm -rf "${pfad:?}" 2>/dev/null && return 0
  if [ -n "${RELEASE_LOESCHEN_CMD:-}" ]; then
    DEPLOY_RELEASE="$name" hook RELEASE_LOESCHEN_CMD "$RELEASES" || warn "RELEASE_LOESCHEN_CMD rot für Release $name"
    rm -rf "${pfad:?}" 2>/dev/null || true
  fi
  [ -e "$pfad" ] || return 0
  if [ -n "${RELEASE_LOESCHEN_CMD:-}" ]; then
    warn "Release $name nicht vollständig gelöscht, auch nicht mit RELEASE_LOESCHEN_CMD. Prüfe $pfad."
  else
    warn "Release $name nicht vollständig gelöscht: Dateien eines anderen Benutzers. Setz RELEASE_LOESCHEN_CMD, z. B. sudo -n rm -rf -- \"\$DEPLOY_BASIS/releases/\$DEPLOY_RELEASE\"."
  fi
}

# releases_aufraeumen — behält KEEP_RELEASES Releases, die laufende Instanz mitgezählt.
releases_aufraeumen() {
  local aktuell name d
  aktuell="$(laufend)"
  local -a inaktiv=()
  for d in "$RELEASES"/*; do
    [ -e "$d" ] || continue
    name="${d##*/}"
    [ "$name" = "$aktuell" ] || inaktiv+=("$name")
  done
  [ "${#inaktiv[@]}" -gt 0 ] || return 0
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    log "entferne Release $name"
    release_loeschen "$name"
  done < <(all_but_newest $((KEEP_RELEASES - 1)) "${inaktiv[@]}")
}

# symlink_setzen <ziel-relativ> — current atomar umhängen. GNU mv kennt -T,
# BSD mv kennt -h. Ein mv ohne beides (BusyBox) kann den Symlink nicht atomar ersetzen.
symlink_setzen() {
  local neu="$BASIS/.current-neu"
  rm -f "$neu"
  ln -s "$1" "$neu"
  if mv --version >/dev/null 2>&1; then
    if mv -T -f "$neu" "$BASIS/current"; then return 0; fi
  elif mv -h -f "$neu" "$BASIS/current" 2>/dev/null; then
    return 0
  fi
  rm -f "$neu"
  die "mv auf dem Ziel kann weder -T noch -h. current ist nicht umgehängt."
}

# nach_live <quelle> — verschiebt ein Release an LIVE. Besteht LIVE schon, legte
# mv die Quelle darunter ab. Das darf nie passieren.
nach_live() {
  [ ! -e "$LIVE" ] || die "LIVE $LIVE besteht schon. $1 bleibt, wo es ist."
  mv "$1" "$LIVE"
}

# tauschen <id> <alt-id> — macht releases/<id> zur laufenden Instanz.
tauschen() {
  local id="$1" alt="$2"
  if [ "$UMSCHALTEN" = symlink ]; then
    if [ -e "$BASIS/current" ] && [ ! -L "$BASIS/current" ]; then
      die "$BASIS/current ist ein echtes Verzeichnis, kein Symlink. Verschiebe es von Hand, bevor der erste Deploy läuft."
    fi
    symlink_setzen "releases/$id" || die "Symlink current nicht umgehängt"
  else
    if [ -e "$LIVE" ]; then
      mv "$LIVE" "$RELEASES/$alt" || die "laufende Instanz nicht nach releases/$alt verschoben"
    fi
    if ! nach_live "$RELEASES/$id"; then
      if [ ! -e "$LIVE" ] && [ -e "$RELEASES/$alt" ]; then mv "$RELEASES/$alt" "$LIVE"; fi
      die "Tausch fehlgeschlagen. Die alte Instanz läuft wieder."
    fi
  fi
}

# ---------- Zustand ----------
# zustand_pruefen <streng|lax|rollback> — liest .deploy/umschalten.
# Fehlt nach einem Abbruch LIVE (mv), stellt die Funktion das alte Release wieder her.
# streng: ein anderer offener Zustand bricht ab. lax: nur eine Warnung.
# rollback: der Rollback räumt den Zustand selbst auf.
zustand_pruefen() {
  local modus="$1" datei="$STATE/umschalten" neu alt
  [ -f "$datei" ] || return 0
  neu="$(sed -n 's/^neu=//p' "$datei")"
  alt="$(sed -n 's/^alt=//p' "$datei")"
  if fremde_sperre; then
    # Ein anderer Lauf schaltet vielleicht gerade um. Dann ist der Zustand nicht halb.
    warn "Sperre $STATE/lock gehört einem anderen Lauf. Zustand nicht geprüft: neu=$neu alt=${alt:-nichts}"
    [ "$modus" = lax ] || die "Ein anderer Lauf hält die Sperre."
    return 0
  fi
  if [ "$UMSCHALTEN" = mv ] && [ ! -e "$LIVE" ]; then
    if [ -n "$alt" ] && [ -d "$RELEASES/$alt" ]; then
      nach_live "$RELEASES/$alt"
      rm -f "$datei"
      if [ -n "$neu" ] && [ "$neu" != "$alt" ]; then rm -rf "${RELEASES:?}/$neu"; fi
      warn "halber Tausch repariert: $alt läuft wieder in $LIVE (Stage $neu entfernt)"
      return 0
    fi
    if [ -z "$alt" ]; then
      rm -f "$datei"
      warn "abgebrochener erster Deploy ($neu): es lief noch keine Instanz. Zustand entfernt."
      return 0
    fi
    die "LIVE $LIVE fehlt, und releases/$alt fehlt auch. Bitte von Hand prüfen."
  fi
  case "$modus" in
    lax)
      warn "offener Zustand: Das Umschalten auf $neu wurde nicht abgeschlossen (vorher: ${alt:-nichts})"
      ;;
    rollback) ;;
    *)
      die "Ein früherer Lauf hat das Umschalten auf $neu nicht abgeschlossen (vorher: ${alt:-nichts}). Prüfe mit status. Zurück mit: bin/deploy rollback $UMGEBUNG ${alt:-<id>}. Nach der Prüfung geht ein neuer Deploy mit DEPLOY_ZUSTAND_FREIGEBEN=1."
      ;;
  esac
}

# ==================================================================================
# Befehle auf dem Ziel

cmd_preflight() {
  local t missing=""
  for t in rsync tar gzip; do command -v "$t" >/dev/null 2>&1 || missing="$missing $t"; done
  [ -z "$missing" ] || die "auf dem Ziel fehlt:$missing"
  [ -d "$BASIS" ] || die "BASIS $BASIS fehlt auf dem Ziel"
  [ -w "$BASIS" ] || die "BASIS $BASIS ist nicht beschreibbar"
  local frei
  frei="$(df -Pk "$BASIS" | awk 'NR==2{print $4}')"
  log "Platz auf dem Ziel: $((frei / 1024)) MB frei"
  if [ "$UMSCHALTEN" = mv ] && [ -e "$LIVE" ]; then
    local fs_live fs_basis
    fs_live="$(df -P "$LIVE" | awk 'NR==2{print $1}')"
    fs_basis="$(df -P "$BASIS" | awk 'NR==2{print $1}')"
    [ "$fs_live" = "$fs_basis" ] || die "LIVE und BASIS liegen auf verschiedenen Dateisystemen. mv wäre kein Tausch."
  fi
  if [ "${BACKUP_NUR_BEI_MIGRATION:-}" = 1 ] && [ -z "${MIGRATIONS_CMD:-}" ]; then
    die "deploy.conf: BACKUP_NUR_BEI_MIGRATION braucht MIGRATIONS_CMD. Sonst zieht der Deploy nie ein Backup."
  fi
  if [ "${1:-}" = --zustand-freigeben ] && [ -f "$STATE/umschalten" ]; then
    warn "offener Zustand freigegeben (DEPLOY_ZUSTAND_FREIGEBEN): $(tr '\n' ' ' <"$STATE/umschalten")"
    zustand_pruefen lax
    rm -f "$STATE/umschalten"
  else
    zustand_pruefen streng
  fi
  if [ -d "$STATE/lauf" ]; then
    find "$STATE/lauf" -mindepth 1 -maxdepth 1 -type d -mtime +1 -exec rm -rf {} + 2>/dev/null || true
  fi
  log "Preflight Ziel OK"
}

# verwerfen <id> — entfernt einen Stage, der nie live ging.
cmd_verwerfen() {
  local id="$1" neu alt
  [ "$(laufend)" != "$id" ] || return 0
  if [ -f "$STATE/umschalten" ]; then
    neu="$(sed -n 's/^neu=//p' "$STATE/umschalten")"
    alt="$(sed -n 's/^alt=//p' "$STATE/umschalten")"
    # Der Tausch fand nicht statt: Der Zustand ist hinfällig.
    if [ "$neu" = "$id" ] && [ "$(laufend)" = "$alt" ]; then
      rm -f "$STATE/umschalten"
    fi
  fi
  if [ -d "$RELEASES/$id" ]; then
    rm -rf "${RELEASES:?}/$id"
    warn "Stage $id entfernt. Die laufende Instanz ist unverändert."
  fi
}

# verzeichnisse_anlegen — legt die Ordner unter BASIS an und setzt ihre Rechte.
# Die umask der SSH-Sitzung gilt nicht: Ubuntu hat 0002. backups/ und .deploy/
# liest nur der Deploy-Benutzer. releases/ und shared/ liest der Webserver,
# aber nur der Deploy-Benutzer schreibt. chmod go-w lässt das Setgid-Bit stehen.
verzeichnisse_anlegen() {
  (
    umask 077
    mkdir -p "$BACKUPS" "$STATE/log"
  )
  mkdir -p "$RELEASES" "$SHARED"
  chmod 700 "$BACKUPS" "$STATE"
  chmod go-w "$RELEASES" "$SHARED"
}

cmd_vorbereiten() {
  local id="$1"
  verzeichnisse_anlegen
  [ ! -e "$RELEASES/$id" ] || die "Release $id liegt schon auf dem Ziel"
  [ "$(laufend)" != "$id" ] || die "Release $id läuft schon"
}

cmd_live_vorhanden() { [ -e "$LIVE" ]; }

cmd_stage() {
  local id="$1" st="$RELEASES/$1" p name
  [ -d "$st" ] || die "Stage $st fehlt"
  for p in ${SHARED_PATHS:-}; do
    name="${p%/}"
    if [ ! -e "$SHARED/$name" ]; then
      mkdir -p "$(dirname "$SHARED/$name")"
      if [ -e "$LIVE/$name" ] && [ ! -L "$LIVE/$name" ]; then
        cp -a "$LIVE/$name" "$SHARED/$name"
      elif [ -e "$st/$name" ]; then
        cp -R "$st/$name" "$SHARED/$name"
      elif [ "$p" != "$name" ]; then
        mkdir -p "$SHARED/$name"
      else
        : >"$SHARED/$name"
      fi
      log "shared/$name angelegt"
    fi
    rm -rf "${st:?}/$name"
    mkdir -p "$(dirname "$st/$name")"
    ln -s "$SHARED/$name" "$st/$name"
  done
  for p in ${COPY_PATHS:-}; do
    if [ -e "$LIVE/$p" ]; then
      mkdir -p "$(dirname "$st/$p")"
      rm -rf "${st:?}/$p"
      cp -a "$LIVE/$p" "$st/$p"
      log "kopiert aus der laufenden Instanz: $p"
    else
      warn "COPY_PATHS: $p fehlt in der laufenden Instanz"
    fi
  done
  hook BUILD_ZIEL "$st"
  ok "Stage $id steht"
}

# anstehende_migrationen <verzeichnis> — Zahl aus MIGRATIONS_CMD, ohne den Schlüssel 0.
# Ist der Befehl rot oder fehlt die Zahl in der letzten Zeile, endet die Funktion mit Exit 1.
# Sie läuft in $(…). Dort greift set -e nicht. Jeder Aufruf prüft darum den Exit-Code.
anstehende_migrationen() {
  if [ -z "${MIGRATIONS_CMD:-}" ]; then
    echo 0
    return 0
  fi
  local ausgabe zahl
  if ! ausgabe="$(hook MIGRATIONS_CMD "$1")"; then
    printf '    FEHLER: MIGRATIONS_CMD rot im Release %s\n' "${1##*/}" >&2
    return 1
  fi
  zahl="$(printf '%s\n' "$ausgabe" | tail -n 1 | tr -d '[:space:]')"
  if ! [[ "$zahl" =~ ^[0-9]+$ ]]; then
    printf "    FEHLER: MIGRATIONS_CMD gibt in der letzten Zeile keine Zahl aus, sondern '%s'\n" "$zahl" >&2
    return 1
  fi
  echo "$zahl"
}

cmd_verify() {
  local id="$1" st="$RELEASES/$1" migrationen
  [ -d "$st" ] || die "Stage $st fehlt"
  DEPLOY_RELEASE="$id"
  [ "$(release_von "$st")" = "$id" ] || die "RELEASE-Manifest im Stage fehlt oder passt nicht zu $id"
  hook VERIFY_CMD "$st" || die "VERIFY_CMD rot im Stage $id. Die laufende Instanz ist unverändert."
  migrationen="$(anstehende_migrationen "$st")" ||
    die "MIGRATIONS_CMD rot oder ohne Zahl. Die laufende Instanz ist unverändert."
  log "anstehende Migrationen: $migrationen"
  ok "Prüfung $id OK"
}

# wartung_an — MAINTENANCE_ON_CMD in der laufenden Instanz, vor dem Tausch.
# Rot: RESUME_CMD gibt die Worker aus QUIESCE_CMD wieder frei. Der Zustand fällt weg,
# denn es gab keinen Tausch. Danach Abbruch.
wartung_an() {
  hook MAINTENANCE_ON_CMD "$LIVE" && return 0
  hook RESUME_CMD "$LIVE" || warn "RESUME_CMD fehlgeschlagen"
  rm -f "$STATE/umschalten"
  die "MAINTENANCE_ON_CMD fehlgeschlagen. Kein Tausch, die laufende Instanz ist unverändert."
}

# umschalten_kern <id> — läuft in einer Subshell mit Ausgabe in die Logdatei.
# Die Zahl der Migrationen kommt vor QUIESCE_CMD: Ein Abbruch lässt die Worker laufen.
umschalten_kern() {
  local id="$1" alt migrationen wartung=0
  migrationen="$(anstehende_migrationen "$RELEASES/$id")" ||
    die "MIGRATIONS_CMD rot oder ohne Zahl. Die laufende Instanz ist unverändert."
  alt="$(laufend)"
  if [ -e "$LIVE" ] && [ -z "$alt" ]; then alt="$(date -u +%Y%m%d-%H%M%S)-vorher"; fi
  printf 'neu=%s\nalt=%s\n' "$id" "$alt" >"$STATE/umschalten"

  if [ -e "$LIVE" ]; then hook QUIESCE_CMD "$LIVE"; fi
  if [ "$migrationen" -gt 0 ] && [ -n "${MAINTENANCE_ON_CMD:-}" ] && [ -e "$LIVE" ]; then
    wartung_an
    wartung=1
  fi
  tauschen "$id" "$alt"
  log "Tausch: läuft jetzt $id, vorher ${alt:-nichts}"
  hook MIGRATE_CMD "$LIVE" || die "MIGRATE_CMD fehlgeschlagen. Wartungsmodus bleibt. Rollback: bin/deploy rollback $UMGEBUNG ${alt:-} --with-db"
  hook CACHE_CMD "$LIVE" || die "CACHE_CMD fehlgeschlagen. Rollback: bin/deploy rollback $UMGEBUNG ${alt:-}"
  if [ "$wartung" = 1 ]; then hook MAINTENANCE_OFF_CMD "$LIVE"; fi
  hook RESUME_CMD "$LIVE" || warn "RESUME_CMD fehlgeschlagen"
  # vorher-davor hält den alten Wert. Ein Auto-Rollback stellt ihn wieder her.
  if [ -f "$STATE/vorher" ]; then cp "$STATE/vorher" "$STATE/vorher-davor"; else rm -f "$STATE/vorher-davor"; fi
  printf '%s\n' "$alt" >"$STATE/vorher"
  rm -f "$STATE/umschalten"
  releases_aufraeumen
  ok "Umschalten fertig: $id"
}

cmd_umschalten() {
  [ -d "$RELEASES/$1" ] || die "Stage $1 fehlt"
  DEPLOY_RELEASE="$1"
  geschuetzt umschalten_kern "$1"
}

cmd_backup() {
  local id="$1" dir="$BACKUPS/$1" quelle="$BASIS" zahl
  if [ -z "${DB_DUMP_CMD:-}" ]; then
    log "keine DB konfiguriert (DB_DUMP_CMD leer), kein Backup"
    return 0
  fi
  if [ "${2:-}" = --nur-bei-migration ]; then
    DEPLOY_RELEASE="$id"
    zahl="$(anstehende_migrationen "$RELEASES/$id")" ||
      die "MIGRATIONS_CMD rot oder ohne Zahl. Die laufende Instanz ist unverändert."
    if [ "$zahl" = 0 ]; then
      log "keine anstehende Migration, kein Backup (BACKUP_NUR_BEI_MIGRATION)"
      return 0
    fi
    log "anstehende Migrationen: $zahl, Backup vor dem Umschalten"
  fi
  [ -e "$LIVE" ] && quelle="$LIVE"
  DEPLOY_RELEASE="$id"
  # Der Dump enthält alle Kundendaten: Ordner 0700, Dateien 0600.
  (
    umask 077
    mkdir -p "$dir"
    chmod 700 "$BACKUPS"
    dump_schreiben "$quelle" "$dir"
    laufend >"$dir/live"
  )
  ok "Backup: $dir ($(du -sk "$dir" | cut -f1) KB)"
  local -a alle=()
  local d
  for d in "$BACKUPS"/*; do [ -e "$d" ] && alle+=("${d##*/}"); done
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    log "entferne Backup $d"
    rm -rf "${BACKUPS:?}/$d"
  done < <(all_but_newest "$KEEP_BACKUPS" "${alle[@]}")
}

cmd_vorher() {
  [ -f "$STATE/vorher" ] || return 0
  head -n 1 "$STATE/vorher"
}

# dump_fuer <id> — der jüngste Dump, der entstand, während <id> lief. Das ist der
# Stand direkt vor dem Deploy, der <id> abgelöst hat. Ein roter Deploy dazwischen
# mit Auto-Rollback ändert daran nichts.
dump_fuer() {
  local d treffer=""
  for d in "$BACKUPS"/*; do
    [ -f "$d/db.sql.gz" ] && [ -f "$d/live" ] || continue
    if [ "$(head -n 1 "$d/live")" = "$1" ]; then treffer="$d/db.sql.gz"; fi
  done
  printf '%s' "$treffer"
}

# rollback_kern <id> <with_db> <dump> <auto> <ohne_tausch> — läuft wie umschalten_kern
# in einer Subshell.
# Mit --with-db schaltet der Rollback den Wartungsmodus wie ein Deploy mit Migration:
# MAINTENANCE_ON_CMD vor dem Tausch in der alten Instanz, MAINTENANCE_OFF_CMD nach dem
# Restore in der Ziel-Instanz. Während des Restore beantwortet so kein Code die Anfragen.
# ohne_tausch=1: Das Ziel läuft schon (nach rotem Restore oder Auto-Rollback). Der Lauf
# spielt nur den Dump ein. Ein Tausch schöbe bei mv LIVE weg, obwohl releases/<id> fehlt.
rollback_kern() {
  local id="$1" with_db="$2" dump="$3" auto="$4" ohne_tausch="$5" aktuell wartung=0 offen_vorher=""
  if [ "$ohne_tausch" = 1 ]; then
    # Ein roter Restore liess den Zustand neu=<id> offen. Sein alt ist das verlassene
    # Release und wird am Ende vorher. Der neue Zustand nennt als alt das Ziel selbst:
    # Bricht auch dieser Lauf ab, findet rollback ohne ID wieder das Ziel. Das verlassene
    # Release wandert darum in die Zeile vorher= und übersteht so weitere rote Läufe.
    if [ -f "$STATE/umschalten" ] && [ "$(sed -n 's/^neu=//p' "$STATE/umschalten")" = "$id" ]; then
      offen_vorher="$(sed -n 's/^vorher=//p' "$STATE/umschalten")"
      [ -n "$offen_vorher" ] || offen_vorher="$(sed -n 's/^alt=//p' "$STATE/umschalten")"
      [ "$offen_vorher" != "$id" ] || offen_vorher=""
    fi
    aktuell="$id"
  else
    aktuell="$(laufend)"
    if [ -e "$LIVE" ] && [ -z "$aktuell" ]; then aktuell="$(date -u +%Y%m%d-%H%M%S)-vorher"; fi
  fi
  printf 'neu=%s\nalt=%s\n' "$id" "$aktuell" >"$STATE/umschalten"
  if [ -n "$offen_vorher" ]; then printf 'vorher=%s\n' "$offen_vorher" >>"$STATE/umschalten"; fi
  if [ -e "$LIVE" ]; then hook QUIESCE_CMD "$LIVE"; fi
  if [ "$with_db" = 1 ] && [ -n "${MAINTENANCE_ON_CMD:-}" ] && [ -e "$LIVE" ]; then
    wartung_an
    wartung=1
  fi
  if [ "$ohne_tausch" = 1 ]; then
    log "Rollback: $id läuft schon, kein Tausch, nur Restore"
  else
    tauschen "$id" "$aktuell"
    log "Rollback: läuft jetzt $id, vorher ${aktuell:-nichts}"
  fi
  if [ "$with_db" = 1 ]; then
    if ! gzip -dc "$dump" | hook DB_RESTORE_CMD "$LIVE"; then
      local nochmal="Wiederholen: bin/deploy rollback $UMGEBUNG $id --with-db"
      if [ "$wartung" = 1 ]; then die "DB-Restore aus $dump fehlgeschlagen. Wartungsmodus bleibt an. $nochmal"; fi
      die "DB-Restore aus $dump fehlgeschlagen. $nochmal"
    fi
    log "DB aus $dump eingespielt"
  fi
  hook CACHE_CMD "$LIVE" || warn "CACHE_CMD fehlgeschlagen"
  if [ "$wartung" = 1 ]; then hook MAINTENANCE_OFF_CMD "$LIVE" || warn "MAINTENANCE_OFF_CMD fehlgeschlagen"; fi
  hook RESUME_CMD "$LIVE" || warn "RESUME_CMD fehlgeschlagen"
  if [ "$ohne_tausch" = 1 ]; then
    if [ -n "$offen_vorher" ]; then printf '%s\n' "$offen_vorher" >"$STATE/vorher"; fi
  elif [ "$auto" = 1 ]; then
    # Das rote Release ist kein sinnvolles Ziel für den nächsten Rollback.
    if [ -f "$STATE/vorher-davor" ]; then mv "$STATE/vorher-davor" "$STATE/vorher"; else rm -f "$STATE/vorher"; fi
  else
    printf '%s\n' "$aktuell" >"$STATE/vorher"
  fi
  rm -f "$STATE/umschalten"
  ok "Rollback fertig: $id läuft"
}

cmd_rollback() {
  local id="" with_db=0 auto=0 ohne_tausch=0 dump="" a
  for a in "$@"; do
    case "$a" in
      --with-db) with_db=1 ;;
      --auto) auto=1 ;;
      *) id="$a" ;;
    esac
  done
  # Nach einem Abbruch im Umschalten ist .deploy/vorher noch alt. Das richtige
  # Ziel steht dann im Zustand.
  if [ -z "$id" ] && [ -f "$STATE/umschalten" ]; then
    id="$(sed -n 's/^alt=//p' "$STATE/umschalten")"
  fi
  zustand_pruefen rollback
  [ -n "$id" ] || id="$(cmd_vorher)"
  [ -n "$id" ] || die "kein voriges Release für den Rollback"
  release_id_pruefen "$id"
  if [ "$id" = "$(laufend)" ]; then
    # Mit --with-db darf das Ziel schon laufen: nach rotem Restore oder Auto-Rollback
    # spielt nur so ein Lauf den Dump ein. laufend hat das Manifest in LIVE geprüft.
    [ "$with_db" = 1 ] || die "Release $id läuft schon"
    ohne_tausch=1
  else
    [ -d "$RELEASES/$id" ] || die "Release $id liegt nicht auf dem Ziel (bin/deploy status zeigt die Liste)"
    case "$id" in
      *-vorher) ;;
      *) [ "$(release_von "$RELEASES/$id")" = "$id" ] || die "releases/$id hat kein passendes RELEASE-Manifest" ;;
    esac
  fi
  if [ "$with_db" = 1 ]; then
    [ -n "${DB_RESTORE_CMD:-}" ] || die "keine DB konfiguriert: DB_RESTORE_CMD ist leer"
    dump="$(dump_fuer "$id")"
    [ -n "$dump" ] || die "Kein Dump nach Release $id in $BACKUPS. Ein Deploy ohne anstehende Migration zieht kein Backup (Verzeichnis mit BACKUP_NUR_BEI_MIGRATION, Image immer). Die DB passt dann ohne Restore zu $id. Einen älteren Stand liefert nur das Backup ausserhalb des Deploys."
  fi
  DEPLOY_RELEASE="$id"
  geschuetzt rollback_kern "$id" "$with_db" "$dump" "$auto" "$ohne_tausch"
}

cmd_status() {
  zustand_pruefen lax
  local aktuell
  aktuell="$(laufend)"
  if [ -f "$LIVE/RELEASE" ] && [ -z "$aktuell" ]; then
    log "läuft: Instanz mit altem RELEASE-Manifest (keine gültige Release-ID)"
    sed 's/^/      /' "$LIVE/RELEASE"
  elif [ -f "$LIVE/RELEASE" ]; then
    log "läuft:"
    sed 's/^/      /' "$LIVE/RELEASE"
  elif [ -e "$LIVE" ]; then
    log "läuft: Instanz ohne RELEASE-Manifest"
  else
    log "läuft: nichts"
  fi
  [ ! -f "$STATE/umschalten" ] || warn "offener Zustand: $(tr '\n' ' ' <"$STATE/umschalten")"
  log "Releases:"
  local d name
  for d in "$RELEASES"/*; do
    [ -e "$d" ] || continue
    name="${d##*/}"
    if [ "$name" = "$aktuell" ]; then
      log "  $name (läuft)"
    elif ! id_gueltig "$name"; then
      log "  $name (keine gültige Release-ID, Aufräumen lässt es liegen)"
    else
      log "  $name"
    fi
  done
  [ "$UMSCHALTEN" = symlink ] || [ -z "$aktuell" ] || log "  $aktuell (läuft, in $LIVE)"
  log "Backups:"
  for d in "$BACKUPS"/*; do
    if [ -e "$d" ]; then log "  ${d##*/}"; fi
  done
  log "Platz: $(df -Pk "$BASIS" | awk 'NR==2{print int($4/1024)" MB frei"}')"
}

# ==================================================================================
# Per source geladen: nur Funktionen definieren, nichts ausführen.
[ "${BASH_SOURCE[0]}" = "$0" ] || return 0

HIER="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HIER/deploy.conf"
# shellcheck source=/dev/null
. "$HIER/umgebung.env"
umgebung_setzen "$UMGEBUNG"

befehl="${1:-}"
shift || true
case "$befehl" in
  preflight | sperren | freigeben | werkzeug_weg | verwerfen | vorbereiten | live_vorhanden | stage | verify | umschalten | status | backup | vorher | rollback)
    "cmd_$befehl" "$@"
    ;;
  *) die "unbekannter Befehl auf dem Ziel: '$befehl'" ;;
esac
