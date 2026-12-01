#!/usr/bin/env bash
#
# Legt auf dem Deploy-Runner je Deploy-Ziel einen eigenen SSH-Schlüssel an.
# Schreibt dazu config und known_hosts. Als root ausführen:
#
#   bash /opt/deploy-runner/ziel-schluessel.sh [ziele.conf]
#
# Ohne Argument gilt /opt/deploy-runner/ziele.conf.
# Alles liegt in ZIELE_DIR, Vorgabe /etc/deploy-runner/ziele (0700, nur root).
# Ein Job sieht diesen Ordner nie. runner-loop.sh gibt je Job genau einen
# Schlüssel frei. config und known_hosts hier braucht nur login-test.sh.
# Das Skript ist idempotent. Ein vorhandener Schlüssel bleibt, config und
# known_hosts schreibt es jedes Mal neu.
#
# ziele.conf enthält je Ziel eine Zeile «name|login|Host-Key|Fingerprint».
# Leere Zeilen und Zeilen mit # am Anfang gelten nicht.
# Die Datei liegt in agent-desk (doc/deploy-runner/ziele.conf), nicht hier:
# quality ist öffentlich, Logins und Adressen der Ziele gehören nicht hinein.
#
# Die Host-Keys stammen aus ~/.ssh/known_hosts des mini. Dort sind sie durch
# erfolgreiche Logins belegt. ssh-keyscan ist verboten
# (doc/deploy-standard.md in agent-desk, Abschnitt 5).
# Vor dem Schreiben prüft das Skript jeden Host-Key gegen seinen Fingerprint.
# So fällt ein Tippfehler in einer Zeile auf.
#
# Am Ende gibt es die Public Keys aus. Sie werden je Ziel eingetragen.
# Den Test dazu enthält lib/runner-deploy-ziele.test.mjs.

set -euo pipefail

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/schluessel-lib.sh"

CONF=${1:-/opt/deploy-runner/ziele.conf}
if [[ ! -r $CONF ]]; then
  echo "ziele.conf fehlt oder ist nicht lesbar: ${CONF}" >&2
  exit 1
fi
ZIELE=()
while IFS= read -r line; do
  [[ -z $line || $line == \#* ]] && continue
  ZIELE+=("$line")
done <"$CONF"
if [[ ${#ZIELE[@]} -eq 0 ]]; then
  echo "${CONF} enthält kein Ziel." >&2
  exit 1
fi

SSH_DIR=${ZIELE_DIR:-/etc/deploy-runner/ziele}

# Vor «Schlüssel je Job» lagen die Schlüssel in ~/.ssh von deploy. Die Ziele
# kennen genau diese. provision.sh übernimmt sie nach SSH_DIR. Läuft dieses
# Skript vorher, entstünden neue Schlüssel, die kein Ziel kennt.
ALT_SSH=${ALT_SSH:-/home/deploy/.ssh}
shopt -s nullglob
neu=("$SSH_DIR"/ziel-*)
alt=()
[[ -d $ALT_SSH && ! -L $ALT_SSH ]] && alt=("$ALT_SSH"/ziel-*)
shopt -u nullglob
if [[ ${#neu[@]} -eq 0 && ${#alt[@]} -gt 0 ]]; then
  echo "In ${ALT_SSH} liegen noch Schlüssel. Zuerst provision.sh ausführen, es übernimmt sie." >&2
  exit 1
fi
install -d -m 700 "$SSH_DIR"
chmod 700 "$SSH_DIR"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

echo "==> Host-Keys gegen Fingerprints prüfen"
: >"$tmp/known_hosts"
for z in "${ZIELE[@]}"; do
  IFS='|' read -r name login key fingerprint <<<"$z"
  host=${login#*@}
  line="${host} ssh-ed25519 ${key}"
  echo "$line" >"$tmp/one"
  ist=$(ssh-keygen -l -f "$tmp/one" | awk '{print $2}')
  if [[ $ist != "$fingerprint" ]]; then
    echo "Host-Key von ${name} (${host}) passt nicht: ${ist} statt ${fingerprint}." >&2
    exit 1
  fi
  echo "$line" >>"$tmp/known_hosts"
done
install -m 644 "$tmp/known_hosts" "$SSH_DIR/known_hosts"

echo "==> Schlüssel je Ziel"
for z in "${ZIELE[@]}"; do
  IFS='|' read -r name _ _ _ <<<"$z"
  key="$SSH_DIR/ziel-${name}"
  if [[ ! -f $key ]]; then
    ssh-keygen -q -t ed25519 -N '' -C "deploy-runner-${name}" -f "$key"
  fi
  chmod 600 "$key"
done

echo "==> ssh-config"
{
  echo "# Geschrieben von ziel-schluessel.sh. Änderungen gehen beim nächsten Lauf verloren."
  for z in "${ZIELE[@]}"; do
    IFS='|' read -r name login _ _ <<<"$z"
    echo
    host_block "$name" "$login" "${SSH_DIR}/ziel-${name}" "${SSH_DIR}/known_hosts"
  done
} >"$tmp/config"
install -m 600 "$tmp/config" "$SSH_DIR/config"

echo "==> Public Keys zum Eintragen beim Ziel"
for z in "${ZIELE[@]}"; do
  IFS='|' read -r name login _ _ <<<"$z"
  echo "# ${name} (${login})"
  cat "$SSH_DIR/ziel-${name}.pub"
done
