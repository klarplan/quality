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
#   dienste [<digest>] Dienste des Stacks, die IMAGE fahren (mit diesem Digest in der .env).
#   digest_laufend     Digest aus der Zeile DIGEST_VAR in <STACK>/.env (leer, wenn keine).
#   stage <id> <digest>  docker compose pull mit dem neuen Digest. Laufende Container bleiben.
#   pruefung <id>      Release-Eintrag von stdin nach releases/<id>, auf die ID geprüft.
#   verwerfen <id>     Release-Eintrag entfernen, der nie live ging.
#   umschalten <id>    .env-Zeile tauschen, up -d, Health-Wait, Digest-Prüfung.
#                      Exit 3: fremder Docker-Lauf, nichts umgeschaltet.
#   vorher             ID des vorigen Release (leer, wenn es keines gibt).
#   migrationen <id> <digest>  Zahl anstehender Migrationen (-1 = unbekannt).
#   backup <id>        DB-Dump nach backups/<id>/db.sql.gz, auf Vollständigkeit geprüft.
#   rollback [<id>] [--with-db] [--auto]   Digest aus releases/<id> starten, optional mit Dump.
#   status             laufendes Release, Container, Releases, Backups, Zustand, Platz.
#   images_aufraeumen  Images von IMAGE löschen, die kein Container und kein Release-Eintrag braucht.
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
  IMAGES_AUFRAEUMEN="${IMAGES_AUFRAEUMEN:-1}"
  DOCKER_WARTEN_MAX="${DOCKER_WARTEN_MAX:-600}"
  DOCKER_WARTEN_INTERVALL="${DOCKER_WARTEN_INTERVALL:-5}"
  [ "$DOCKER_WARTEN_MAX" -ge 0 ] 2>/dev/null || die "deploy.conf: DOCKER_WARTEN_MAX muss eine Zahl ab 0 sein"
  [ "$DOCKER_WARTEN_INTERVALL" -ge 1 ] 2>/dev/null || die "deploy.conf: DOCKER_WARTEN_INTERVALL muss mindestens 1 sein"
  [ "$KEEP_RELEASES" -ge 2 ] 2>/dev/null || die "deploy.conf: KEEP_RELEASES muss mindestens 2 sein"
  case "$IMAGES_AUFRAEUMEN" in
    0 | 1) ;;
    *) die "deploy.conf: IMAGES_AUFRAEUMEN muss 0 oder 1 sein, nicht '$IMAGES_AUFRAEUMEN'" ;;
  esac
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

# dienste_starten <dienst…> — startet die Dienste dieses Image mit dem neuen Digest.
# Erster Aufruf, --no-recreate: startet gestoppte oder fehlende Abhängigkeiten aus
# depends_on und wartet auf ihren Healthcheck. Einen bestehenden Container, etwa die DB,
# erstellt er nie neu, auch wenn seine Konfiguration abweicht.
# Zweiter Aufruf, --no-deps: erstellt nur die Dienste dieses Image neu.
# Ohne beides erstellte ein Deploy die DB des ganzen Stack neu (connector-stack, 13.10.2026).
dienste_starten() {
  compose up -d --no-recreate "$@"
  compose up -d --no-deps "$@"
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

# docker_fremd_lauf <befehlszeile> — Exit 0, wenn die Zeile ein Docker-Befehl ist,
# der Images zieht, baut oder Container anlegt. Parallel dazu löst ein Pull auf der
# Box einen containerd-Race aus (mcp-stack/RUNBOOK.md). exec, logs und ps zählen nicht.
docker_fremd_lauf() {
  local -a w
  read -ra w <<<"$1"
  local i=0 n="${#w[@]}" vor=""
  # Der Befehl selbst oder hinter bash -c, sudo, exec, nohup, nice.
  while [ "$i" -lt "$n" ]; do
    case "${w[$i]##*/}" in
      docker | docker-compose)
        case "$vor" in "" | -c | sudo | exec | nohup | nice) break ;; esac
        ;;
    esac
    vor="${w[$i]}"
    i=$((i + 1))
  done
  [ "$i" -lt "$n" ] || return 1
  local prog="${w[$i]##*/}" sub=""
  i=$((i + 1))
  if [ "$prog" = docker ]; then
    # Globale Optionen von docker überspringen.
    while [ "$i" -lt "$n" ]; do
      case "${w[$i]}" in
        -H | --host | -c | --context | --config | -l | --log-level) i=$((i + 2)) ;;
        -*) i=$((i + 1)) ;;
        *) break ;;
      esac
    done
    sub="${w[$i]:-}"
    i=$((i + 1))
    case "$sub" in
      pull | build | buildx) return 0 ;;
      image) case "${w[$i]:-}" in pull | build) return 0 ;; esac; return 1 ;;
      compose) ;;
      *) return 1 ;;
    esac
  fi
  # docker compose oder docker-compose: Optionen überspringen.
  while [ "$i" -lt "$n" ]; do
    case "${w[$i]}" in
      -f | --file | -p | --project-name | --env-file | --profile | --project-directory | --ansi | --progress | --parallel) i=$((i + 2)) ;;
      -*) i=$((i + 1)) ;;
      *) break ;;
    esac
  done
  case "${w[$i]:-}" in
    pull | build | up | create) return 0 ;;
  esac
  return 1
}

