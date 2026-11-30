#!/usr/bin/env bash
#
# Job-Start-Hook des Deploy-Runners. Der Runner ruft ihn vor jedem Job auf
# (ACTIONS_RUNNER_HOOK_JOB_STARTED in der .env des Runners).
#
# Zugelassen ist genau ein Fall: workflow_dispatch auf refs/heads/main aus
# .github/workflows/deploy.yml eines Repos der Org standout-ch.
# Die Org ist im Free-Plan und hat keinen Branch-Schutz. Dieser Hook ist
# darum der einzige Schutz davor, dass Code von einem Branch oder aus einem
# anderen Workflow die Schlüssel der Deploy-Ziele liest.
#
# Exit 1 allein reicht nicht. Der Job gilt dann als fehlgeschlagen, aber
# Schritte mit always() laufen trotzdem. Belegt am 30.11.2026 in Run
# 46415354569 (calcup): «Tamper-Check» lief nach abgewiesenem Hook.
# Darum beendet der Hook bei jeder Abweisung alle Prozesse des Users deploy.
# Der Runner stirbt, bevor ein Schritt startet. systemd startet
# runner-loop.sh danach mit einem frischen Runner neu.
#
# Fehlt eine Variable, gilt der Lauf als abgewiesen.
# Mit «source» geladen, führt das Skript nichts aus.
# Den Test dazu enthält lib/runner-deploy-hook.test.mjs.

set -uo pipefail

ORG="standout-ch"
REF="refs/heads/main"
WORKFLOW=".github/workflows/deploy.yml"

# runner_beenden: Beendet Runner.Listener, Runner.Worker und den Hook selbst.
runner_beenden() {
  pkill -KILL -u deploy
}

abweisen() {
  echo "Deploy-Runner: Lauf abgewiesen. $1" >&2
  echo "Zugelassen ist nur workflow_dispatch auf ${REF} aus ${WORKFLOW} der Org ${ORG}." >&2
  # Ins Journal von deploy-runner.service, falls der Job-Log den Text verliert.
  logger -t deploy-runner "Lauf abgewiesen: $1 (${GITHUB_REPOSITORY:-?} ${GITHUB_WORKFLOW_REF:-?})" 2>/dev/null || true
  runner_beenden
  exit 1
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

  echo "Deploy-Runner: Lauf zugelassen (${workflow_ref})."
  exit 0
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
