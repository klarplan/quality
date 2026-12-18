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
#   5. Vor dem API-Aufruf: Reste des letzten Jobs beenden, Cache-Slot
#      räumen, Spuren des Users löschen, Schlüssel entziehen.
#   6. run.sh als RUNNER_USER mit HOME und TMPDIR im frischen RUN_DIR.
#      Die App-Daten sieht dieser User nie. Kein Job hinterlässt so einem
#      späteren Job etwas: kein Home, kein /tmp, keine Prozesse.
#   7. Schlüssel je Job: Der Hook (job-started.sh) schreibt die Knopf-Eingabe
#      «ziel» nach $LAUF_DIR/<user>/anfrage/ziel (falls gesetzt) und danach
#      das Repo nach $LAUF_DIR/<user>/anfrage/repo. Der Loop prüft beides
#      gegen repo-ziele.conf und legt genau den Schlüssel des einen Ziels nach
#      $LAUF_DIR/<user>/ssh. ~/.ssh des Users zeigt dorthin (provision.sh).
#      Nur die erste Anfrage zählt. Nach dem Job leert der Loop den Ordner.
#      ExecStopPost ruft «runner-loop.sh aufraeumen», falls der Loop abbricht.
#   8. npm-Cache je Repo: Bei der Freigabe verschiebt root den Cache des
#      Repos aus $CACHE_DIR/repos/<user>/<repo> (0700, nur root) nach
#      $CACHE_DIR/aktiv/<user>/npm. ~/.npm des Jobs zeigt dorthin. Nach dem
#      Job verschiebt root ihn zurück. Ein Job sieht nie den Cache eines
#      anderen Repos.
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
CACHE_DIR=${CACHE_DIR:-/var/cache/deploy-runner}
SPUREN_WURZELN=${SPUREN_WURZELN:-/ /tmp /dev/shm /run /run/lock}
RESTE_VERSUCHE=${RESTE_VERSUCHE:-50}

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

# gruppe <user> <pfad>: Gibt den Pfad der Gruppe des Users. Besitzer bleibt root.
gruppe() {
  chgrp "$1" "$2"
}

# reste_beenden <user>: Beendet alle Prozesse des Users, nach effektiver und
# realer uid. Wiederholt das bis RESTE_VERSUCHE × 0,1 s. Exit 1, wenn danach
# noch ein Prozess lebt. Der Loop startet dann keinen Runner.
reste_beenden() {
  local user=$1
  for _ in $(seq 1 "$RESTE_VERSUCHE"); do
    pkill -KILL -u "$user" || true
    pkill -KILL -U "$user" || true
    if ! pgrep -u "$user" >/dev/null && ! pgrep -U "$user" >/dev/null; then
      return 0
    fi
    sleep 0.1
  done
  logger -t deploy-runner "Prozesse von ${user} laufen nach pkill weiter. Kein Runner-Start." || true
  return 1
}

# spuren_loeschen <user>: Löscht alle Dateien des Users unter SPUREN_WURZELN,
# ausser RUN_DIR und CACHE_DIR. Ohne -prune: -delete schaltet -depth ein.
# Ein Fehler (Ordner mit fremden Dateien, fehlende Wurzel) bricht nicht ab.
spuren_loeschen() {
  local user=$1 w
  for w in $SPUREN_WURZELN; do
    [[ -d $w ]] || continue
    find "$w" -xdev -mindepth 1 -user "$user" \
      ! -path "$RUN_DIR" ! -path "$RUN_DIR/*" \
      ! -path "$CACHE_DIR" ! -path "$CACHE_DIR/*" \
      -delete 2>/dev/null ||
      logger -t deploy-runner "Spuren von ${user} unter ${w} nicht ganz gelöscht." || true
  done
  return 0
}

# laufzeit_vorbereiten <user>: Legt $LAUF_DIR/<user> neu an.
# ssh/ gehört root mit Gruppe des Users (0750), anfrage/ dem User (0700).
laufzeit_vorbereiten() {
  local user=$1 basis="${LAUF_DIR}/$1"
  install -d -m 0755 "$LAUF_DIR"
  rm -rf "$basis"
  install -d -m 0755 "$basis"
  install -d -m 0750 "$basis/ssh"
  gruppe "$user" "$basis/ssh"
  install -d -m 0700 "$basis/anfrage"
  besitz "$user" "$basis/anfrage"
}

