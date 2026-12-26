#!/usr/bin/env bash
# Fake für docker und docker compose. Er liest und schreibt Dateien unter
# FAKE_DOCKER_DIR und hängt jeden Aufruf an docker.log an.
#   registry/<name>/<tag> digest=… und revision=… eines gebauten Image
#                         (<name> ist der letzte Teil des Image-Namens)
#   container/<dienst>    Digest, mit dem der Dienst zuletzt gestartet wurde
#   dienste               je Dienst eine Zeile «<dienst> <image> <VAR oder -> [abhängigkeit…]»,
#                         dieselben Dienste wie in compose.json
#   health/<digest>       healthy | unhealthy | none (Standard healthy)
#   lokal/<id>            ein lokales Image: je Zeile ein Name (<image>:<tag> oder <image>@<digest>).
#                         <id> ist sha256 von «id:<digest>», ohne Präfix sha256:.
#   rmi-rot               liegt die Datei da, scheitert jedes docker rmi.
#   containerd            liegt die Datei da, verhält sich docker rmi wie im containerd-Store
#                         (Docker 29): Ein Tag nimmt die Digest-Namen seines Repositories mit.
#                         Ein späteres docker rmi <image>@<digest> meldet «No such image».
# compose-Befehle laufen im Stack-Ordner und lesen dort .env und compose.json.
# Jeder Dienst nennt sein Image als <image>@${VAR}. VAR steht in der .env.
set -euo pipefail
F="$FAKE_DOCKER_DIR"
printf '%s\n' "$*" >>"$F/docker.log"
in_registry() { grep -rqxF "digest=$1" "$F/registry" 2>/dev/null; }

# lokal_id <digest> — Image-ID ohne Präfix sha256:, wie im Fixture.
# sha256sum gibt es auf Ubuntu, shasum auf jedem macOS. python3 startet deutlich langsamer.
lokal_id() {
  local summe
  if command -v sha256sum >/dev/null; then summe="$(printf 'id:%s' "$1" | sha256sum)"; else summe="$(printf 'id:%s' "$1" | shasum -a 256)"; fi
  printf '%s\n' "${summe%% *}"
}

# lokal_neu <name> <digest> — legt das Image an oder gibt ihm einen weiteren Namen.
lokal_neu() {
  local datei
  mkdir -p "$F/lokal"
  datei="$F/lokal/$(lokal_id "$2")"
  touch "$datei"
  grep -qxF -- "$1" "$datei" || printf '%s\n' "$1" >>"$datei"
}

# lokal_datei <ref> — Datei zu einer ID (sha256:…) oder einem Namen. Exit 1, wenn es keine gibt.
lokal_datei() {
  local f
  case "$1" in
    sha256:*) f="$F/lokal/${1#sha256:}" ;;
    *) f="$(grep -lxF -- "$1" "$F"/lokal/* 2>/dev/null | head -n 1)" || true ;;
  esac
  [ -n "$f" ] && [ -f "$f" ] || return 1
  printf '%s' "$f"
}

# repo_von <name> — Name ohne :tag oder @digest.
repo_von() {
  local letzter="${1##*/}"
  printf '%s%s\n' "${1%"$letzter"}" "${letzter%%[:@]*}"
}

# env_wert <envdatei> <VAR> — setzt WERT. Die letzte Zeile gilt. Fehlt die Variable
# oder ist sie leer, endet der Aufruf wie docker compose mit Exit 1.
env_wert() {
  local z
  WERT=""
  while IFS= read -r z || [ -n "$z" ]; do
    case "$z" in "$2="*) WERT="${z#*=}" ;; esac
  done <"$1"
  [ -n "$WERT" ] || { echo "required variable $2 is missing a value" >&2; exit 1; }
}

# dienst <name> — setzt IMAGE, VAR und DEPS aus der Tabelle. Exit 1, wenn es ihn nicht gibt.
dienst() {
  local name
  while read -r name IMAGE VAR DEPS; do
    [ "$name" != "$1" ] || return 0
  done <"$F/dienste"
  echo "no such service: $1" >&2
  exit 1
}

