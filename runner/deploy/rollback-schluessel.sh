#!/usr/bin/env bash
#
# Gibt dem Rollback-Runner (User deploy-rb) die Schlüssel der Deploy-Ziele.
# Als root auf dem Deploy-Runner ausführen:
#
#   bash /opt/deploy-runner/rollback-schluessel.sh
#
# Das Skript kopiert ziel-*, config und known_hosts aus /home/deploy/.ssh
# nach /home/deploy-rb/.ssh. Die Ziele brauchen so keinen neuen Eintrag:
# Beide User nutzen dieselben Schlüssel.
# Schlüssel, die es bei deploy nicht mehr gibt, entfernt es bei deploy-rb.
#
# provision.sh ruft das Skript auf. Nach jedem Lauf von ziel-schluessel.sh
# führe nur dieses Skript erneut aus. provision.sh startet die Dienste neu
# und bricht so einen laufenden Deploy ab.
#
# Danach prüfen: sudo -u deploy-rb -H bash login-test.sh
#
# Mit «source» geladen, führt das Skript nichts aus.
# Die Tests dazu enthält lib/runner-deploy-provision.test.mjs.

set -euo pipefail

QUELLE=/home/deploy/.ssh
ZIEL=/home/deploy-rb/.ssh

# kopieren <quelle> <ziel>: Kopiert die Dateien mit Modus 0600, Ordner 0700.
kopieren() {
  local quelle=$1 ziel=$2 f name
  shopt -s nullglob
  local schluessel=("$quelle"/ziel-*)
  if [[ ${#schluessel[@]} -eq 0 ]]; then
    echo "In ${quelle} liegen keine Schlüssel. Zuerst ziel-schluessel.sh als deploy ausführen."
    return 0
  fi
  install -d -m 0700 "$ziel"
  for f in "$ziel"/ziel-*; do
    [[ -e "$quelle/$(basename "$f")" ]] || rm -f "$f"
  done
  for f in "${schluessel[@]}" "$quelle/config" "$quelle/known_hosts"; do
    name=$(basename "$f")
    install -m 0600 "$f" "$ziel/$name"
  done
  echo "Schlüssel kopiert: ${#schluessel[@]} Dateien ziel-* nach ${ziel}."
}

main() {
  if [[ $EUID -ne 0 ]]; then
    echo "Als root ausführen." >&2
    exit 1
  fi
  kopieren "$QUELLE" "$ZIEL"
  if [[ -d $ZIEL ]]; then
    chown -R deploy-rb:deploy-rb "$ZIEL"
  fi
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
