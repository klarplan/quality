#!/usr/bin/env bash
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
#   backup <id>        DB-Dump nach backups/<id>/db.sql.gz, auf Vollständigkeit geprüft.
#   vorher             ID des vorigen Release (leer, wenn es keines gibt).
#   rollback <id> [--with-db]   Tausch zurück auf releases/<id>, optional mit Dump.
#   status             laufendes Release, Releases, Backups, Zustand, Platz.
set -euo pipefail

# ---------- Ausgabe ----------
step() { printf '==> %s\n' "$*"; }
log() { printf '    %s\n' "$*"; }
ok() { printf '    ok: %s\n' "$*"; }
warn() { printf '    WARNUNG: %s\n' "$*" >&2; }
die() {
  printf '    FEHLER: %s\n' "$*" >&2
  exit 1
}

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


# ---------- Hilfen ----------
# hook <name> <verzeichnis> — führt den Befehl aus dem Schlüssel <name> im Verzeichnis aus.
# Leer = nichts zu tun.
# Der Befehl sieht DEPLOY_BASIS, DEPLOY_UMGEBUNG und DEPLOY_RELEASE.
hook() {
  local name="$1" dir="$2" cmd="${!1:-}"
  [ -n "$cmd" ] || return 0
  # stderr: stdout gehört dem Befehl, beim Dump ist es der Inhalt des Backups.
  log "$name: $cmd" >&2
  (cd "$dir" && DEPLOY_BASIS="$BASIS" DEPLOY_UMGEBUNG="$UMGEBUNG" DEPLOY_RELEASE="${DEPLOY_RELEASE:-}" \
    bash -euo pipefail -c "$cmd")
}

# release_von <verzeichnis> — Release-ID aus dem RELEASE-Manifest, sonst leer.
release_von() {
  [ -f "$1/RELEASE" ] || return 0
  sed -n 's/^release=//p' "$1/RELEASE" | head -n 1
}

