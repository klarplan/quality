#!/usr/bin/env bash
#
# Gemeinsame Funktionen für die Ziel-Schlüssel des Deploy-Runners.
# ziel-schluessel.sh und runner-loop.sh laden die Datei mit «source».
# Die Datei enthält nur Funktionen und führt beim Laden nichts aus.
#
# Zwei Dateien liefern die Daten. Beide liegen in agent-desk, nicht hier:
# quality ist öffentlich.
#   - ziele.conf: je Ziel «name|login|Host-Key|Fingerprint».
#   - repo-ziele.conf: je Zeile «repo|ziel» oder «repo|ziel|wert», das
#     Repo ohne Org. Ein Repo darf mehrere Zeilen haben. Der Wert ist die
#     Knopf-Eingabe «ziel» des Laufs (inputs.ziel) und wählt die Zeile.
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

# wert_gueltig <wert>: Exit 0 nur für 1 bis 40 Zeichen aus a-z, 0-9 und -.
wert_gueltig() {
  [[ $1 =~ ^[a-z0-9-]{1,40}$ ]]
}

# repo_ziel <repo-ziele.conf> <repo> [wert]: Gibt das Ziel des Repos aus.
# Hat das Repo genau eine Zeile ohne Wert, gilt deren Ziel, egal welcher
# Wert kommt. Sonst gilt die eine Zeile, deren Wert gleich <wert> ist.
# Exit 1 für ein ungültiges Repo, ein Repo ohne Eintrag, einen fehlenden
# oder unbekannten Wert und einen Wert, den zwei Zeilen nennen.
repo_ziel() {
  local datei=$1 repo=$2 wert=${3:-} name line r z w
  local -a ziele=() werte=()
  repo_gueltig "$repo" || return 1
  name=${repo#"${SCHLUESSEL_ORG}/"}
  while IFS= read -r line || [[ -n $line ]]; do
    [[ -z $line || $line == \#* ]] && continue
    IFS='|' read -r r z w _ <<<"$line"
    [[ $r == "$name" ]] || continue
    ziele+=("$z")
    werte+=("$w")
  done <"$datei"
  if ((${#ziele[@]} == 1)) && [[ -z ${werte[0]} ]]; then
    [[ -n ${ziele[0]} ]] || return 1
    printf '%s\n' "${ziele[0]}"
    return 0
  fi
  [[ -n $wert ]] || return 1
  local i treffer=""
  for i in "${!ziele[@]}"; do
    [[ ${werte[i]} == "$wert" ]] || continue
    [[ -z $treffer ]] || return 1
    treffer=${ziele[i]}
    [[ -n $treffer ]] || return 1
  done
  [[ -n $treffer ]] || return 1
  printf '%s\n' "$treffer"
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
