#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
# remote.sh — Box-Seite der Deploy-Bibliothek, Profil «Image».
# deploy.sh kopiert die Datei mit ziel.sh, deploy.conf und umgebung.env nach
# <STACK>/.deploy/lauf/<lauf-id>/ und ruft sie dort auf.
# deploy.sh lädt dieselbe Datei auch per source. Dann definiert sie nur Funktionen.
#
# Befehle:
#   preflight [--zustand-freigeben] [--compose-md5 <md5>]
#                      Werkzeuge, Speicher, Platte, Compose-Datei und Zustand prüfen.
#   sperren <lauf>     Sperre .deploy/lock nehmen (je Stack).
#   freigeben          Sperre lösen.
#   artefakt <sha>     <IMAGE>:<sha> ziehen, Label prüfen. Letzte Zeile stdout: Digest.
#   dienste            Dienste des Stacks, die IMAGE fahren.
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

# Grenzen der Box aus mcp-stack/scripts/deploy.sh. Am 18.08.2026 kippte die Box
# unter 2,7 GB verfügbarem Speicher weg. 1 GB hält den Deploy an, solange sie noch atmet.
SPEICHER_MIN_MB=1024
PLATTE_MIN_MB=3000

# ---------- Konfiguration ----------
# umgebung_setzen <staging|production> — setzt PRAEFIX, STACK und die Pfade des
# Zustands aus den Schlüsseln mit Präfix STAGING_ oder PRODUCTION_.
# BASIS ist gleich STACK. hook und die Sperre aus ziel.sh brauchen den Namen.
umgebung_setzen() {
  UMGEBUNG="$1"
  case "$UMGEBUNG" in
    staging) PRAEFIX=STAGING ;;
    production) PRAEFIX=PRODUCTION ;;
    *) die "Umgebung '$UMGEBUNG' unbekannt: erlaubt sind staging oder production" ;;
  esac
  local v name
  for v in ZIEL STACK URL; do
    name="${PRAEFIX}_$v"
    [ -n "${!name:-}" ] || die "deploy.conf: $name ist leer"
  done
  [ -n "${IMAGE:-}" ] || die "deploy.conf: IMAGE ist leer"
  [[ "$IMAGE" =~ ^[a-z0-9][a-z0-9./_-]*$ ]] || die "deploy.conf: IMAGE '$IMAGE' ist kein Image-Name ohne Tag"
  [ -n "${DIGEST_VAR:-}" ] || die "deploy.conf: DIGEST_VAR ist leer"
  [[ "$DIGEST_VAR" =~ ^[A-Z_][A-Z0-9_]*$ ]] || die "deploy.conf: DIGEST_VAR '$DIGEST_VAR' ist kein Variablenname"
  local n_stack="${PRAEFIX}_STACK"
  STACK="${!n_stack}"
  case "$STACK" in /*) ;; *) die "deploy.conf: $n_stack muss ein absoluter Pfad sein" ;; esac
  BASIS="$STACK"
  NAME="${IMAGE##*/}"
  KEEP_RELEASES="${KEEP_RELEASES:-5}"
  KEEP_BACKUPS="${KEEP_BACKUPS:-5}"
  HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-120}"
  HEALTH_INTERVALL="${HEALTH_INTERVALL:-4}"
  PULL_PAUSE="${PULL_PAUSE:-10}"
  [ "$KEEP_RELEASES" -ge 2 ] 2>/dev/null || die "deploy.conf: KEEP_RELEASES muss mindestens 2 sein"
  STATE="$STACK/.deploy"
  IMG_STATE="$STATE/$NAME"
  RELEASES="$IMG_STATE/releases"
  BACKUPS="$IMG_STATE/backups"
}

# ---------- Hilfen ----------
# md5_von <datei> — md5 als Hex. GNU md5sum, sonst BSD md5.
md5_von() {
  if command -v md5sum >/dev/null 2>&1; then
    md5sum "$1" | awk '{print $1}'
  else
    md5 -q "$1"
  fi
}

