#!/usr/bin/env bash
# Fake für docker und docker compose. Er liest und schreibt Dateien unter
# FAKE_DOCKER_DIR und hängt jeden Aufruf an docker.log an.
#   registry/<tag>       digest=… und revision=… eines gebauten Image
#   container/<dienst>   Digest, mit dem der Dienst zuletzt gestartet wurde
#   health/<digest>      healthy | unhealthy | none (Standard healthy)
# compose-Befehle laufen im Stack-Ordner und lesen dort .env und compose.json.
set -euo pipefail
F="$FAKE_DOCKER_DIR"
printf '%s\n' "$*" >>"$F/docker.log"
env_digest() { sed -n "s/^$FAKE_DIGEST_VAR=//p" "$1" | tail -n 1; }
in_registry() { grep -qxF "digest=$1" "$F"/registry/* 2>/dev/null; }
if [ "$1" = compose ]; then
  shift
  envdatei=.env
  if [ "${1:-}" = --env-file ]; then envdatei="$2"; shift 2; fi
  sub="$1"; shift
  case "$sub" in
    version) echo "Docker Compose version v2.99.0" ;;
    config)
      d="$(env_digest "$envdatei")"
      [ -n "$d" ] || { echo "required variable $FAKE_DIGEST_VAR is missing a value" >&2; exit 1; }
      sed "s|\${$FAKE_DIGEST_VAR}|$d|g" compose.json ;;
    pull)
      d="$(env_digest "$envdatei")"
      in_registry "$d" || { echo "manifest unknown: $d" >&2; exit 1; } ;;
    up)
      shift
      d="$(env_digest .env)"
      mkdir -p "$F/container"
      for s in "$@"; do printf '%s\n' "$d" >"$F/container/$s"; done ;;
    ps) [ ! -f "$F/container/$2" ] || echo "$2" ;;
    *) echo "fake docker compose: $sub unbekannt" >&2; exit 1 ;;
  esac
  exit 0
fi
case "$1" in
  version) echo "Docker version 99" ;;
  pull)
    ref="${*: -1}"
    tag="${ref##*:}"
    [ -f "$F/registry/$tag" ] || { echo "manifest unknown: $ref" >&2; exit 1; } ;;
  image)
    tag="${3##*:}"
    [ -f "$F/registry/$tag" ] || { echo "No such image: $3" >&2; exit 1; }
    d="$(sed -n 's/^digest=//p' "$F/registry/$tag")"
    r="$(sed -n 's/^revision=//p' "$F/registry/$tag")"
    printf '[{"RepoDigests":["%s@%s"],"Config":{"Labels":{"org.opencontainers.image.revision":"%s"}}}]\n' "${3%:*}" "$d" "$r" ;;
  inspect)
    d="$(cat "$F/container/$2")"
    h="$(cat "$F/health/$d" 2>/dev/null || echo healthy)"
    if [ "$h" = none ]; then health=""; else health=",\"Health\":{\"Status\":\"$h\"}"; fi
    printf '[{"Config":{"Image":"%s@%s"},"State":{"Status":"running"%s}}]\n' "$FAKE_IMAGE" "$d" "$health" ;;
  *) echo "fake docker: $1 unbekannt" >&2; exit 1 ;;
esac
