#!/usr/bin/env bash
# remote.sh — Ziel-Seite der Deploy-Bibliothek, Profil «Verzeichnis».
# deploy.sh kopiert die Datei mit deploy.conf und umgebung.env nach
# <BASIS>/.deploy/ und ruft sie dort auf:  bash <BASIS>/.deploy/remote.sh <befehl> [args]
# deploy.sh lädt dieselbe Datei auch per source. Dann definiert sie nur Funktionen.
#
# Befehle:
#   preflight          Werkzeuge, Platz und Zustand prüfen. Ändert nichts.
#   vorbereiten <id>   releases/, shared/, backups/ anlegen; id darf nicht existieren.
#   live_vorhanden     Exit 0, wenn eine laufende Instanz existiert.
#   stage <id>         SHARED_PATHS verlinken, COPY_PATHS kopieren, BUILD_ZIEL ausführen.
#   verify <id>        RELEASE prüfen, VERIFY_CMD, anstehende Migrationen zeigen.
#   umschalten <id>    Tausch mit Migration und Cache, danach alte Releases aufräumen.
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
# umgebung_setzen <staging|production> — setzt ZIEL, BASIS, URL und LIVE aus
# den Schlüsseln mit Präfix STAGING_ oder PRODUCTION_ und prüft die Pflichtschlüssel.
umgebung_setzen() {
  UMGEBUNG="$1"
  local praefix
  case "$UMGEBUNG" in
    staging) praefix=STAGING ;;
    production) praefix=PRODUCTION ;;
    *) die "Umgebung '$UMGEBUNG' unbekannt: erlaubt sind staging oder production" ;;
  esac
  local v
  for v in ZIEL BASIS URL; do
    local name="${praefix}_$v"
    [ -n "${!name:-}" ] || die "deploy.conf: $name ist leer"
  done
  local n_ziel="${praefix}_ZIEL" n_basis="${praefix}_BASIS" n_url="${praefix}_URL" n_live="${praefix}_LIVE"
  ZIEL="${!n_ziel}"
  BASIS="${!n_basis}"
  URL="${!n_url}"
  UMSCHALTEN="${UMSCHALTEN:-symlink}"
  case "$UMSCHALTEN" in
    symlink) LIVE="$BASIS/current" ;;
    mv)
      [ -n "${!n_live:-}" ] || die "deploy.conf: $n_live ist leer (Pflicht bei UMSCHALTEN=mv)"
      LIVE="${!n_live}"
      ;;
    *) die "deploy.conf: UMSCHALTEN ist '$UMSCHALTEN', erlaubt sind mv oder symlink" ;;
  esac
  case "$BASIS" in /*) ;; *) die "deploy.conf: ${praefix}_BASIS muss ein absoluter Pfad sein" ;; esac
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
hook() {
  local name="$1" dir="$2" cmd="${!1:-}"
  [ -n "$cmd" ] || return 0
  log "$name: $cmd"
  (cd "$dir" && bash -euo pipefail -c "$cmd")
}

# release_von <verzeichnis> — Release-ID aus dem RELEASE-Manifest, sonst leer.
release_von() {
  [ -f "$1/RELEASE" ] || return 0
  sed -n 's/^release=//p' "$1/RELEASE" | head -n 1
}

# laufend — Release-ID der laufenden Instanz, sonst leer.
laufend() {
  [ -e "$LIVE" ] || return 0
  release_von "$LIVE"
}

# all_but_newest <keep> <name…> — alle ausser den <keep> neuesten (Namen beginnen
# mit dem Zeitstempel). Ohne `head -n -N`, das nur GNU kennt.
all_but_newest() {
  local keep="$1"
  shift
  local -a sorted=()
  local p n
  while IFS= read -r p; do [ -n "$p" ] && sorted+=("$p"); done < <(printf '%s\n' "$@" | sort)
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

# symlink_setzen <ziel-relativ> — current atomar umhängen.
symlink_setzen() {
  local neu="$BASIS/.current-neu"
  rm -f "$neu"
  ln -s "$1" "$neu"
  if mv --version >/dev/null 2>&1; then
    mv -T -f "$neu" "$BASIS/current"
  else
    mv -h -f "$neu" "$BASIS/current"
  fi
}

# tauschen <id> <alt-id> — macht releases/<id> zur laufenden Instanz.
tauschen() {
  local id="$1" alt="$2"
  if [ "$UMSCHALTEN" = symlink ]; then
    symlink_setzen "releases/$id"
  else
    if [ -e "$LIVE" ]; then
      mv "$LIVE" "$RELEASES/$alt" || die "laufende Instanz nicht nach releases/$alt verschoben"
    fi
    if ! mv "$RELEASES/$id" "$LIVE"; then
      [ -e "$RELEASES/$alt" ] && mv "$RELEASES/$alt" "$LIVE"
      die "Tausch fehlgeschlagen. Die alte Instanz läuft wieder."
    fi
  fi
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
  log "Preflight Ziel OK"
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
      if [ -e "$st/$name" ]; then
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
  if [ -e "$LIVE" ] && [ -z "$alt" ]; then alt="alt-$(date +%Y%m%d-%H%M%S)"; fi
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
  printf '%s\n' "$alt" >"$STATE/vorher"
  rm -f "$STATE/umschalten"
  releases_aufraeumen
  ok "Umschalten fertig: $id"
}

# Ein Abbruch der SSH-Verbindung (Neustart des Runners) darf das Ziel nicht
# halb umgeschaltet lassen. HUP und PIPE sind darum aus, und die Ausgabe geht
# zuerst in eine Logdatei auf dem Ziel.
cmd_umschalten() {
  local id="$1" logdatei rc
  [ -d "$RELEASES/$id" ] || die "Stage $id fehlt"
  mkdir -p "$STATE/log"
  logdatei="$STATE/log/$id.log"
  trap '' HUP PIPE
  set +e
  (umschalten_kern "$id") >>"$logdatei" 2>&1
  rc=$?
  set -e
  cat "$logdatei" 2>/dev/null || true
  return "$rc"
}

cmd_status() {
  local aktuell
  aktuell="$(laufend)"
  if [ -f "$LIVE/RELEASE" ]; then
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
    if [ "$name" = "$aktuell" ]; then log "  $name (läuft)"; else log "  $name"; fi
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
  preflight | vorbereiten | live_vorhanden | stage | verify | umschalten | status) "cmd_$befehl" "$@" ;;
  *) die "unbekannter Befehl auf dem Ziel: '$befehl'" ;;
esac