# docker_fremde — Zeilen «<pid> <befehlszeile>» aller fremden Docker-Läufe auf der Box.
docker_fremde() {
  local pid zeile
  pgrep -af docker 2>/dev/null | while read -r pid zeile; do
    [ "$pid" != "$$" ] || continue
    if docker_fremd_lauf "$zeile"; then printf '%s %s\n' "$pid" "$zeile"; fi
  done
}

# docker_ruhig_warten — wartet, bis kein fremder Docker-Lauf mehr zieht oder startet.
# Höchstens DOCKER_WARTEN_MAX Sekunden, 0 schaltet das Warten ab. Exit 1 nach Ablauf.
# Die Meldungen gehen nach stderr: stdout von artefakt ist der Digest.
docker_ruhig_warten() {
  [ "$DOCKER_WARTEN_MAX" -gt 0 ] || return 0
  if ! command -v pgrep >/dev/null 2>&1; then
    warn "pgrep fehlt auf der Box. Kein Warten auf fremde Docker-Läufe."
    return 0
  fi
  local ende=$((SECONDS + DOCKER_WARTEN_MAX)) fremde gemeldet=0
  while :; do
    fremde="$(docker_fremde)"
    [ -n "$fremde" ] || return 0
    if [ "$gemeldet" = 0 ]; then
      log "warte auf fremden Docker-Lauf (höchstens $DOCKER_WARTEN_MAX s):" >&2
      printf '%s\n' "$fremde" | sed 's/^/      /' >&2
      gemeldet=1
    fi
    if [ "$SECONDS" -ge "$ende" ]; then
      printf '    FEHLER: fremder Docker-Lauf seit %s s auf der Box. Nichts geändert. Läufe: %s\n' \
        "$DOCKER_WARTEN_MAX" "$(printf '%s' "$fremde" | tr '\n' ';')" >&2
      return 1
    fi
    sleep "$DOCKER_WARTEN_INTERVALL"
  done
}


# ---------- Release-Einträge ----------
# release_feld <id> <schlüssel> — Wert aus releases/<id>, sonst leer.
release_feld() {
  [ -f "$RELEASES/$1" ] || return 0
  sed -n "s/^$2=//p" "$RELEASES/$1" | head -n 1
}

# laufend — ID des laufenden Release, sonst leer.
laufend() {
  local id
  [ -f "$IMG_STATE/aktuell" ] || return 0
  id="$(head -n 1 "$IMG_STATE/aktuell")"
  if id_gueltig "$id" && [ -f "$RELEASES/$id" ]; then printf '%s\n' "$id"; fi
}