# speicher_mb — verfügbarer Speicher in MB, leer, wenn unbekannt.
# DEPLOY_MEMINFO ersetzt /proc/meminfo nur in Tests.
speicher_mb() {
  local datei="${DEPLOY_MEMINFO:-/proc/meminfo}"
  [ -r "$datei" ] || return 0
  awk '/^MemAvailable:/ {print int($2 / 1024)}' "$datei"
}

# compose <args…> — docker compose im Stack-Ordner.
compose() {
  (cd "$STACK" && docker compose "$@")
}

# pull_mit_retry <ref> — drei Versuche. Ein einzelner Aussetzer der Registry
# soll keinen Deploy kosten (adboard, 10.08.2026). Die Ausgabe zeigt nur der Fehlerfall.
pull_mit_retry() {
  local versuch out=""
  for versuch in 1 2 3; do
    if out="$(docker pull -q "$1" 2>&1)"; then return 0; fi
    if [ "$versuch" -lt 3 ]; then sleep $((versuch * PULL_PAUSE)); fi
  done
  printf '%s\n' "$out" | sed 's/^/    /' >&2
  if grep -qiE 'denied|unauthorized|authentication required' <<<"$out"; then
    warn "Das sieht nach dem GHCR-Zugang der Box aus (docker login ghcr.io, read:packages)."
  fi
  return 1
}

# ==================================================================================
# Befehle auf der Box

cmd_preflight() {
  local freigeben=0 md5_soll="" a
  while [ "$#" -gt 0 ]; do
    a="$1"
    shift
    case "$a" in
      --zustand-freigeben) freigeben=1 ;;
      --compose-md5)
        md5_soll="${1:-}"
        shift
        ;;
      *) die "preflight: unbekannte Option $a" ;;
    esac
  done
  local t missing=""
  for t in docker python3 gzip; do command -v "$t" >/dev/null 2>&1 || missing="$missing $t"; done
  [ -z "$missing" ] || die "auf der Box fehlt:$missing"
  docker compose version >/dev/null 2>&1 || die "auf der Box fehlt docker compose (v2)"
  [ -d "$STACK" ] || die "STACK $STACK fehlt auf der Box"
  [ -w "$STACK" ] || die "STACK $STACK ist nicht beschreibbar"

  local mem frei
  mem="$(speicher_mb)"
  if [ -z "$mem" ]; then
    warn "verfügbarer Speicher unbekannt (keine ${DEPLOY_MEMINFO:-/proc/meminfo})"
  elif [ "$mem" -lt "$SPEICHER_MIN_MB" ]; then
    die "Nur noch $mem MB Speicher frei auf der Box. Jetzt kein Deploy. Erst nachsehen: docker stats --no-stream"
  fi
  frei="$(df -Pk "$STACK" | awk 'NR==2{print int($4/1024)}')"
  [ "$frei" -ge "$PLATTE_MIN_MB" ] ||
    die "Nur noch $frei MB Platte frei auf der Box. Ein Image-Pull passt nicht sicher."
  log "Box: ${mem:-?} MB Speicher frei, $frei MB Platte frei"

  if [ -n "$md5_soll" ]; then
    local md5_ist=""
    [ -f "$STACK/docker-compose.yml" ] && md5_ist="$(md5_von "$STACK/docker-compose.yml")"
    [ "$md5_ist" = "$md5_soll" ] ||
      die "Die Compose-Datei auf der Box weicht vom Repo ab (Repo $md5_soll, Box ${md5_ist:-fehlt}). Gleiche sie zuerst ab."
    log "Compose-Datei gleich wie im Repo ($md5_soll)"
  fi

  if [ -f "$IMG_STATE/umschalten" ]; then
    if [ "$freigeben" = 1 ]; then
      warn "offener Zustand freigegeben (DEPLOY_ZUSTAND_FREIGEBEN): $(tr '\n' ' ' <"$IMG_STATE/umschalten")"
      rm -f "$IMG_STATE/umschalten"
    elif fremde_sperre; then
      die "Ein anderer Lauf hält die Sperre $STATE/lock."
    else
      die "Ein früherer Lauf hat das Umschalten nicht abgeschlossen ($(tr '\n' ' ' <"$IMG_STATE/umschalten")). Prüfe mit status. Zurück mit: bin/deploy rollback $UMGEBUNG. Nach der Prüfung geht ein neuer Deploy mit DEPLOY_ZUSTAND_FREIGEBEN=1."
    fi
  fi
  if [ -d "$STATE/lauf" ]; then
    find "$STATE/lauf" -mindepth 1 -maxdepth 1 -type d -mtime +1 -exec rm -rf {} + 2>/dev/null || true
  fi
  log "Preflight Box OK"
}

