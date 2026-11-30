#!/usr/bin/env bash
#
# Job-Start-Hook des Deploy-Runners. Der Runner ruft ihn vor jedem Job auf
# (ACTIONS_RUNNER_HOOK_JOB_STARTED in der .env des Runners).
# Exit 1 bricht den Job ab, bevor ein Schritt des Jobs läuft.
#
# Zugelassen ist genau ein Fall: workflow_dispatch auf refs/heads/main aus
# .github/workflows/deploy.yml eines Repos der Org standout-ch.
# Die Org ist im Free-Plan und hat keinen Branch-Schutz. Dieser Hook ist
# darum der einzige Schutz davor, dass Code von einem Branch oder aus einem
# anderen Workflow die Schlüssel der Deploy-Ziele liest.
#
# Fehlt eine Variable, gilt der Lauf als abgewiesen.
# Den Test dazu enthält lib/runner-deploy-hook.test.mjs.

set -uo pipefail

ORG="standout-ch"
REF="refs/heads/main"
WORKFLOW=".github/workflows/deploy.yml"

abweisen() {
  echo "Deploy-Runner: Lauf abgewiesen. $1" >&2
  echo "Zugelassen ist nur workflow_dispatch auf ${REF} aus ${WORKFLOW} der Org ${ORG}." >&2
  exit 1
}

event=${GITHUB_EVENT_NAME:-}
ref=${GITHUB_REF:-}
repo=${GITHUB_REPOSITORY:-}
owner=${GITHUB_REPOSITORY_OWNER:-}
workflow_ref=${GITHUB_WORKFLOW_REF:-}

[[ $event == "workflow_dispatch" ]] || abweisen "Ereignis: '${event}'."
[[ $ref == "$REF" ]] || abweisen "Ref: '${ref}'."
[[ $owner == "$ORG" ]] || abweisen "Owner: '${owner}'."
[[ $repo == "${ORG}/"* ]] || abweisen "Repository: '${repo}'."
[[ $workflow_ref == "${repo}/${WORKFLOW}@${REF}" ]] || abweisen "Workflow: '${workflow_ref}'."

echo "Deploy-Runner: Lauf zugelassen (${workflow_ref})."
exit 0
