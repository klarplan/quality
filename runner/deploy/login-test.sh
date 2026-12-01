#!/usr/bin/env bash
#
# Login-Test je Deploy-Ziel. Auf dem Deploy-Runner als root ausführen:
#
#   bash /opt/deploy-runner/login-test.sh [ziele.conf]
#
# Die Runner-User deploy und deploy-rb haben ausserhalb eines Jobs keinen
# Schlüssel. Der Test nutzt darum die Schlüssel in ZIELE_DIR, Vorgabe
# /etc/deploy-runner/ziele, mit der config von ziel-schluessel.sh.
#
# Ohne Argument gilt /opt/deploy-runner/ziele.conf (Format: ziel-schluessel.sh).
# Exit 0 nur, wenn jedes Ziel OK meldet.
# Den Test dazu enthält lib/runner-deploy-login.test.mjs.

set -uo pipefail

CONF=${1:-/opt/deploy-runner/ziele.conf}
if [[ ! -r $CONF ]]; then
  echo "ziele.conf fehlt oder ist nicht lesbar: ${CONF}" >&2
  exit 1
fi
ZIELE=()
while IFS='|' read -r name _; do
  [[ -z $name || $name == \#* ]] && continue
  ZIELE+=("$name")
done <"$CONF"

SSH_CONFIG="${ZIELE_DIR:-/etc/deploy-runner/ziele}/config"

fehler=0
for z in "${ZIELE[@]}"; do
  ssh -F "$SSH_CONFIG" -o BatchMode=yes -o ConnectTimeout=10 "$z" true </dev/null >/dev/null 2>&1
  rc=$?
  if [[ $rc -eq 0 ]]; then
    printf '%-20s OK\n' "$z"
  else
    printf '%-20s FAIL (rc=%d)\n' "$z" "$rc"
    fehler=1
  fi
done
exit "$fehler"
