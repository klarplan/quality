#!/usr/bin/env bash
#
# Gemeinsame Funktionen für die Ziel-Schlüssel des Deploy-Runners.
# ziel-schluessel.sh und runner-loop.sh laden die Datei mit «source».
# Die Datei enthält nur Funktionen und führt beim Laden nichts aus.
#
# Zwei Dateien liefern die Daten. Beide liegen in agent-desk, nicht hier:
# quality ist öffentlich.
#   - ziele.conf: je Ziel «name|login|Host-Key|Fingerprint».
#   - repo-ziele.conf: je Repo «repo|ziel», das Repo ohne Org.
# In beiden gelten leere Zeilen und Zeilen mit # am Anfang nicht.
#
# Die Tests dazu enthält lib/runner-deploy-schluessel.test.mjs.

SCHLUESSEL_ORG="standout-ch"

# repo_gueltig <repo>: Exit 0 nur für «standout-ch/<name>».
# Der Name hat 1 bis 100 Zeichen aus Buchstaben, Ziffern, Punkt, _ und -.
# «..» ist verboten.
repo_gueltig() {
  local repo=$1 name
  [[ $repo == "${SCHLUESSEL_ORG}/"* ]] || return 1
  name=${repo#"${SCHLUESSEL_ORG}/"}
  [[ $name =~ ^[A-Za-z0-9._-]{1,100}$ ]] || return 1
  [[ $name != *..* ]] || return 1
  return 0
}

# zeile_suchen <datei> <schluessel>: Gibt die erste Zeile aus, deren erstes
# Feld gleich <schluessel> ist. Exit 1, wenn es keine gibt.
zeile_suchen() {
  local datei=$1 schluessel=$2 line
  while IFS= read -r line || [[ -n $line ]]; do
    [[ -z $line || $line == \#* ]] && continue
    if [[ ${line%%|*} == "$schluessel" ]]; then
      printf '%s\n' "$line"
      return 0
    fi
  done <"$datei"
  return 1
}

# repo_ziel <repo-ziele.conf> <repo>: Gibt das Ziel des Repos aus.
# Exit 1 für ein ungültiges Repo oder ein Repo ohne Eintrag.
repo_ziel() {
  local datei=$1 repo=$2 line ziel
  repo_gueltig "$repo" || return 1
  line=$(zeile_suchen "$datei" "${repo#"${SCHLUESSEL_ORG}/"}") || return 1
  IFS='|' read -r _ ziel _ <<<"$line"
  [[ -n $ziel ]] || return 1
  printf '%s\n' "$ziel"
}

# ziel_zeile <ziele.conf> <name>: Gibt die Zeile des Ziels aus.
# Exit 1, wenn das Ziel fehlt.
ziel_zeile() {
  zeile_suchen "$1" "$2"
}

# host_block <name> <login> <identityfile> <known_hosts>: Ein Host-Block
# für ~/.ssh/config. Ohne Agent, nur mit dem einen Schlüssel, nur mit dem
# bekannten Host-Key. UpdateHostKeys no: known_hosts gehört im Job root,
# ssh soll sie nicht ändern wollen.
host_block() {
  local name=$1 login=$2 identity=$3 known=$4
  cat <<EOF
Host ${name}
  HostName ${login#*@}
  User ${login%@*}
  IdentityFile ${identity}
  IdentitiesOnly yes
  IdentityAgent none
  StrictHostKeyChecking yes
  UserKnownHostsFile ${known}
  UpdateHostKeys no
EOF
}
