#!/usr/bin/env bash
#
# Legt auf dem Deploy-Runner je Deploy-Ziel einen eigenen SSH-Schlüssel an.
# Schreibt dazu ~/.ssh/config und ~/.ssh/known_hosts. Als User deploy ausführen:
#
#   sudo -u deploy -H bash ziel-schluessel.sh [ziele.conf]
#
# Ohne Argument gilt /opt/deploy-runner/ziele.conf.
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

SSH_DIR="${HOME}/.ssh"
install -d -m 700 "$SSH_DIR"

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
    cat <<EOF

Host ${name}
  HostName ${login#*@}
  User ${login%@*}
  IdentityFile ~/.ssh/ziel-${name}
  IdentitiesOnly yes
  IdentityAgent none
  StrictHostKeyChecking yes
  UserKnownHostsFile ~/.ssh/known_hosts
EOF
  done
} >"$tmp/config"
install -m 600 "$tmp/config" "$SSH_DIR/config"

echo "==> Public Keys zum Eintragen beim Ziel"
for z in "${ZIELE[@]}"; do
  IFS='|' read -r name login _ _ <<<"$z"
  echo "# ${name} (${login})"
  cat "$SSH_DIR/ziel-${name}.pub"
done