# stack <aktion> <envdatei> [dienst…] — wertet den Stack mit der env-Datei aus.
#   config   compose.json mit eingesetzten Werten
#   deps     je Abhängigkeit der Dienste eine Zeile
#   digests  je Dienst eine Zeile «<dienst> <image> <digest>»
# Bash liest die Tabelle selbst. Ein python3 je Aufruf kostete ein Fünftel der CPU-Zeit
# der Image-Tests.
stack() {
  local aktion="$1" envdatei="$2" text d name rest
  shift 2
  if [ "$aktion" = config ]; then
    text="$(<compose.json)"
    while [[ $text =~ \$\{([A-Z_][A-Z0-9_]*)\} ]]; do
      name="${BASH_REMATCH[1]}"
      env_wert "$envdatei" "$name"
      text="${text//"\${$name}"/$WERT}"
    done
    printf '%s\n' "$text"
    return
  fi
  if [ $# = 0 ]; then
    while read -r name rest; do set -- "$@" "$name"; done <"$F/dienste"
  fi
  for name in "$@"; do
    dienst "$name"
    if [ "$aktion" = deps ]; then
      for d in $DEPS; do printf '%s\n' "$d"; done
    elif [ "$VAR" != - ]; then
      env_wert "$envdatei" "$VAR"
      printf '%s %s %s\n' "$name" "$IMAGE" "$WERT"
    fi
  done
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
      while read -r _ img d; do
        [ -n "$d" ] || continue
        in_registry "$d" || { echo "manifest unknown: $d" >&2; exit 1; }
        lokal_neu "$img@$d" "$d"
      done <<<"$zeilen" ;;
    up)
      # up -d [--no-deps] [--no-recreate] <dienst…>. Ohne --no-deps nimmt up die
      # Abhängigkeiten aus depends_on mit und erstellt sie neu, als wiche ihre
      # Konfiguration ab. --no-recreate lässt jeden bestehenden Container stehen.
      nodeps=0 norecreate=0
      while [ "${1:-}" != "${1#-}" ]; do
        case "$1" in
          --no-deps) nodeps=1 ;;
          --no-recreate) norecreate=1 ;;
        esac
        shift
      done
      mkdir -p "$F/container" "$F/erstellt"
      ziele=("$@")
      if [ "$nodeps" = 0 ]; then
        while read -r dep; do [ -n "$dep" ] && ziele+=("$dep"); done < <(stack deps .env "$@")
      fi
      digests="$(stack digests .env "$@")"
      for s in "${ziele[@]}"; do
        if [ "$norecreate" = 1 ] && [ -f "$F/container/$s" ]; then continue; fi
        d="$(awk -v s="$s" '$1 == s {print $3}' <<<"$digests")"
        printf '%s\n' "${d:-ohne-digest}" >"$F/container/$s"
        printf '%s\n' "$s" >>"$F/erstellt/$s"
      done ;;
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
    datei="$(registry_datei "$ref")"
    [ -f "$datei" ] || { echo "manifest unknown: $ref" >&2; exit 1; }
    d="$(sed -n 's/^digest=//p' "$datei")"
    lokal_neu "$ref" "$d"
    lokal_neu "${ref%:*}@$d" "$d" ;;
  ps)
    # docker ps -aq: Container-IDs sind im Fake die Dienstnamen.
    ls "$F/container" ;;
  images)
    # docker images --no-trunc --format '{{.Repository}} {{.ID}}'
    for datei in "$F"/lokal/*; do
      [ -f "$datei" ] || continue
      while IFS= read -r n; do
        [ -n "$n" ] && printf '%s sha256:%s\n' "$(repo_von "$n")" "${datei##*/}"
      done <"$datei"
    done ;;
  rmi)
    [ ! -e "$F/rmi-rot" ] || { echo "Error response from daemon: rmi rot" >&2; exit 1; }
    shift
    for n in "$@"; do
      datei="$(lokal_datei "$n")" || { echo "No such image: $n" >&2; exit 1; }
      rest="$(grep -vxF -- "$n" "$datei" || true)"
      if [ -e "$F/containerd" ] && [ "$n" = "${n%@*}" ]; then
        r="$(repo_von "$n")"
        rest="$(grep -vF -- "$r@" <<<"$rest" || true)"
      fi
      if [ -z "$rest" ]; then
        for c in "$F"/container/*; do
          if [ "$(lokal_id "$(cat "$c")")" = "${datei##*/}" ]; then
            echo "conflict: unable to remove repository reference $n (container ${c##*/} is using it)" >&2
            exit 1
          fi
        done
        rm -f "$datei"
      else
        printf '%s\n' "$rest" >"$datei"
      fi
    done ;;
  image)
    if [ "${3:-}" = -f ]; then
      # docker image inspect -f <format> <ref>: {{.Id}} oder die Namen.
      datei="$(lokal_datei "$5")" || { echo "No such image: $5" >&2; exit 1; }
      case "$4" in
        *.Id*) printf 'sha256:%s\n' "${datei##*/}" ;;
        *) cat "$datei" ;;
      esac
      exit 0
    fi
    case "$3" in
      sha256:*)
        # docker image inspect <id>: Gibt es das lokale Image noch?
        lokal_datei "$3" >/dev/null || { echo "No such image: $3" >&2; exit 1; }
        echo '[{}]'
        exit 0 ;;
    esac
    datei="$(registry_datei "$3")"
    [ -f "$datei" ] || { echo "No such image: $3" >&2; exit 1; }
    d="$(sed -n 's/^digest=//p' "$datei")"
    r="$(sed -n 's/^revision=//p' "$datei")"
    printf '[{"RepoDigests":["%s@%s"],"Config":{"Labels":{"org.opencontainers.image.revision":"%s"}}}]\n' "${3%:*}" "$d" "$r" ;;
  inspect)
    if [ "$2" = -f ]; then
      # docker inspect -f '{{.Image}}' <container…>: Image-ID je Container.
      shift 3
      for c in "$@"; do printf 'sha256:%s\n' "$(lokal_id "$(cat "$F/container/$c")")"; done
      exit 0
    fi
    d="$(cat "$F/container/$2")"
    dienst "$2"
    h="$(cat "$F/health/$d" 2>/dev/null || echo healthy)"
    if [ "$h" = none ]; then health=""; else health=",\"Health\":{\"Status\":\"$h\"}"; fi
    printf '[{"Config":{"Image":"%s@%s"},"State":{"Status":"running"%s}}]\n' "$IMAGE" "$d" "$health" ;;
  *) echo "fake docker: $1 unbekannt" >&2; exit 1 ;;
esac
