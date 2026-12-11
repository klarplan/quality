#!/usr/bin/env bash
#
# Job-Start-Hook des Deploy-Runners. Der Runner ruft ihn vor jedem Job auf
# (ACTIONS_RUNNER_HOOK_JOB_STARTED in der .env des Runners).
#
# Zugelassen ist genau ein Fall: workflow_dispatch auf refs/heads/main aus
# .github/workflows/deploy.yml eines Repos der Org standout-ch.
# Der Rollback-Runner läuft als User deploy-rb (Label deploy-rollback).
# Dort muss zusätzlich inputs.aktion im Event «rollback» sein.
# Die Rolle kommt aus dem echten User, nicht aus einer Variable des Jobs.
# Die Org ist im Free-Plan und hat keinen Branch-Schutz. Dieser Hook ist
# darum der einzige Schutz davor, dass Code von einem Branch oder aus einem
# anderen Workflow die Schlüssel der Deploy-Ziele liest.
#
# Exit 1 allein reicht nicht. Der Job gilt dann als fehlgeschlagen, aber
# Schritte mit always() laufen trotzdem. Belegt am 30.11.2026 in Run
# 46415354569 (calcup): «Tamper-Check» lief nach abgewiesenem Hook.
# Darum beendet der Hook bei jeder Abweisung alle Prozesse seines Users.
# Der Runner stirbt, bevor ein Schritt startet. systemd startet
# runner-loop.sh danach mit einem frischen Runner neu.
# Der andere Runner läuft unter dem anderen User und läuft weiter.
#
# Schlüssel je Job: Nach der Zulassung schreibt der Hook die Knopf-Eingabe
# «ziel» (inputs.ziel, falls gesetzt) nach $LAUF_DIR/<user>/anfrage/ziel und
# danach das Repo nach $LAUF_DIR/<user>/anfrage/repo. runner-loop.sh (root)
# prüft beides gegen repo-ziele.conf und legt genau den Schlüssel des einen
# Ziels ab. Kommt ssh/config nicht innerhalb von WARTEN Sekunden, weist der
# Hook den Lauf ab.
#
# Fehlt eine Variable, gilt der Lauf als abgewiesen.
# Mit «source» geladen, führt das Skript nichts aus.
# Den Test dazu enthält lib/runner-deploy-hook.test.mjs.

set -uo pipefail

ORG="standout-ch"
REF="refs/heads/main"
WORKFLOW=".github/workflows/deploy.yml"
# Fest, nicht aus der Umgebung: Der Schutz hängt so nicht davon ab, welche
# Variablen der Runner dem Hook mitgibt.
LAUF_DIR=/run/deploy-runner
WARTEN=30

# ich: User, unter dem der Runner läuft (deploy oder deploy-rb).
ich() {
  id -un
}

# runner_beenden: Beendet Runner.Listener, Runner.Worker und den Hook selbst.
# Nur der eigene User. Der andere Runner läuft weiter.
runner_beenden() {
  pkill -KILL -u "$(ich)"
}

abweisen() {
  echo "Deploy-Runner: Lauf abgewiesen. $1" >&2
  echo "Zugelassen ist nur workflow_dispatch auf ${REF} aus ${WORKFLOW} der Org ${ORG}." >&2
  # Ins Journal von deploy-runner.service, falls der Job-Log den Text verliert.
  logger -t deploy-runner "Lauf abgewiesen ($(ich)): $1 (${GITHUB_REPOSITORY:-?} ${GITHUB_WORKFLOW_REF:-?})" 2>/dev/null || true
  runner_beenden
  exit 1
}

# schluessel_anfordern <repo> [wert]: Fordert den Schlüssel des Repos beim
# Loop an und wartet auf ihn. Weist ab, wenn er nicht kommt. Den Wert
# schreibt der Hook vor dem Repo: anfrage/repo ist das Signal an den Loop.
schluessel_anfordern() {
  local repo=$1 wert=${2:-} basis i
  basis="${LAUF_DIR}/$(ich)"
  if [[ -n $wert ]]; then
    printf '%s\n' "$wert" >"$basis/anfrage/ziel" 2>/dev/null ||
      abweisen "Anfrage für den Schlüssel nicht möglich."
  fi
  printf '%s\n' "$repo" >"$basis/anfrage/repo" 2>/dev/null ||
    abweisen "Anfrage für den Schlüssel nicht möglich."
  for ((i = 0; i < WARTEN * 10; i++)); do
    [[ -f "$basis/ssh/config" ]] && return 0
    sleep 0.1
  done
  abweisen "Kein Schlüssel für '${repo}' (Ziel '${wert}'). Fehlt das Repo oder der Wert in repo-ziele.conf?"
}

main() {
  local event=${GITHUB_EVENT_NAME:-}
  local ref=${GITHUB_REF:-}
  local repo=${GITHUB_REPOSITORY:-}
  local owner=${GITHUB_REPOSITORY_OWNER:-}
  local workflow_ref=${GITHUB_WORKFLOW_REF:-}

  [[ $event == "workflow_dispatch" ]] || abweisen "Ereignis: '${event}'."
  [[ $ref == "$REF" ]] || abweisen "Ref: '${ref}'."
  [[ $owner == "$ORG" ]] || abweisen "Owner: '${owner}'."
  [[ $repo == "${ORG}/"* ]] || abweisen "Repository: '${repo}'."
  [[ $workflow_ref == "${repo}/${WORKFLOW}@${REF}" ]] || abweisen "Workflow: '${workflow_ref}'."

  local user aktion
  user=$(ich)
  case $user in
    deploy) ;;
    deploy-rb)
      # Fehlt die Datei oder ist sie kein JSON, bleibt aktion leer.
      aktion=$(jq -r '.inputs.aktion // empty' "${GITHUB_EVENT_PATH:-/nonexistent}" 2>/dev/null) || aktion=""
      [[ $aktion == "rollback" ]] || abweisen "Rollback-Runner, Aktion: '${aktion}'. Zugelassen ist nur rollback."
      ;;
    *) abweisen "User: '${user}'." ;;
  esac

  # Knopf-Eingabe «ziel». Fehlt sie oder ist das Event kein JSON, bleibt der
  # Wert leer. Der Loop prüft den Wert, nicht der Hook.
  local wert
  wert=$(jq -r '.inputs.ziel // empty' "${GITHUB_EVENT_PATH:-/nonexistent}" 2>/dev/null) || wert=""
  schluessel_anfordern "$repo" "$wert"
  echo "Deploy-Runner: Lauf zugelassen (${workflow_ref})."
  exit 0
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
