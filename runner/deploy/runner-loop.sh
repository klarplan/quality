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
#   5. Reste des letzten Jobs beenden, Laufzeit-Ordner leer anlegen.
#   6. run.sh als RUNNER_USER. Die App-Daten sieht dieser User nie.
#   7. Schlüssel je Job: Der Hook (job-started.sh) schreibt das Repo nach
#      $LAUF_DIR/<user>/anfrage/repo. Der Loop prüft es gegen
#      repo-ziele.conf und legt genau den Schlüssel des Ziels nach
#      $LAUF_DIR/<user>/ssh. ~/.ssh des Users zeigt dorthin (provision.sh).
#      Nur die erste Anfrage zählt. Nach dem Job leert der Loop den Ordner.
#      ExecStopPost ruft «runner-loop.sh aufraeumen», falls der Loop abbricht.
#
# root schreibt nie in das Home des Users. Der Laufzeit-Ordner gehört root,
# nur anfrage/ gehört dem User. So kann ein Job root keinen Symlink
# unterschieben.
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

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/schluessel-lib.sh"

ORG="standout-ch"
API="https://api.github.com"
BASE=/opt/deploy-runner
CONF_DIR=/etc/deploy-runner
RUNNER_USER=${RUNNER_USER:-deploy}
RUNNER_LABEL=${RUNNER_LABEL:-deploy}
RUN_DIR=${RUN_DIR:-$BASE/run}
LAUF_DIR=${LAUF_DIR:-/run/deploy-runner}
ZIELE_DIR=${ZIELE_DIR:-/etc/deploy-runner/ziele}
ZIELE_CONF=${ZIELE_CONF:-$BASE/ziele.conf}
REPO_ZIELE=${REPO_ZIELE:-$BASE/repo-ziele.conf}
POLL=${POLL:-1}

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

# ---------- Schlüssel je Job ----------

# besitz <user> <pfad>: Gibt den Pfad dem User.
besitz() {
  chown "$1:$1" "$2"
}

# reste_beenden <user>: Beendet alle Prozesse des Users und wartet bis 5 s,
# bis keiner mehr läuft. Ein Rest eines alten Jobs liest sonst den
# Schlüssel des nächsten Jobs.
reste_beenden() {
  local user=$1
  pkill -KILL -u "$user" || true
  for _ in $(seq 1 50); do
    pgrep -u "$user" >/dev/null || return 0
    sleep 0.1
  done
  logger -t deploy-runner "Prozesse von ${user} laufen nach pkill weiter." || true
}

# laufzeit_vorbereiten <user>: Legt $LAUF_DIR/<user> neu an.
# ssh/ gehört root (0755), anfrage/ dem User (0700).
laufzeit_vorbereiten() {
  local user=$1 basis="${LAUF_DIR}/$1"
  install -d -m 0755 "$LAUF_DIR"
  rm -rf "$basis"
  install -d -m 0755 "$basis" "$basis/ssh"
  install -d -m 0700 "$basis/anfrage"
  besitz "$user" "$basis/anfrage"
}

# anfrage_lesen <datei>: Gibt das Repo aus der Anfrage aus.
# Exit 1, wenn die Datei fehlt, ein Symlink oder keine reguläre Datei ist,
# mehr als 200 Byte oder mehr als eine Zeile hat oder kein gültiges Repo
# nennt. Den Inhalt einer ungültigen Anfrage gibt die Funktion nie aus.
anfrage_lesen() {
  local datei=$1 inhalt groesse
  [[ -f $datei && ! -L $datei ]] || return 1
  groesse=$(wc -c <"$datei" | tr -d ' ')
  ((groesse <= 200)) || return 1
  inhalt=$(head -c 200 "$datei")
  [[ $inhalt != *$'\n'* ]] || return 1
  repo_gueltig "$inhalt" || return 1
  printf '%s\n' "$inhalt"
}

