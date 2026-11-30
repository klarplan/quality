#!/usr/bin/env bash
#
# Startet genau einen ephemeren Runner für die Org standout-ch und wartet,
# bis er seinen Job beendet hat. systemd (deploy-runner.service) startet das
# Skript danach neu. So bekommt jeder Job einen frischen Runner.
#
# Ablauf je Start:
#   1. JWT der GitHub App aus /etc/deploy-runner/app.pem (nur root lesbar).
#   2. Installation-Token der App.
#   3. JIT-Konfiguration für einen Runner nur mit Label deploy. Ohne
#      self-hosted und linux nimmt er keine CI-Jobs an (Run 46415354569).
#   4. Frisches Runner-Verzeichnis aus dem geprüften Tarball, .env mit Hook.
#   5. run.sh als User deploy. Die App-Daten sieht deploy nie.
#
# /etc/deploy-runner/app.env enthält:
#   APP_ID=<App-ID>
#   INSTALLATION_ID=<Installation-ID der App in standout-ch>
#
# Mit «source» geladen, führt das Skript nichts aus. Die Tests dazu
# enthält lib/runner-deploy-provision.test.mjs.

set -euo pipefail

ORG="standout-ch"
API="https://api.github.com"
BASE=/opt/deploy-runner
RUN_DIR="$BASE/run"
CONF_DIR=/etc/deploy-runner

b64url() {
  openssl base64 -A | tr '+/' '-_' | tr -d '='
}

# jwt <app-id> <pem>: JWT für die App, 9 Minuten gültig (GitHub erlaubt 10).
jwt() {
  local app_id=$1 pem=$2 now header payload sig
  now=$(date +%s)
  header=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
  payload=$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' $((now - 60)) $((now + 480)) "$app_id" | b64url)
  sig=$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -sign "$pem" -binary | b64url)
  printf '%s.%s.%s\n' "$header" "$payload" "$sig"
}

# jit_body <name>: Anfrage für generate-jitconfig.
jit_body() {
  jq -n --arg name "$1" '{
    name: $name,
    runner_group_id: 1,
    labels: ["deploy"],
    work_folder: "_work"
  }'
}

# runner_env <hook>: Inhalt der .env im Runner-Verzeichnis.
runner_env() {
  printf 'ACTIONS_RUNNER_HOOK_JOB_STARTED=%s\n' "$1"
  printf 'LANG=C.UTF-8\n'
}

# api <methode> <pfad> <token> [body]
api() {
  local method=$1 path=$2 token=$3 body=${4:-}
  curl -fsS -X "$method" \
    -H "Accept: application/vnd.github+json" \
    -H "Authorization: Bearer ${token}" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    ${body:+-d "$body"} \
    "${API}${path}"
}

main() {
  # shellcheck source=/dev/null
  source "$CONF_DIR/app.env"
  : "${APP_ID:?APP_ID fehlt in app.env}" "${INSTALLATION_ID:?INSTALLATION_ID fehlt in app.env}"

  local app_jwt token name jit
  app_jwt=$(jwt "$APP_ID" "$CONF_DIR/app.pem")
  token=$(api POST "/app/installations/${INSTALLATION_ID}/access_tokens" "$app_jwt" | jq -r .token)
  name="deploy-runner-$(date +%Y%m%d-%H%M%S)"
  jit=$(api POST "/orgs/${ORG}/actions/runners/generate-jitconfig" "$token" "$(jit_body "$name")" |
    jq -r .encoded_jit_config)
  unset token app_jwt

  # Frisches Verzeichnis je Job: Was ein Job im Runner-Verzeichnis ändert,
  # auch die .env, ist beim nächsten Job weg.
  rm -rf "$RUN_DIR"
  install -d -o deploy -g deploy -m 0700 "$RUN_DIR"
  tar -xzf "$BASE/runner.tar.gz" -C "$RUN_DIR"
  runner_env "$BASE/job-started.sh" >"$RUN_DIR/.env"
  chown -R deploy:deploy "$RUN_DIR"

  echo "Runner ${name} wartet auf einen Job."
  cd "$RUN_DIR"
  exec runuser -u deploy -- env -i HOME=/home/deploy USER=deploy \
    PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 \
    ./run.sh --jitconfig "$jit"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