# home_vorbereiten <user>: Legt HOME und TMPDIR des Jobs im frischen RUN_DIR
# an. ~/.npm zeigt auf den Cache-Slot des Users.
# ~/.npmrc schaltet die Install-Skripte von npm ab und gehört root. Der Job
# kann sie lesen. Löschen kann er sie, weil HOME ihm gehört: Die Sperre hält
# fremde Pakete auf, keinen Job, der sie absichtlich abschaltet.
# Ausnahme: Ein Repo, das ein Install-Skript braucht, setzt
# ignore-scripts=false in seiner eigenen .npmrc und begründet das dort.
# Die Projekt-.npmrc schlägt ~/.npmrc.
home_vorbereiten() {
  local user=$1
  install -d -m 0700 "$RUN_DIR/home" "$RUN_DIR/tmp"
  besitz "$user" "$RUN_DIR/home"
  besitz "$user" "$RUN_DIR/tmp"
  ln -s "${CACHE_DIR}/aktiv/${user}/npm" "$RUN_DIR/home/.npm"
  printf 'ignore-scripts=true\n' >"$RUN_DIR/home/.npmrc"
  chmod 0644 "$RUN_DIR/home/.npmrc"
}

# ---------- npm-Cache je Repo ----------

# cache_holen <user> <repo>: Verschiebt den Cache des Repos in den Slot
# $CACHE_DIR/aktiv/<user>/npm und merkt sich das Repo. Ohne Cache legt die
# Funktion einen leeren an. Exit 1, wenn der Slot belegt ist.
cache_holen() {
  local user=$1 repo=$2 ablage slot
  ablage="${CACHE_DIR}/repos/${user}/${repo#*/}"
  slot="${CACHE_DIR}/aktiv/${user}/npm"
  install -d -m 0700 "${CACHE_DIR}/repos" "${CACHE_DIR}/repos/${user}"
  install -d -m 0755 "${CACHE_DIR}/aktiv" "${CACHE_DIR}/aktiv/${user}"
  if [[ -e $slot || -L $slot ]]; then
    logger -t deploy-runner "Cache-Slot von ${user} ist belegt." || true
    return 1
  fi
  if [[ -d $ablage && ! -L $ablage ]]; then
    mv "$ablage" "$slot" || return 1
    # Ein früherer Job dieses Repos könnte den Modus geöffnet haben.
    chmod 0700 "$slot" || return 1
  else
    install -d -m 0700 "$slot" || return 1
    besitz "$user" "$slot" || return 1
  fi
  printf '%s\n' "$repo" >"${LAUF_DIR}/${user}/repo"
}