# releases_aufraeumen — behält KEEP_RELEASES Einträge, das laufende mitgezählt.
releases_aufraeumen() {
  local aktuell name d
  aktuell="$(laufend)"
  local -a inaktiv=()
  for d in "$RELEASES"/*; do
    [ -f "$d" ] || continue
    name="${d##*/}"
    [ "$name" = "$aktuell" ] || inaktiv+=("$name")
  done
  [ "${#inaktiv[@]}" -gt 0 ] || return 0
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    log "entferne Release-Eintrag $name"
    rm -f "${RELEASES:?}/$name"
  done < <(all_but_newest $((KEEP_RELEASES - 1)) "${inaktiv[@]}")
}

# ---------- .env des Stacks ----------
# env_digest — Digest aus der Zeile DIGEST_VAR in <STACK>/.env, sonst leer.
env_digest() {
  [ -f "$STACK/.env" ] || return 0
  sed -n "s/^$DIGEST_VAR=//p" "$STACK/.env" | tail -n 1
}

# env_mit <digest> <datei> — schreibt <STACK>/.env mit neuer Zeile DIGEST_VAR nach <datei>.
# Alle anderen Zeilen bleiben, auch Kommentare. Fehlt die Zeile, kommt sie ans Ende.
env_mit() {
  local digest="$1" ziel="$2"
  if [ -f "$STACK/.env" ]; then
    awk -v var="$DIGEST_VAR" -v wert="$digest" '
      index($0, var "=") == 1 { if (!fertig) print var "=" wert; fertig = 1; next }
      { print }
      END { if (!fertig) print var "=" wert }
    ' "$STACK/.env" >"$ziel"
  else
    printf '%s=%s\n' "$DIGEST_VAR" "$digest" >"$ziel"
  fi
}

# env_setzen <digest> — tauscht <STACK>/.env atomar. Ein Abbruch lässt die alte Datei stehen.
env_setzen() {
  local tmp
  tmp="$(mktemp "$STACK/.env.deploy.XXXXXX")"
  env_mit "$1" "$tmp"
  if [ -f "$STACK/.env" ]; then chmod --reference="$STACK/.env" "$tmp" 2>/dev/null || chmod 600 "$tmp"; fi
  mv -f "$tmp" "$STACK/.env"
}

# ---------- Container ----------
# container_info <dienst> — "status health image" des Containers, leer, wenn keiner läuft.
# health ist "-", wenn das Image keinen Healthcheck hat.
container_info() {
  local cid
  cid="$(compose ps -q "$1" | head -n 1)"
  [ -n "$cid" ] || return 0
  docker inspect "$cid" | python3 -c '
import json, sys
d = json.load(sys.stdin)[0]
st = d.get("State") or {}
h = (st.get("Health") or {}).get("Status") or "-"
print(st.get("Status", "?"), h, (d.get("Config") or {}).get("Image", "?"))
'
}

# health_warten <dienst…> — wartet je Dienst bis HEALTH_TIMEOUT auf healthy.
# Ohne Healthcheck reicht running, mit Warnung: running heisst nur, dass der Prozess lebt.
health_warten() {
  local svc info status health ende
  for svc in "$@"; do
    ende=$((SECONDS + HEALTH_TIMEOUT))
    while :; do
      info="$(container_info "$svc")"
      read -r status health _ <<<"$info"
      if [ -n "$info" ] && [ "$health" = - ] && [ "$status" = running ]; then
        warn "$svc läuft, aber das Image hat kein Healthcheck. running heisst nur: der Prozess lebt."
        break
      fi
      if [ "$health" = healthy ]; then
        ok "$svc healthy"
        break
      fi
      if [ "$SECONDS" -ge "$ende" ]; then
        die "$svc wird nicht healthy (${status:-läuft nicht}, ${health:-?}) nach $HEALTH_TIMEOUT s. Logs: docker compose logs --tail 50 $svc"
      fi
      sleep "$HEALTH_INTERVALL"
    done
  done
}