# id_gueltig <id> — Exit 0, wenn <id> die Form hat, die der Deploy selbst vergibt.
id_gueltig() {
  [[ "$1" =~ ^[0-9]{8}-[0-9]{6}-([0-9a-f]{7}|vorher)$ ]]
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

# all_but_newest <keep> <name…> — alle ausser den <keep> neuesten (Namen beginnen
# mit dem Zeitstempel). Ohne `head -n -N`, das nur GNU kennt.
# Ein Name ohne gültige Release-ID sortiert nicht nach Zeit. Die Funktion zählt
# ihn nicht und gibt ihn nie aus. Er kann der einzige Stand vor dem ersten Deploy sein.
all_but_newest() {
  local keep="$1"
  shift
  local -a sorted=()
  local p n
  for p in "$@"; do
    id_gueltig "$p" || warn "$p hat keine gültige Release-ID. Aufräumen lässt es liegen."
  done
  while IFS= read -r p; do id_gueltig "$p" && sorted+=("$p"); done < <(printf '%s\n' "$@" | sort)
  n=$((${#sorted[@]} - keep))
  [ "$n" -gt 0 ] || return 0
  printf '%s\n' "${sorted[@]:0:$n}"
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
    rm -rf "${RELEASES:?}/$name"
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

# geschuetzt <funktion> <args…> — Ein Abbruch der SSH-Verbindung (Neustart des
# Runners) darf das Ziel nicht halb umgeschaltet lassen. HUP und PIPE sind darum
# aus, und die Ausgabe geht zuerst in eine Logdatei auf dem Ziel.
# In der Subshell gilt set -e wieder: Jeder Fehler bricht den Kern ab.
geschuetzt() {
  local logdatei rc
  mkdir -p "$STATE/log"
  logdatei="$STATE/log/$(date +%Y%m%d-%H%M%S)-$1.log"
  trap '' HUP PIPE
  set +e
  (
    set -e
    "$@"
  ) >>"$logdatei" 2>&1
  rc=$?
  set -e
  cat "$logdatei" 2>/dev/null || true
  if [ "$rc" != 0 ]; then
    grep -E 'FEHLER|WARNUNG' "$logdatei" >&2 2>/dev/null || printf '    FEHLER: Abbruch mit Code %s, siehe %s\n' "$rc" "$logdatei" >&2
  fi
  return "$rc"
}

# ---------- Zustand und Sperre ----------
# Eine Sperre gilt als verwaist, wenn sie älter als SPERRE_MAX Sekunden ist.
SPERRE_MAX=7200

# fremde_sperre — Exit 0, wenn ein anderer Lauf die Sperre hält.
fremde_sperre() {
  [ -d "$STATE/lock" ] || return 1
  [ "$(sed -n 's/^id=//p' "$STATE/lock/info" 2>/dev/null || true)" != "${LAUF_ID:-}" ]
}

# release_id_pruefen <id> — nur IDs, die der Deploy selbst vergibt.
release_id_pruefen() {
  id_gueltig "$1" ||
    die "Release-ID '$1' hat nicht die Form JJJJMMTT-hhmmss-<sha7>"
}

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


cmd_sperren() {
  local lauf="${1:-}" brechen="${2:-}" seit jetzt
  mkdir -p "$STATE"
  if ! mkdir "$STATE/lock" 2>/dev/null; then
    seit="$(sed -n 's/^seit=//p' "$STATE/lock/info" 2>/dev/null || true)"
    jetzt="$(date +%s)"
    if [ "$brechen" = 1 ]; then
      warn "Sperre von $(sed -n 's/^lauf=//p' "$STATE/lock/info" 2>/dev/null || echo unbekannt) gebrochen (DEPLOY_SPERRE_BRECHEN)"
    elif [ -n "$seit" ] && [ $((jetzt - seit)) -gt "$SPERRE_MAX" ]; then
      warn "verwaiste Sperre von $(sed -n 's/^lauf=//p' "$STATE/lock/info") übernommen"
    else
      die "Sperre $STATE/lock: Ein anderer Lauf ist aktiv ($(sed -n 's/^lauf=//p' "$STATE/lock/info" 2>/dev/null || echo unbekannt)). Nach $((SPERRE_MAX / 3600)) Stunden gilt sie als verwaist. Läuft sicher kein Lauf mehr: DEPLOY_SPERRE_BRECHEN=1."
    fi
  fi
  printf 'seit=%s\nlauf=%s\nid=%s\n' "$(date +%s)" "$lauf" "${LAUF_ID:-}" >"$STATE/lock/info"
}

# freigeben — löst nur die eigene Sperre.
cmd_freigeben() {
  if [ -d "$STATE/lock" ] && ! fremde_sperre; then rm -rf "$STATE/lock"; fi
}

# werkzeug_weg — entfernt das Werkzeug-Verzeichnis dieses Laufs.
cmd_werkzeug_weg() {
  case "$HIER" in "$STATE"/lauf/*) rm -rf "${HIER:?}" ;; esac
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

cmd_vorbereiten() {
  local id="$1"
  mkdir -p "$RELEASES" "$SHARED" "$BACKUPS" "$STATE/log"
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

# anstehende_migrationen <verzeichnis> — Zahl aus MIGRATIONS_CMD, sonst 0.
anstehende_migrationen() {
  [ -n "${MIGRATIONS_CMD:-}" ] || {
    echo 0
    return 0
  }
  local n
  n="$(cd "$1" && bash -euo pipefail -c "$MIGRATIONS_CMD" | tail -n 1 | tr -dc '0-9')"
  echo "${n:-0}"
}

cmd_verify() {
  local id="$1" st="$RELEASES/$1"
  [ -d "$st" ] || die "Stage $st fehlt"
  [ "$(release_von "$st")" = "$id" ] || die "RELEASE-Manifest im Stage fehlt oder passt nicht zu $id"
  hook VERIFY_CMD "$st" || die "VERIFY_CMD rot im Stage $id. Die laufende Instanz ist unverändert."
  log "anstehende Migrationen: $(anstehende_migrationen "$st")"
  ok "Prüfung $id OK"
}

# umschalten_kern <id> — läuft in einer Subshell mit Ausgabe in die Logdatei.
umschalten_kern() {
  local id="$1" alt migrationen wartung=0
  alt="$(laufend)"
  if [ -e "$LIVE" ] && [ -z "$alt" ]; then alt="$(date -u +%Y%m%d-%H%M%S)-vorher"; fi
  printf 'neu=%s\nalt=%s\n' "$id" "$alt" >"$STATE/umschalten"

  if [ -e "$LIVE" ]; then hook QUIESCE_CMD "$LIVE"; fi
  migrationen="$(anstehende_migrationen "$RELEASES/$id")"
  if [ "$migrationen" -gt 0 ] && [ -n "${MAINTENANCE_ON_CMD:-}" ] && [ -e "$LIVE" ]; then
    hook MAINTENANCE_ON_CMD "$LIVE"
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
  local id="$1" dir="$BACKUPS/$1" quelle="$BASIS"
  if [ -z "${DB_DUMP_CMD:-}" ]; then
    log "keine DB konfiguriert (DB_DUMP_CMD leer), kein Backup"
    return 0
  fi
  [ -e "$LIVE" ] && quelle="$LIVE"
  mkdir -p "$dir"
  DEPLOY_RELEASE="$id"
  if ! hook DB_DUMP_CMD "$quelle" | gzip >"$dir/db.sql.gz"; then
    rm -rf "${dir:?}"
    die "DB-Dump fehlgeschlagen"
  fi
  local ende="${DB_DUMP_ENDE:-Dump completed}"
  if ! gzip -dc "$dir/db.sql.gz" | tail -n 1 | grep -qF -- "$ende"; then
    rm -rf "${dir:?}"
    die "DB-Dump unvollständig: letzte Zeile ohne '$ende'"
  fi
  laufend >"$dir/live"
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

rollback_kern() {
  local id="$1" with_db="$2" dump="$3" auto="$4" aktuell
  aktuell="$(laufend)"
  if [ -e "$LIVE" ] && [ -z "$aktuell" ]; then aktuell="$(date -u +%Y%m%d-%H%M%S)-vorher"; fi
  printf 'neu=%s\nalt=%s\n' "$id" "$aktuell" >"$STATE/umschalten"
  if [ -e "$LIVE" ]; then hook QUIESCE_CMD "$LIVE"; fi
  tauschen "$id" "$aktuell"
  log "Rollback: läuft jetzt $id, vorher ${aktuell:-nichts}"
  if [ "$with_db" = 1 ]; then
    gzip -dc "$dump" | hook DB_RESTORE_CMD "$LIVE" || die "DB-Restore aus $dump fehlgeschlagen"
    log "DB aus $dump eingespielt"
  fi
  hook CACHE_CMD "$LIVE" || warn "CACHE_CMD fehlgeschlagen"
  hook RESUME_CMD "$LIVE" || warn "RESUME_CMD fehlgeschlagen"
  if [ "$auto" = 1 ]; then
    # Das rote Release ist kein sinnvolles Ziel für den nächsten Rollback.
    if [ -f "$STATE/vorher-davor" ]; then mv "$STATE/vorher-davor" "$STATE/vorher"; else rm -f "$STATE/vorher"; fi
  else
    printf '%s\n' "$aktuell" >"$STATE/vorher"
  fi
  rm -f "$STATE/umschalten"
  ok "Rollback fertig: $id läuft"
}

cmd_rollback() {
  local id="" with_db=0 auto=0 dump="" a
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
  [ "$id" != "$(laufend)" ] || die "Release $id läuft schon"
  [ -d "$RELEASES/$id" ] || die "Release $id liegt nicht auf dem Ziel (bin/deploy status zeigt die Liste)"
  case "$id" in
    *-vorher) ;;
    *) [ "$(release_von "$RELEASES/$id")" = "$id" ] || die "releases/$id hat kein passendes RELEASE-Manifest" ;;
  esac
  if [ "$with_db" = 1 ]; then
    [ -n "${DB_RESTORE_CMD:-}" ] || die "keine DB konfiguriert: DB_RESTORE_CMD ist leer"
    dump="$(dump_fuer "$id")"
    [ -n "$dump" ] || die "kein Dump nach Release $id in $BACKUPS"
  fi
  DEPLOY_RELEASE="$id"
  geschuetzt rollback_kern "$id" "$with_db" "$dump" "$auto"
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
