#!/usr/bin/env bash
# Fake für docker und docker compose. Er liest und schreibt Dateien unter
# FAKE_DOCKER_DIR und hängt jeden Aufruf an docker.log an.
#   registry/<name>/<tag> digest=… und revision=… eines gebauten Image
#                         (<name> ist der letzte Teil des Image-Namens)
#   container/<dienst>    Digest, mit dem der Dienst zuletzt gestartet wurde
#   health/<digest>       healthy | unhealthy | none (Standard healthy)
# compose-Befehle laufen im Stack-Ordner und lesen dort .env und compose.json.
# Jeder Dienst nennt sein Image als <image>@${VAR}. VAR steht in der .env.
set -euo pipefail
F="$FAKE_DOCKER_DIR"
printf '%s\n' "$*" >>"$F/docker.log"
in_registry() { grep -rqxF "digest=$1" "$F/registry" 2>/dev/null; }

# stack <aktion> <envdatei> [dienst…] — wertet compose.json mit der env-Datei aus.
#   config   compose.json mit eingesetzten Werten
#   digests  je Dienst eine Zeile «<dienst> <image> <digest>»
# Fehlt eine Variable, endet der Aufruf wie docker compose mit Exit 1.
stack() {
  python3 - "$@" <<'PY'
import json, re, sys
aktion, envdatei, dienste = sys.argv[1], sys.argv[2], sys.argv[3:]
env = {}
for z in open(envdatei, encoding="utf-8"):
    z = z.rstrip("\n")
    if "=" in z and not z.startswith("#"):
        k, v = z.split("=", 1)
        env[k] = v
text = open("compose.json", encoding="utf-8").read()
def wert(var):
    v = env.get(var, "")
    if not v:
        sys.stderr.write(f"required variable {var} is missing a value\n")
        sys.exit(1)
    return v
if aktion == "config":
    print(re.sub(r"\$\{([A-Z_][A-Z0-9_]*)\}", lambda m: wert(m.group(1)), text))
    sys.exit(0)
services = json.loads(text)["services"]
for name in dienste or services:
    image = services[name]["image"]
    m = re.fullmatch(r"(.*)@\$\{([A-Z_][A-Z0-9_]*)\}", image)
    if not m:
        continue
    print(name, m.group(1), wert(m.group(2)))
PY
}

if [ "$1" = compose ]; then
  shift
  envdatei=.env
  if [ "${1:-}" = --env-file ]; then envdatei="$2"; shift 2; fi
  sub="$1"; shift
  case "$sub" in
    version) echo "Docker Compose version v2.99.0" ;;
    config) stack config "$envdatei" ;;
    pull)
      zeilen="$(stack digests "$envdatei" "$@")"
      while read -r _ _ d; do
        [ -n "$d" ] || continue
        in_registry "$d" || { echo "manifest unknown: $d" >&2; exit 1; }
      done <<<"$zeilen" ;;
    up)
      shift
      zeilen="$(stack digests .env "$@")"
      mkdir -p "$F/container"
      while read -r s _ d; do
        [ -n "$s" ] || continue
        printf '%s\n' "$d" >"$F/container/$s"
      done <<<"$zeilen" ;;
    ps) [ ! -f "$F/container/$2" ] || echo "$2" ;;
    *) echo "fake docker compose: $sub unbekannt" >&2; exit 1 ;;
  esac
  exit 0
fi

# registry_datei <ref> — Datei zu <image>:<tag>.
registry_datei() {
  local ref="$1" image name
  image="${ref%:*}"
  name="${image##*/}"
  printf '%s/registry/%s/%s' "$F" "$name" "${ref##*:}"
}

case "$1" in
  version) echo "Docker version 99" ;;
  pull)
    ref="${*: -1}"
    [ -f "$(registry_datei "$ref")" ] || { echo "manifest unknown: $ref" >&2; exit 1; } ;;
  image)
    datei="$(registry_datei "$3")"
    [ -f "$datei" ] || { echo "No such image: $3" >&2; exit 1; }
    d="$(sed -n 's/^digest=//p' "$datei")"
    r="$(sed -n 's/^revision=//p' "$datei")"
    printf '[{"RepoDigests":["%s@%s"],"Config":{"Labels":{"org.opencontainers.image.revision":"%s"}}}]\n' "${3%:*}" "$d" "$r" ;;
  inspect)
    d="$(cat "$F/container/$2")"
    image="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["services"][sys.argv[2]]["image"].split("@")[0])' "$FAKE_STACK/compose.json" "$2")"
    h="$(cat "$F/health/$d" 2>/dev/null || echo healthy)"
    if [ "$h" = none ]; then health=""; else health=",\"Health\":{\"Status\":\"$h\"}"; fi
    printf '[{"Config":{"Image":"%s@%s"},"State":{"Status":"running"%s}}]\n' "$image" "$d" "$health" ;;
  *) echo "fake docker: $1 unbekannt" >&2; exit 1 ;;
esac