# digest_pruefen <digest> <dienst…> — läuft in jedem Dienst genau dieses Image?
# Meist hat sonst jemand parallel deployt (mcp-stack, Stufe 6).
digest_pruefen() {
  local digest="$1" svc info image
  shift
  for svc in "$@"; do
    info="$(container_info "$svc")"
    image="${info##* }"
    [ "${image##*@}" = "$digest" ] ||
      die "$svc läuft nicht auf $digest, sondern auf ${image:-nichts}. Läuft parallel ein anderer Deploy?"
  done
  ok "alle Dienste laufen auf $digest"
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
  docker_ruhig_warten || exit 1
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
# Mit <digest> liest compose eine Kopie der .env mit diesem Digest. So geht auch
# ein erster Deploy, wenn die Compose-Datei ${DIGEST_VAR:?…} verlangt und die Zeile fehlt.
cmd_dienste() {
  local digest="${1:-}" envdatei="" json liste
  [ -n "$digest" ] || digest="$(env_digest)"
  if [ -n "$digest" ]; then
    envdatei="$(mktemp "$STACK/.env.dienste.XXXXXX")"
    env_mit "$digest" "$envdatei"
  fi
  json="$(compose ${envdatei:+--env-file "$envdatei"} config --format json)" || {
    [ -z "$envdatei" ] || rm -f "$envdatei"
    die "Die Box liefert keine Stack-Konfiguration ($STACK)"
  }
  [ -z "$envdatei" ] || rm -f "$envdatei"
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


cmd_digest_laufend() { env_digest; }

cmd_stage() {
  local id="$1" digest="$2" tmp dienste
  release_id_pruefen "$id"
  dienste="$(cmd_dienste "$digest")"
  tmp="$(mktemp "$STACK/.env.stage.XXXXXX")"
  env_mit "$digest" "$tmp"
  docker_ruhig_warten || {
    rm -f "$tmp"
    exit 1
  }
  # shellcheck disable=SC2086 # dienste ist eine Liste von Namen.
  if ! compose --env-file "$tmp" pull $dienste; then
    rm -f "$tmp"
    die "docker compose pull mit $digest fehlgeschlagen. Die laufenden Container sind unverändert."
  fi
  rm -f "$tmp"
  ok "Stage $id: $dienste auf $digest gezogen"
}

cmd_pruefung() {
  local id="$1" tmp
  release_id_pruefen "$id"
  mkdir -p "$RELEASES"
  [ ! -e "$RELEASES/$id" ] || die "Release $id liegt schon auf der Box"
  tmp="$RELEASES/.$id.neu"
  cat >"$tmp"
  [ "$(sed -n 's/^release=//p' "$tmp")" = "$id" ] || {
    rm -f "$tmp"
    die "Release-Eintrag passt nicht zu $id"
  }
  [[ "$(sed -n 's/^digest=//p' "$tmp")" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    rm -f "$tmp"
    die "Release-Eintrag $id hat keinen gültigen Digest"
  }
  mv "$tmp" "$RELEASES/$id"
  ok "Prüfung $id OK"
}

cmd_verwerfen() {
  local id="$1"
  [ "$(laufend)" != "$id" ] || return 0
  if [ -f "$IMG_STATE/umschalten" ] && [ "$(sed -n 's/^neu=//p' "$IMG_STATE/umschalten")" = "$id" ]; then
    return 0
  fi
  if [ -f "$RELEASES/$id" ]; then
    rm -f "${RELEASES:?}/$id"
    warn "Release-Eintrag $id entfernt. Die laufenden Container sind unverändert."
  fi
}

# vorher_anlegen — Läuft noch kein Release der Bibliothek, aber .env hat einen
# Digest, wird dieser Stand zum Release <ts>-vorher. So hat der erste Deploy ein Rollback-Ziel.
vorher_anlegen() {
  local d id
  d="$(env_digest)"
  [ -n "$d" ] || return 0
  id="$(date -u +%Y%m%d-%H%M%S)-vorher"
  mkdir -p "$RELEASES"
  printf 'release=%s\ncommit=\nimage=%s\ndigest=%s\numgebung=%s\nzeit=%s\nausloeser=Stand vor dem ersten Deploy der Bibliothek\ngate=\n' \
    "$id" "$IMAGE" "$d" "$UMGEBUNG" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$RELEASES/$id"
  printf '%s\n' "$id" >"$IMG_STATE/aktuell"
  log "Stand vor dem ersten Deploy der Bibliothek: Release $id ($d)" >&2
  printf '%s\n' "$id"
}

# laufend_sichern — ID des laufenden Release. Fehlt sie, legt vorher_anlegen sie an.
laufend_sichern() {
  local id
  id="$(laufend)"
  [ -n "$id" ] || id="$(vorher_anlegen)"
  printf '%s' "$id"
}

# umschalten_kern <id> — läuft in geschuetzt, mit Ausgabe in die Logdatei.
umschalten_kern() {
  local id="$1" alt digest dienste
  digest="$(release_feld "$id" digest)"
  dienste="$(cmd_dienste "$digest")"
  alt="$(laufend_sichern)"
  printf 'neu=%s\nalt=%s\n' "$id" "$alt" >"$IMG_STATE/umschalten"
  export DEPLOY_REF="$IMAGE@$digest"
  hook QUIESCE_CMD "$STACK"
  env_setzen "$digest"
  # shellcheck disable=SC2086 # dienste ist eine Liste von Namen.
  dienste_starten $dienste
  log "Umschalten: $dienste laufen jetzt mit $digest, vorher ${alt:-nichts}"
  hook MIGRATE_CMD "$STACK" || die "MIGRATE_CMD fehlgeschlagen. Rollback: bin/deploy rollback $UMGEBUNG ${alt:-} --with-db"
  # shellcheck disable=SC2086
  health_warten $dienste
  # shellcheck disable=SC2086
  digest_pruefen "$digest" $dienste
  hook RESUME_CMD "$STACK" || warn "RESUME_CMD fehlgeschlagen"
  hook NACH_UP_CMD "$STACK" || warn "NACH_UP_CMD fehlgeschlagen"
  # vorher-davor hält den alten Wert. Ein Auto-Rollback stellt ihn wieder her.
  if [ -f "$IMG_STATE/vorher" ]; then cp "$IMG_STATE/vorher" "$IMG_STATE/vorher-davor"; else rm -f "$IMG_STATE/vorher-davor"; fi
  printf '%s\n' "$alt" >"$IMG_STATE/vorher"
  printf '%s\n' "$id" >"$IMG_STATE/aktuell"
  rm -f "$IMG_STATE/umschalten"
  releases_aufraeumen
  ok "Umschalten fertig: $id"
}

cmd_umschalten() {
  release_id_pruefen "$1"
  [ -f "$RELEASES/$1" ] || die "Release-Eintrag $1 fehlt"
  DEPLOY_RELEASE="$1"
  # Code 3: Nichts ist umgeschaltet. Die Runner-Seite macht dann keinen Auto-Rollback.
  docker_ruhig_warten || exit 3
  geschuetzt umschalten_kern "$1"
}

cmd_migrationen() {
  local id="$1" digest="$2" zahl
  if [ -z "${MIGRATIONS_CMD:-}" ]; then
    printf '%s\n' -1
    return 0
  fi
  DEPLOY_RELEASE="$id"
  zahl="$(DEPLOY_REF="$IMAGE@$digest" hook MIGRATIONS_CMD "$STACK" | tail -n 1 | tr -d '[:space:]')" ||
    die "MIGRATIONS_CMD fehlgeschlagen"
  [[ "$zahl" =~ ^[0-9]+$ ]] || die "MIGRATIONS_CMD gibt keine Zahl aus, sondern '$zahl'"
  log "anstehende Migrationen: $zahl" >&2
  printf '%s\n' "$zahl"
}

cmd_backup() {
  local id="$1" dir="$BACKUPS/$1" live
  release_id_pruefen "$id"
  [ -n "${DB_DUMP_CMD:-}" ] || {
    log "keine DB konfiguriert (DB_DUMP_CMD leer), kein Backup"
    return 0
  }
  mkdir -p "$IMG_STATE"
  live="$(laufend_sichern)"
  DEPLOY_RELEASE="$id"
  # Der Dump enthält alle Kundendaten: Ordner 0700, Dateien 0600. Die umask
  # der SSH-Sitzung gilt nicht, Ubuntu hat 0002.
  (
    umask 077
    mkdir -p "$dir"
    chmod 700 "$BACKUPS"
    dump_schreiben "$STACK" "$dir"
    printf '%s\n' "$live" >"$dir/live"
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

# images_aufraeumen — löscht Images von IMAGE, die weder ein Container nutzt noch ein
# Release-Eintrag nennt. Die Box zieht per Digest. Ein altes Image heisst danach
# <IMAGE>@sha256:… ohne Tag, und docker image prune lässt es liegen (adboard, 30.11.2026).
# Behalten werden alle Digests in releases/, also KEEP_RELEASES. Ein Rollback findet sein Image so lokal.
# docker rmi läuft ohne -f und nur mit den Namen von IMAGE. Trägt ein Image auch einen
# fremden Namen, bleibt es liegen.
# Je Name läuft ein eigener docker rmi, Tags vor Digest-Namen. Im containerd-Store (Docker 29)
# nimmt schon der Tag das ganze Image mit. Der Digest-Name meldet danach «No such image»
# (adboard, 5.12.2026). Darum zählt der Stand danach: Fehlt das Image, ist es gelöscht.
# Trägt es noch einen Namen von IMAGE, ist das ein Fehler.

# image_namen <id> — die Namen von IMAGE, die das Image trägt. Tags vor Digest-Namen.
# Leer, wenn das Image fehlt.
image_namen() {
  docker image inspect -f '{{range .RepoTags}}{{println .}}{{end}}{{range .RepoDigests}}{{println .}}{{end}}' "$1" 2>/dev/null |
    awk -v img="$IMAGE" 'NF { n = $0; sub(/[:@][^\/]*$/, "", n); if (n == img) print }' |
    sort -u | awk '/@/ { d[++k] = $0; next } { print } END { for (i = 1; i <= k; i++) print d[i] }'
}

cmd_images_aufraeumen() {
  local container behalten d digest id name namen geloescht=0 fehler=0
  # Ohne Liste der Container wäre jedes Image «ungenutzt». Dann lieber nichts löschen.
  container="$(docker ps -aq)" || {
    warn "docker ps gescheitert, kein Image gelöscht"
    return 1
  }
  [ -n "$container" ] || {
    warn "kein Container gefunden, kein Image gelöscht"
    return 1
  }
  # shellcheck disable=SC2086 # IDs ohne Leerzeichen.
  behalten="$(docker inspect -f '{{.Image}}' $container)" || {
    warn "docker inspect gescheitert, kein Image gelöscht"
    return 1
  }
  for d in "$RELEASES"/*; do
    [ -f "$d" ] || continue
    digest="$(sed -n 's/^digest=//p' "$d" | head -n 1)"
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || continue
    if id="$(docker image inspect -f '{{.Id}}' "$IMAGE@$digest" 2>/dev/null)"; then
      behalten="$behalten"$'\n'"$id"
    fi
  done
  for id in $(docker images --no-trunc --format '{{.Repository}} {{.ID}}' | awk -v img="$IMAGE" '$1 == img { print $2 }' | sort -u); do
    grep -qxF -- "$id" <<<"$behalten" && continue
    namen="$(image_namen "$id")"
    [ -n "$namen" ] || continue
    for name in $namen; do
      docker image inspect "$id" >/dev/null 2>&1 || break
      docker rmi "$name" >/dev/null 2>&1 || true
    done
    if ! docker image inspect "$id" >/dev/null 2>&1; then
      geloescht=$((geloescht + 1))
    elif [ -n "$(image_namen "$id")" ]; then
      warn "Image $id nicht gelöscht"
      fehler=1
    fi
  done
  log "$geloescht alte Images von $IMAGE gelöscht"
  return "$fehler"
}

cmd_vorher() {
  [ -f "$IMG_STATE/vorher" ] || return 0
  head -n 1 "$IMG_STATE/vorher"
}

# dump_fuer <id> — der jüngste Dump, der entstand, während <id> lief. Das ist der
# Stand direkt vor dem Deploy, der <id> abgelöst hat.
dump_fuer() {
  local d treffer=""
  for d in "$BACKUPS"/*; do
    [ -f "$d/db.sql.gz" ] && [ -f "$d/live" ] || continue
    if [ "$(head -n 1 "$d/live")" = "$1" ]; then treffer="$d/db.sql.gz"; fi
  done
  printf '%s' "$treffer"
}

# rollback_kern <id> <with_db> <dump> <auto> <halb> — läuft in geschuetzt.
# halb=1: Ein Umschalten brach ab. vorher ist dann noch richtig und bleibt.
rollback_kern() {
  local id="$1" with_db="$2" dump="$3" auto="$4" halb="$5" aktuell digest dienste
  digest="$(release_feld "$id" digest)"
  dienste="$(cmd_dienste "$digest")"
  aktuell="$(laufend)"
  # alt ist hier das Ziel selbst. Bricht der Rollback ab, nimmt der nächste
  # rollback ohne ID wieder dieses Ziel und nie das Release, von dem er wegwollte.
  printf 'neu=%s\nalt=%s\n' "$id" "$id" >"$IMG_STATE/umschalten"
  export DEPLOY_REF="$IMAGE@$digest"
  hook QUIESCE_CMD "$STACK"
  env_setzen "$digest"
  # Ein älterer Digest liegt vielleicht nicht mehr auf der Box. pull holt ihn aus GHCR.
  # shellcheck disable=SC2086 # dienste ist eine Liste von Namen.
  compose pull $dienste || die "docker compose pull mit $digest fehlgeschlagen. Liegt das Image noch in GHCR?"
  # shellcheck disable=SC2086
  dienste_starten $dienste
  log "Rollback: $dienste laufen jetzt mit $digest ($id)"
  if [ "$with_db" = 1 ]; then
    gzip -dc "$dump" | hook DB_RESTORE_CMD "$STACK" || die "DB-Restore aus $dump fehlgeschlagen"
    log "DB aus $dump eingespielt"
  fi
  # shellcheck disable=SC2086
  health_warten $dienste
  # shellcheck disable=SC2086
  digest_pruefen "$digest" $dienste
  hook RESUME_CMD "$STACK" || warn "RESUME_CMD fehlgeschlagen"
  hook NACH_UP_CMD "$STACK" || warn "NACH_UP_CMD fehlgeschlagen"
  if [ "$halb" = 1 ]; then
    :
  elif [ "$auto" = 1 ]; then
    # Das rote Release ist kein sinnvolles Ziel für den nächsten Rollback.
    if [ -f "$IMG_STATE/vorher-davor" ]; then mv "$IMG_STATE/vorher-davor" "$IMG_STATE/vorher"; else rm -f "$IMG_STATE/vorher"; fi
  elif [ "$aktuell" != "$id" ]; then
    printf '%s\n' "$aktuell" >"$IMG_STATE/vorher"
  fi
  printf '%s\n' "$id" >"$IMG_STATE/aktuell"
  rm -f "$IMG_STATE/umschalten"
  ok "Rollback fertig: $id läuft ($digest)"
}

cmd_rollback() {
  local id="" with_db=0 auto=0 halb=0 dump="" a
  for a in "$@"; do
    case "$a" in
      --with-db) with_db=1 ;;
      --auto) auto=1 ;;
      *) id="$a" ;;
    esac
  done
  # Nach einem Abbruch im Umschalten ist das richtige Ziel das alte Release im Zustand.
  if [ -f "$IMG_STATE/umschalten" ]; then
    halb=1
    [ -n "$id" ] || id="$(sed -n 's/^alt=//p' "$IMG_STATE/umschalten")"
  fi
  [ -n "$id" ] || id="$(cmd_vorher)"
  [ -n "$id" ] || die "kein voriges Release für den Rollback"
  release_id_pruefen "$id"
  [ -f "$RELEASES/$id" ] || die "Release $id liegt nicht auf der Box (bin/deploy status zeigt die Liste)"
  [[ "$(release_feld "$id" digest)" =~ ^sha256:[0-9a-f]{64}$ ]] || die "Release $id hat keinen gültigen Digest"
  # Mit --with-db darf das Ziel schon laufen: nach einem Auto-Rollback fehlt sonst
  # der Weg, den Dump von vor dem roten Deploy einzuspielen.
  if [ "$halb" = 0 ] && [ "$with_db" = 0 ] && [ "$id" = "$(laufend)" ]; then die "Release $id läuft schon"; fi
  if [ "$with_db" = 1 ]; then
    [ -n "${DB_RESTORE_CMD:-}" ] || die "keine DB konfiguriert: DB_RESTORE_CMD ist leer"
    dump="$(dump_fuer "$id")"
    [ -n "$dump" ] || die "Kein Dump nach Release $id in $BACKUPS. Ein Deploy ohne anstehende Migration zieht kein Backup (Verzeichnis mit BACKUP_NUR_BEI_MIGRATION, Image immer). Die DB passt dann ohne Restore zu $id. Einen älteren Stand liefert nur das Backup ausserhalb des Deploys."
  fi
  DEPLOY_RELEASE="$id"
  docker_ruhig_warten || exit 1
  geschuetzt rollback_kern "$id" "$with_db" "$dump" "$auto" "$halb"
}

cmd_status() {
  local aktuell d name svc info
  aktuell="$(laufend)"
  log "Stack: $STACK, Image: $IMAGE"
  if [ -n "$aktuell" ]; then
    log "läuft: $aktuell"
    sed 's/^/      /' "$RELEASES/$aktuell"
  else
    log "läuft: kein Release der Bibliothek"
  fi
  log ".env: $DIGEST_VAR=$(env_digest)"
  log "Container:"
  for svc in $(cmd_dienste); do
    info="$(container_info "$svc")"
    log "  $svc: ${info:-läuft nicht}"
  done
  [ ! -f "$IMG_STATE/umschalten" ] || warn "offener Zustand: $(tr '\n' ' ' <"$IMG_STATE/umschalten")"
  log "Releases:"
  for d in "$RELEASES"/*; do
    [ -f "$d" ] || continue
    name="${d##*/}"
    if [ "$name" = "$aktuell" ]; then
      log "  $name $(release_feld "$name" digest) (läuft)"
    else
      log "  $name $(release_feld "$name" digest)"
    fi
  done
  log "Backups:"
  for d in "$BACKUPS"/*; do
    if [ -e "$d" ]; then log "  ${d##*/}"; fi
  done
  log "Platz: $(df -Pk "$STACK" | awk 'NR==2{print int($4/1024)" MB frei"}')"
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
  preflight | sperren | freigeben | werkzeug_weg | artefakt | dienste | digest_laufend | stage | pruefung | verwerfen | umschalten | vorher | migrationen | backup | rollback | status | images_aufraeumen)
    "cmd_$befehl" "$@"
    ;;
  *) die "unbekannter Befehl auf der Box: '$befehl'" ;;
esac
