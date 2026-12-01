#!/usr/bin/env bash
#
# Startet genau einen ephemeren Runner für die Org standout-ch und wartet,
# bis er seinen Job beendet hat. systemd (deploy-runner.service) startet das
# Skript danach neu. So bekommt jeder Job einen frischen Runner.
#
# Ablauf je Start:
#   1. JWT der GitHub App aus /etc/deploy-runner/app.pem (nur root lesbar).
#   2. Installation-Token der App.
#   3. JIT-Konfiguration für einen Runner nur mit seinem Label. Ohne
#      self-hosted und linux nimmt er keine CI-Jobs an (Run 46415354569).
#   4. Frisches Runner-Verzeichnis aus dem geprüften Tarball, .env mit Hook.
#   5. run.sh als RUNNER_USER. Die App-Daten sieht dieser User nie.
#
# Zwei Rollen, gesetzt per Environment= in der Unit:
#   - deploy-runner.service: User deploy, Label deploy, Verzeichnis run
#     (Vorgabe ohne Umgebung).
#   - deploy-runner-rollback.service: User deploy-rb, Label deploy-rollback,
#     Verzeichnis run-rollback. Er nimmt nur Rollbacks. So wartet ein
#     Rollback nicht hinter Deploys anderer Repos (Run 46529166655).
#     Der eigene User schützt ihn: Eine Abweisung im Hook beendet nur die
#     Prozesse des eigenen Users.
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
CONF_DIR=/etc/deploy-runner
RUNNER_USER=${RUNNER_USER:-deploy}
RUNNER_LABEL=${RUNNER_LABEL:-deploy}
RUN_DIR=${RUN_DIR:-$BASE/run}

# rolle_pruefen: Nur die zwei bekannten Paare aus User und Label.
# Ein Tippfehler in der Unit startet sonst einen Runner mit falschen Rechten.
rolle_pruefen() {
  case "${RUNNER_USER}|${RUNNER_LABEL}" in
    "deploy|deploy" | "deploy-rb|deploy-rollback") return 0 ;;
  esac
  echo "Unbekannte Rolle: User '${RUNNER_USER}', Label '${RUNNER_LABEL}'." >&2
  return 1
}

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

# jit_body <name> <label>: Anfrage für generate-jitconfig.
jit_body() {
  jq -n --arg name "$1" --arg label "$2" '{
    name: $name,
    runner_group_id: 1,
    labels: [$label],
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
  rolle_pruefen
  # shellcheck source=/dev/null
  source "$CONF_DIR/app.env"
  : "${APP_ID:?APP_ID fehlt in app.env}" "${INSTALLATION_ID:?INSTALLATION_ID fehlt in app.env}"

  local app_jwt token name jit
  app_jwt=$(jwt "$APP_ID" "$CONF_DIR/app.pem")
  token=$(api POST "/app/installations/${INSTALLATION_ID}/access_tokens" "$app_jwt" | jq -r .token)
  name="${RUNNER_LABEL}-runner-$(date +%Y%m%d-%H%M%S)"
  jit=$(api POST "/orgs/${ORG}/actions/runners/generate-jitconfig" "$token" "$(jit_body "$name" "$RUNNER_LABEL")" |
    jq -r .encoded_jit_config)
  unset token app_jwt

  # Frisches Verzeichnis je Job: Was ein Job im Runner-Verzeichnis ändert,
  # auch die .env, ist beim nächsten Job weg.
  rm -rf "$RUN_DIR"
  install -d -o "$RUNNER_USER" -g "$RUNNER_USER" -m 0700 "$RUN_DIR"
  tar -xzf "$BASE/runner.tar.gz" -C "$RUN_DIR"
  runner_env "$BASE/job-started.sh" >"$RUN_DIR/.env"
  chown -R "${RUNNER_USER}:${RUNNER_USER}" "$RUN_DIR"
  # tar setzt den Modus von RUN_DIR aus dem Eintrag ./ des Tarballs auf 0755.
  # Ohne 0700 liest der andere Runner-User .credentials und .credentials_rsaparams.
  chmod 0700 "$RUN_DIR"

  echo "Runner ${name} wartet auf einen Job."
  cd "$RUN_DIR"
  exec runuser -u "$RUNNER_USER" -- env -i HOME="/home/${RUNNER_USER}" USER="$RUNNER_USER" \
    PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 \
    ./run.sh --jitconfig "$jit"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
