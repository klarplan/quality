#!/usr/bin/env bash
#
# Registriert eine GitHub-Actions-Runner-Instanz für EIN Repository und
# installiert sie als systemd-Service. Läuft auf der Runner-VM, mit sudo.
#
#   sudo ./register.sh <owner/repo> <instanz-nr> <standard|label>
#
# Das Registrierungs-Token kommt über stdin. In der Befehlszeile wäre es für
# jeden Prozess der VM lesbar und könnte in einem Log landen. Das Token ist
# 1 Stunde gültig. Vom Arbeitsrechner aus, ohne Umweg über eine Variable:
#
#   gh api -X POST repos/<owner/repo>/actions/runners/registration-token -q .token |
#     ssh root@<vm> 'bash register.sh <owner/repo> <instanz-nr> <standard|label>'
#
# Das Label ist Pflicht, damit es niemand vergisst:
#
#   standard  self-hosted, linux und x64. Der Runner nimmt jeden Job mit
#             `runs-on: self-hosted` an, auch aus einer alten Workflow-Datei.
#   <label>   Nur dieses Label, ohne die Standard-Labels. Der Runner nimmt nur
#             Jobs an, die genau dieses Label verlangen.
#
# Persönliche Accounts kennen keine Org-Runner — deshalb je Repository eine
# eigene Instanz. Mehrere Instanzen desselben Repos (instanz-nr 1, 2, …)
# erlauben parallele Jobs.

set -euo pipefail

# GitHub lehnt die Registrierung alter Versionen ab, auch wenn bestehende
# Runner sich selbst aktualisieren. Am 03.10.2026 scheiterte 2.328.0 an der
# Mindestversion 2.329.0. Vor einer Registrierung die neueste Version prüfen:
#   gh api repos/actions/runner/releases/latest -q .tag_name
RUNNER_VERSION="2.338.2"

if [[ $# -ne 3 ]]; then
  echo "Aufruf: sudo $0 <owner/repo> <instanz-nr> <standard|label>, Token über stdin" >&2
  exit 1
fi

REPO="$1"
NR="$2"
LABEL="$3"

if [[ ! "$NR" =~ ^[1-9][0-9]*$ ]]; then
  echo "Die Instanz-Nummer ist keine Zahl ab 1: $NR" >&2
  exit 1
fi
# GitHub unterscheidet bei Labels keine Gross- und Kleinschreibung.
case "$(tr '[:upper:]' '[:lower:]' <<<"$LABEL")" in
  standard)
    LABEL_ARGS=(--labels 'self-hosted,linux,x64')
    ;;
  self-hosted | linux | x64)
    echo "$LABEL ist ein Standard-Label. Nimm «standard» oder ein eigenes Label." >&2
    exit 1
    ;;
  *)
    if [[ ! "$LABEL" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
      echo "Gib genau ein Label an, ohne Komma und Leerzeichen: $LABEL" >&2
      exit 1
    fi
    LABEL_ARGS=(--no-default-labels --labels "$LABEL")
    ;;
esac

if [[ $EUID -ne 0 ]]; then
  echo "Mit sudo ausführen." >&2
  exit 1
fi
TOKEN=''
read -r TOKEN || true
if [[ -z "$TOKEN" ]]; then
  echo "Kein Token auf stdin." >&2
  exit 1
fi

NAME="$(basename "$REPO")"
DIR="/opt/gh-runner/${NAME}/${NR}"
HOSTNAME_SHORT="$(hostname -s)"

if [[ -f "$DIR/.runner" ]]; then
  echo "In $DIR ist schon ein Runner registriert." >&2
  exit 1
fi

echo "==> Runner-Software v${RUNNER_VERSION} nach $DIR"
mkdir -p "$DIR"
TARBALL="actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
if [[ ! -f "/opt/gh-runner/${TARBALL}" ]]; then
  curl -fsSL -o "/opt/gh-runner/${TARBALL}" \
    "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/${TARBALL}"
fi
tar -xzf "/opt/gh-runner/${TARBALL}" -C "$DIR"
chown -R runner:runner "$DIR"

echo "==> Registrieren bei github.com/${REPO}"
cd "$DIR"
# config.sh liest das Token aus ACTIONS_RUNNER_INPUT_TOKEN, hält es aus seinen
# Logs heraus und löscht die Variable danach. Das Token geht über stdin an die
# Shell des Users runner. Mit --preserve-env schriebe sudo den Wert in sein Log.
# shellcheck disable=SC2016 # Die Variablen gehören der inneren Shell.
printf '%s\n' "$TOKEN" | sudo -u runner bash -c '
  read -r token
  export ACTIONS_RUNNER_INPUT_TOKEN="$token"
  exec "$@" </dev/null
' bash ./config.sh \
  --url "https://github.com/${REPO}" \
  --name "${HOSTNAME_SHORT}-${NAME}-${NR}" \
  "${LABEL_ARGS[@]}" \
  --unattended --replace

echo "==> systemd-Service"
./svc.sh install runner
./svc.sh start

echo "Fertig: ${HOSTNAME_SHORT}-${NAME}-${NR} für ${REPO} läuft."