# artefakt <sha> — zieht <IMAGE>:<sha> und gibt den Digest aus. Das Label
# org.opencontainers.image.revision muss <sha> sein. Logs gehen nach stderr.
cmd_artefakt() {
  local sha="$1" ref json werte digest rev
  ref="$IMAGE:$sha"
  pull_mit_retry "$ref" ||
    die "Image $ref fehlt in GHCR oder ist nicht lesbar. Läuft der Build-Workflow für diesen Commit? Das Gate wartet nur auf ihn, wenn sein Job in deploy.required_checks steht."
  json="$(docker image inspect "$ref")" || die "docker image inspect $ref fehlgeschlagen"
  werte="$(printf '%s' "$json" | python3 -c '
import json, sys
image = sys.argv[1]
d = json.load(sys.stdin)[0]
digests = [r.split("@", 1)[1] for r in d.get("RepoDigests") or [] if r.split("@", 1)[0] == image]
labels = (d.get("Config") or {}).get("Labels") or {}
print(digests[0] if digests else "")
print(labels.get("org.opencontainers.image.revision", ""))
' "$IMAGE")" || die "Antwort von docker image inspect nicht lesbar"
  digest="$(sed -n 1p <<<"$werte")"
  rev="$(sed -n 2p <<<"$werte")"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "kein Digest von $IMAGE für $ref (RepoDigests)"
  [ "$rev" = "$sha" ] ||
    die "Label org.opencontainers.image.revision von $ref ist '${rev:-leer}', erwartet $sha. Das Image gehört nicht zu diesem Commit."
  log "Artefakt $ref = $digest" >&2
  printf '%s\n' "$digest"
}

# dienste — alle Dienste des Stacks, deren Image IMAGE ist. Gefragt wird der
# Stack auf der Box, nicht eine Liste: Am 18.08.2026 lief meta-scheduler auf altem
# Code, weil eine gepflegte Liste ihn vergessen hatte (mcp-stack).
cmd_dienste() {
  local json liste
  json="$(compose config --format json)" || die "Die Box liefert keine Stack-Konfiguration ($STACK)"
  liste="$(printf '%s' "$json" | python3 -c '
import json, sys
def name(ref):
    # ohne @digest und ohne :tag; ein : im Host (Port) bleibt
    base = ref.split("@", 1)[0]
    if ":" in base.rsplit("/", 1)[-1]:
        base = base[: base.rindex(":")]
    return base
image = sys.argv[1]
d = json.load(sys.stdin)
treffer = [n for n, s in d.get("services", {}).items() if name(s.get("image", "")) == image]
print(" ".join(sorted(treffer)))
' "$IMAGE")" || die "Stack-Konfiguration nicht lesbar"
  [ -n "$liste" ] || die "Kein Dienst im Stack $STACK nutzt $IMAGE. Falscher IMAGE-Name?"
  printf '%s\n' "$liste"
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
  preflight | sperren | freigeben | werkzeug_weg | artefakt | dienste)
    "cmd_$befehl" "$@"
    ;;
  *) die "unbekannter Befehl auf der Box: '$befehl'" ;;
esac