# cache_zurueck <user>: Verschiebt den Slot zurück zum gemerkten Repo.
# Ohne gültige Merkdatei löscht die Funktion den Slot.
cache_zurueck() {
  local user=$1 slot merk repo ablage
  slot="${CACHE_DIR}/aktiv/${user}/npm"
  merk="${LAUF_DIR}/${user}/repo"
  if [[ -e $slot || -L $slot ]]; then
    if repo=$(anfrage_lesen "$merk"); then
      ablage="${CACHE_DIR}/repos/${user}/${repo#*/}"
      install -d -m 0700 "${CACHE_DIR}/repos" "${CACHE_DIR}/repos/${user}"
      rm -rf "$ablage"
      mv "$slot" "$ablage"
    else
      rm -rf "$slot"
    fi
  fi
  rm -f "$merk"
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

# wert_lesen <datei>: Gibt den Wert aus anfrage/ziel aus. Fehlt die Datei,
# ist der Wert leer (Exit 0, keine Ausgabe). Exit 1 für einen Symlink, eine
# andere als eine reguläre Datei, mehr als 200 Byte, mehr als eine Zeile
# oder einen ungültigen Wert. Den Inhalt gibt die Funktion dann nie aus.
wert_lesen() {
  local datei=$1 inhalt groesse
  [[ -e $datei || -L $datei ]] || return 0
  [[ -f $datei && ! -L $datei ]] || return 1
  groesse=$(wc -c <"$datei" | tr -d ' ')
  ((groesse <= 200)) || return 1
  inhalt=$(head -c 200 "$datei")
  [[ $inhalt != *$'\n'* ]] || return 1
  wert_gueltig "$inhalt" || return 1
  printf '%s\n' "$inhalt"
}

# schluessel_freigeben <user> <repo> [wert]: Holt den Cache des Repos und
# legt den Schlüssel des Ziels von <repo> nach $LAUF_DIR/<user>/ssh. Hat das
# Repo mehrere Ziele, wählt <wert> das Ziel (repo_ziel). Dazu known_hosts
# mit genau einer Zeile und zuletzt config mit genau einem Host. Die config
# ist das Signal an den Hook. Exit 1 ohne Freigabe, wenn das Repo kein Ziel
# hat, der Schlüssel fehlt, der Slot belegt ist oder ein Schritt scheitert.
schluessel_freigeben() {
  local user=$1 repo=$2 wert=${3:-} ssh="${LAUF_DIR}/$1/ssh" ziel zeile login key
  if ! ziel=$(repo_ziel "$REPO_ZIELE" "$repo" "$wert"); then
    logger -t deploy-runner "Kein Ziel für ${repo}, Wert '${wert}' (${user}). Kein Schlüssel freigegeben." || true
    return 1
  fi
  if ! zeile=$(ziel_zeile "$ZIELE_CONF" "$ziel") || [[ ! -f "${ZIELE_DIR}/ziel-${ziel}" ]]; then
    logger -t deploy-runner "Ziel ${ziel} oder sein Schlüssel fehlt (${repo}, ${user})." || true
    return 1
  fi
  IFS='|' read -r _ login key _ <<<"$zeile"
  if ! cache_holen "$user" "$repo"; then
    logger -t deploy-runner "Cache für ${repo} nicht bereit (${user}). Kein Schlüssel freigegeben." || true
    return 1
  fi
  # ssh setzt ~ selbst ein, über den Passwd-Eintrag des Users.
  # shellcheck disable=SC2088
  local id_datei="~/.ssh/ziel-${ziel}" known="~/.ssh/known_hosts"
  if ! {
    install -m 0600 "${ZIELE_DIR}/ziel-${ziel}" "$ssh/ziel-${ziel}" &&
      besitz "$user" "$ssh/ziel-${ziel}" &&
      printf '%s ssh-ed25519 %s\n' "${login#*@}" "$key" >"$ssh/known_hosts" &&
      chmod 0640 "$ssh/known_hosts" &&
      gruppe "$user" "$ssh/known_hosts" &&
      host_block "$ziel" "$login" "$id_datei" "$known" >"$ssh/.config.neu" &&
      chmod 0640 "$ssh/.config.neu" &&
      gruppe "$user" "$ssh/.config.neu" &&
      mv "$ssh/.config.neu" "$ssh/config"
  }; then
    logger -t deploy-runner "Freigabe ${ziel} für ${repo} gescheitert (${user})." || true
    find "$ssh" -mindepth 1 -delete 2>/dev/null || true
    cache_zurueck "$user"
    return 1
  fi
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
# die erste Anfrage des Hooks (anfrage/repo). Liest dazu den Wert aus
# anfrage/ziel, wertet genau diese Anfrage aus und kehrt zurück.
# Eine ungültige Anfrage gibt nichts frei. Der Hook weist den Job dann ab.
anfrage_warten() {
  local user=$1 pid=$2 datei="${LAUF_DIR}/$1/anfrage/repo" repo wert
  while kill -0 "$pid" 2>/dev/null; do
    if [[ -e $datei || -L $datei ]]; then
      if repo=$(anfrage_lesen "$datei") && wert=$(wert_lesen "${LAUF_DIR}/${user}/anfrage/ziel"); then
        schluessel_freigeben "$user" "$repo" "$wert" || true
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
    logger -t deploy-runner "Aufräumen nach Dienst-Stopp (${RUNNER_USER})." || true
    reste_beenden "$RUNNER_USER" || true
    schluessel_entziehen "$RUNNER_USER"
    cache_zurueck "$RUNNER_USER" || true
    spuren_loeschen "$RUNNER_USER"
    return 0
  fi

  rolle_pruefen
  # Vor dem API-Aufruf: Scheitert hier etwas, registriert der Loop keinen
  # Runner bei GitHub. Überlebt ein Prozess, endet der Loop mit Exit 1.
  reste_beenden "$RUNNER_USER"
  cache_zurueck "$RUNNER_USER"
  spuren_loeschen "$RUNNER_USER"
  schluessel_entziehen "$RUNNER_USER"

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
  home_vorbereiten "$RUNNER_USER"
  laufzeit_vorbereiten "$RUNNER_USER"

  echo "Runner ${name} wartet auf einen Job."
  cd "$RUN_DIR"
  local pid rc=0
  runuser -u "$RUNNER_USER" -- env -i HOME="$RUN_DIR/home" TMPDIR="$RUN_DIR/tmp" \
    USER="$RUNNER_USER" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 \
    ./run.sh --jitconfig "$jit" &
  pid=$!
  unset jit
  anfrage_warten "$RUNNER_USER" "$pid"
  wait "$pid" || rc=$?

  reste_beenden "$RUNNER_USER" || true
  schluessel_entziehen "$RUNNER_USER"
  cache_zurueck "$RUNNER_USER" || true
  # Spart dem find danach den Abstieg in node_modules und _work.
  cd /
  rm -rf "$RUN_DIR"
  spuren_loeschen "$RUNNER_USER"
  return "$rc"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