# schluessel_freigeben <user> <repo>: Legt den Schlüssel des Ziels von
# <repo> nach $LAUF_DIR/<user>/ssh, dazu config mit genau einem Host und
# known_hosts mit genau einer Zeile. Exit 1 ohne Freigabe, wenn das Repo
# kein Ziel hat oder der Schlüssel fehlt.
schluessel_freigeben() {
  local user=$1 repo=$2 ssh="${LAUF_DIR}/$1/ssh" ziel zeile login key
  if ! ziel=$(repo_ziel "$REPO_ZIELE" "$repo"); then
    logger -t deploy-runner "Kein Ziel für ${repo} (${user}). Kein Schlüssel freigegeben." || true
    return 1
  fi
  if ! zeile=$(ziel_zeile "$ZIELE_CONF" "$ziel") || [[ ! -f "${ZIELE_DIR}/ziel-${ziel}" ]]; then
    logger -t deploy-runner "Ziel ${ziel} oder sein Schlüssel fehlt (${repo}, ${user})." || true
    return 1
  fi
  IFS='|' read -r _ login key _ <<<"$zeile"
  install -m 0600 "${ZIELE_DIR}/ziel-${ziel}" "$ssh/ziel-${ziel}"
  besitz "$user" "$ssh/ziel-${ziel}"
  printf '%s ssh-ed25519 %s\n' "${login#*@}" "$key" >"$ssh/known_hosts"
  # ssh setzt ~ selbst ein. Die config gilt so für jeden Runner-User.
  # shellcheck disable=SC2088
  host_block "$ziel" "$login" "~/.ssh/ziel-${ziel}" "~/.ssh/known_hosts" >"$ssh/config"
  chmod 0644 "$ssh/known_hosts" "$ssh/config"
  logger -t deploy-runner "Schlüssel ${ziel} für ${repo} freigegeben (${user})." || true
}

# schluessel_entziehen <user>: Leert ssh/ und anfrage/ des Users.
schluessel_entziehen() {
  local basis="${LAUF_DIR}/$1" d
  for d in "$basis/ssh" "$basis/anfrage"; do
    [[ -d $d ]] && find "$d" -mindepth 1 -delete
  done
  return 0
}

# anfrage_warten <user> <pid>: Wartet, solange der Runner <pid> lebt, auf
# die erste Anfrage des Hooks. Wertet genau diese aus und kehrt zurück.
# Eine ungültige Anfrage gibt nichts frei. Der Hook weist den Job dann ab.
anfrage_warten() {
  local user=$1 pid=$2 datei="${LAUF_DIR}/$1/anfrage/repo" repo
  while kill -0 "$pid" 2>/dev/null; do
    if [[ -e $datei || -L $datei ]]; then
      if repo=$(anfrage_lesen "$datei"); then
        schluessel_freigeben "$user" "$repo" || true
      else
        logger -t deploy-runner "Ungültige Anfrage von ${user}. Kein Schlüssel freigegeben." || true
      fi
      find "${LAUF_DIR}/${user}/anfrage" -mindepth 1 -delete
      return 0
    fi
    sleep "$POLL"
  done
  return 0
}

main() {
  if [[ ${1:-} == "aufraeumen" ]]; then
    rolle_pruefen
    reste_beenden "$RUNNER_USER"
    schluessel_entziehen "$RUNNER_USER"
    return 0
  fi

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

  reste_beenden "$RUNNER_USER"
  laufzeit_vorbereiten "$RUNNER_USER"

  echo "Runner ${name} wartet auf einen Job."
  cd "$RUN_DIR"
  local pid rc=0
  runuser -u "$RUNNER_USER" -- env -i HOME="/home/${RUNNER_USER}" USER="$RUNNER_USER" \
    PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 \
    ./run.sh --jitconfig "$jit" &
  pid=$!
  unset jit
  anfrage_warten "$RUNNER_USER" "$pid"
  wait "$pid" || rc=$?

  reste_beenden "$RUNNER_USER"
  schluessel_entziehen "$RUNNER_USER"
  return "$rc"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
