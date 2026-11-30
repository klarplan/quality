#!/usr/bin/env bash
# remote.sh — Ziel-Seite der Deploy-Bibliothek, Profil «Verzeichnis».
# deploy.sh kopiert die Datei mit deploy.conf und umgebung.env nach
# <BASIS>/.deploy/ und ruft sie dort auf:  bash <BASIS>/.deploy/remote.sh <befehl> [args]
# deploy.sh lädt dieselbe Datei auch per source. Dann definiert sie nur Funktionen.
#
# Befehle:
#   preflight   Werkzeuge, Platz und Zustand prüfen. Ändert nichts.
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
  log "Preflight Ziel OK"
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
  preflight) "cmd_$befehl" "$@" ;;
  *) die "unbekannter Befehl auf dem Ziel: '$befehl'" ;;
esac
