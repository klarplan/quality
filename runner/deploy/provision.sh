#!/usr/bin/env bash
#
# Richtet die Hetzner-VM deploy-runner als Deploy-Runner ein.
# Als root ausführen, aus dem Ordner runner/deploy:
#
#   bash provision.sh
#
# Das Skript ist idempotent. Ein zweiter Lauf überspringt, was schon da ist.
#
# Vorlage ist runner/provision.sh (CI-VM quality-runner), mit drei Unterschieden.
# Die Regeln stehen in doc/deploy-standard.md (agent-desk), Abschnitt 5.
#   - Die User deploy und deploy-rb haben kein sudo und nicht die Gruppe docker.
#     Auf dieser VM liegen die Schlüssel aller Deploy-Ziele.
#   - Kein Docker, kein PHP: Builds laufen nicht hier, nur Deploys.
#   - Der Runner ist ephemer und hängt an der Org standout-ch.
#     runner-loop.sh registriert ihn vor jedem Job neu.
#   - Ein zweiter Runner nimmt nur Rollbacks (Label deploy-rollback, User
#     deploy-rb). Ein Rollback wartet so nicht hinter Deploys anderer Repos.
#     Der eigene User schützt ihn: Eine Abweisung im Hook beendet nur die
#     Prozesse des eigenen Users.
#
# Was danach vorhanden ist:
#   - 2 GB Swap, vm.swappiness 10
#   - User deploy und deploy-rb ohne sudo
#   - /opt/deploy-runner: Runner-Software, job-started.sh, runner-loop.sh,
#     schluessel-lib.sh, ziel-schluessel.sh, login-test.sh
#   - /etc/deploy-runner (nur root): Platz für app.env und app.pem der GitHub App
#   - /etc/deploy-runner/ziele (nur root): Schlüssel der Ziele. Ein Job
#     bekommt davon genau einen, den seines Repos (runner-loop.sh).
#   - ~/.ssh von deploy und deploy-rb zeigt auf /run/deploy-runner/<user>/ssh.
#     Dort liegt nur während eines Jobs der eine Schlüssel.
#   - systemd-Dienste deploy-runner und deploy-runner-rollback
#     (starten erst, wenn app.env und app.pem da sind)
#   - cron und at nur für root. Ein Job hinterlässt so keinen Prozess, der
#     den Schlüssel eines späteren Jobs liest.
#   - SSH nur mit Key, Journal 500 MB, unattended-upgrades mit Neustart
#
# Mit «source» geladen, definiert das Skript nur seine Funktionen.
#
# Die Tests dazu enthält lib/runner-deploy-provision.test.mjs.

set -euo pipefail

# Vor einer neuen Version: gh api repos/actions/runner/releases/latest -q .tag_name
# Die SHA-256 steht im Text des Releases (BEGIN SHA linux-x64).
RUNNER_VERSION="2.338.2"
RUNNER_SHA256="baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40"

BASE=/opt/deploy-runner
ZIELE_DIR=/etc/deploy-runner/ziele
LAUF_DIR=/run/deploy-runner
HIER=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# schluessel_uebernehmen <quelle> <ziele_dir>: Übernimmt vorhandene
# Schlüssel ziel-* aus dem alten ~/.ssh von deploy. Die Ziele kennen genau
# diese Public Keys. Ein vorhandener Schlüssel in <ziele_dir> bleibt.
schluessel_uebernehmen() {
  local quelle=$1 ziele=$2 f name modus
  [[ -d $quelle && ! -L $quelle ]] || return 0
  shopt -s nullglob
  for f in "$quelle"/ziel-*; do
    name=$(basename "$f")
    [[ -e "$ziele/$name" ]] && continue
    modus=0600
    [[ $name == *.pub ]] && modus=0644
    install -m "$modus" "$f" "$ziele/$name"
  done
  shopt -u nullglob
}

# root_besitz <pfad>: Gibt den Pfad root, ohne einem Link zu folgen.
root_besitz() {
  chown -h root:root "$1"
}

# root_baum <pfad>: Gibt den Pfad samt Inhalt root und setzt ihn auf 0700.
root_baum() {
  chown -R -h root:root "$1"
  chmod 0700 "$1"
}

# home_neu <home> <lauf_ssh> <sicherung>: Das Home des Runner-Users gehört
# root und enthält nur den Link .ssh auf den Laufzeit-Ordner. Ein Job kann
# dort nichts ablegen. Das Home des Jobs liegt in RUN_DIR (runner-loop.sh).
# Steht im Home mehr als dieser Link, verschiebt die Funktion es nach
# <sicherung>. Die Sicherung kann private Schlüssel enthalten.
home_neu() {
  local home=$1 ziel=$2 sicherung=$3
  if [[ -d $home && ! -L $home ]]; then
    if [[ $(ls -A "$home") == ".ssh" && -L "$home/.ssh" && $(readlink "$home/.ssh") == "$ziel" ]]; then
      root_besitz "$home"
      chmod 0755 "$home"
      return 0
    fi
    mv "$home" "$sicherung"
    # mv behält den Besitzer. Ohne root_baum gehörte die Sicherung dem User,
    # und spuren_loeschen (runner-loop.sh) löschte sie beim ersten Job.
    root_baum "$sicherung"
  fi
  install -d -m 0755 "$home"
  root_besitz "$home"
  ln -sfn "$ziel" "$home/.ssh"
  root_besitz "$home/.ssh"
  if [[ $(readlink "$home/.ssh") != "$ziel" ]]; then
    echo "${home}/.ssh zeigt nicht auf ${ziel}." >&2
    return 1
  fi
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then
  return 0
fi

if [[ $EUID -ne 0 ]]; then
  echo "Als root ausführen." >&2
  exit 1
fi
for f in job-started.sh runner-loop.sh schluessel-lib.sh deploy-runner.service \
  deploy-runner-rollback.service ziel-schluessel.sh login-test.sh; do
  [[ -f "$HIER/$f" ]] || { echo "$f fehlt neben provision.sh." >&2; exit 1; }
done
# Ohne Zuordnung Repo → Ziel gibt der Loop keinen Schlüssel frei, und jeder
# Deploy scheitert. Darum Abbruch, bevor ein Dienst stoppt.
if [[ ! -f $BASE/repo-ziele.conf ]]; then
  echo "$BASE/repo-ziele.conf fehlt. Zuerst aus agent-desk kopieren (doc/deploy-runner/repo-ziele.conf)." >&2
  exit 1
fi

echo "==> Swap (2 GB, swappiness 10)"
# Ohne Swap beendete der OOM-Killer webpack im Deploy-Job (30.11.2026).
# Gleicher Block wie in runner/provision.sh. Der Test prüft die Gleichheit.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi
# Swap ist Reserve. Der Kernel lagert erst aus, wenn RAM knapp wird.
echo 'vm.swappiness=10' >/etc/sysctl.d/60-swappiness.conf
sysctl -p /etc/sysctl.d/60-swappiness.conf >/dev/null

echo "==> Basispakete"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl jq rsync unzip ca-certificates openssh-client openssl

echo "==> User deploy und deploy-rb (ohne sudo)"
if ! id deploy >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash deploy
fi
if ! id deploy-rb >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash deploy-rb
fi

echo "==> Runner-Software v${RUNNER_VERSION}"
install -d -o root -g root -m 0755 "$BASE"
TARBALL="actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
if [[ ! -f "$BASE/$TARBALL" ]]; then
  curl -fsSL -o "$BASE/$TARBALL.part" \
    "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/${TARBALL}"
  echo "${RUNNER_SHA256}  $BASE/$TARBALL.part" | sha256sum -c - >/dev/null
  mv "$BASE/$TARBALL.part" "$BASE/$TARBALL"
fi
echo "${RUNNER_SHA256}  $BASE/$TARBALL" | sha256sum -c - >/dev/null
ln -sfn "$TARBALL" "$BASE/runner.tar.gz"
# Der Runner installiert seine .NET-Abhängigkeiten selbst nach.
if [[ ! -f "$BASE/.deps-ok" ]]; then
  tmp=$(mktemp -d)
  tar -xzf "$BASE/$TARBALL" -C "$tmp"
  "$tmp/bin/installdependencies.sh" >/dev/null
  rm -rf "$tmp"
  touch "$BASE/.deps-ok"
fi

echo "==> Hook, Loop und Dienst"
# Beide Dienste stoppen. Sonst läuft ein alter Loop mit neuem Hook, oder
# ein laufender Deploy verliert mitten im Lauf ~/.ssh. Ein laufender Job
# bricht dabei ab: provision.sh nur starten, wenn kein Job läuft.
systemctl stop deploy-runner deploy-runner-rollback 2>/dev/null || true
# root-eigen: Ein zugelassener Job läuft als deploy und darf den Hook
# nicht ändern. Sonst schaltet er den Schutz für alle späteren Läufe ab.
install -o root -g root -m 0755 "$HIER/job-started.sh" "$BASE/job-started.sh"
install -o root -g root -m 0755 "$HIER/runner-loop.sh" "$BASE/runner-loop.sh"
install -o root -g root -m 0755 "$HIER/ziel-schluessel.sh" "$BASE/ziel-schluessel.sh"
install -o root -g root -m 0755 "$HIER/login-test.sh" "$BASE/login-test.sh"
install -o root -g root -m 0755 "$HIER/schluessel-lib.sh" "$BASE/schluessel-lib.sh"
# Vorgänger von «Schlüssel je Job». Kopierte alle Schlüssel zu deploy-rb.
rm -f "$BASE/rollback-schluessel.sh"
install -o root -g root -m 0644 "$HIER/deploy-runner.service" /etc/systemd/system/deploy-runner.service
install -o root -g root -m 0644 "$HIER/deploy-runner-rollback.service" /etc/systemd/system/deploy-runner-rollback.service
install -d -o root -g root -m 0700 /etc/deploy-runner
systemctl daemon-reload
systemctl enable deploy-runner >/dev/null
systemctl enable deploy-runner-rollback >/dev/null

echo "==> Schlüssel je Job"
install -d -o root -g root -m 0700 /etc/deploy-runner/ziele
schluessel_uebernehmen /home/deploy/.ssh "$ZIELE_DIR"
for u in deploy deploy-rb; do
  home_neu "/home/$u" "$LAUF_DIR/$u/ssh" "/root/home-vor-schluessel-je-job-$u-$(date +%Y%m%d-%H%M%S)"
done
# npm-Cache je Repo. repos/ nur für root: Ein Job kommt nie an den Cache
# eines anderen Repos. runner-loop.sh verschiebt ihn je Job in den Slot.
install -d -o root -g root -m 0755 /var/cache/deploy-runner /var/cache/deploy-runner/aktiv
install -d -o root -g root -m 0700 /var/cache/deploy-runner/repos

echo "==> cron und at nur für root"
printf 'root\n' >/etc/cron.allow
printf 'root\n' >/etc/at.allow
chmod 0644 /etc/cron.allow /etc/at.allow

echo "==> Kein Linger und keine logind-Aktion für deploy und deploy-rb"
# polkit erlaubt Linger sonst jedem User (set-self-linger: allow_any yes).
# Mit Linger startet logind ein systemd --user ausserhalb der Sandbox des
# Dienstes. Die Units sperren zusätzlich den System-Bus.
install -d -m 0755 /etc/polkit-1/rules.d
cat >/etc/polkit-1/rules.d/10-deploy-runner.rules <<'EOF'
// Geschrieben von provision.sh (Deploy-Runner). Keine logind-Aktion für die Runner-User.
polkit.addRule(function (action, subject) {
  if (action.id.indexOf("org.freedesktop.login1.") === 0 &&
      (subject.user === "deploy" || subject.user === "deploy-rb")) {
    return polkit.Result.NO;
  }
});
EOF
loginctl disable-linger deploy deploy-rb 2>/dev/null || true

echo "==> Journal auf 500 MB begrenzt"
install -d /etc/systemd/journald.conf.d
cat >/etc/systemd/journald.conf.d/50-groesse.conf <<'EOF'
[Journal]
SystemMaxUse=500M
EOF
systemctl restart systemd-journald

echo "==> SSH nur mit Key"
# Gleicher Block wie in runner/provision.sh. Der Test prüft die Gleichheit.
install -d /etc/ssh/sshd_config.d
cat >/etc/ssh/sshd_config.d/00-hardening.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
EOF
if ! sshd -t; then
  rm -f /etc/ssh/sshd_config.d/00-hardening.conf
  echo "sshd -t meldet einen Fehler. 00-hardening.conf ist wieder entfernt." >&2
  exit 1
fi

# Die Runner-User melden sich nie per SSH an. Ein Job könnte sonst einen
# eigenen Schlüssel hinterlegen und vor dem nächsten Job eine Anfrage
# schreiben. Der Notweg vom mini läuft über root und bleibt.
cat >/etc/ssh/sshd_config.d/10-deploy-runner.conf <<'EOF'
DenyUsers deploy deploy-rb
EOF
if ! sshd -t; then
  rm -f /etc/ssh/sshd_config.d/10-deploy-runner.conf
  echo "sshd -t meldet einen Fehler. 10-deploy-runner.conf ist wieder entfernt." >&2
  exit 1
fi
systemctl try-reload-or-restart ssh

echo "==> unattended-upgrades: -updates und nächtlicher Neustart"
# Wie runner/provision.sh. Der Neustart um 03:00 bricht einen laufenden
# Deploy ab. Der Deploy-Ablauf muss das vertragen (Verzeichnis-Tausch).
cat >/etc/apt/apt.conf.d/52unattended-upgrades-local <<'EOF'
Unattended-Upgrade::Allowed-Origins {
	"${distro_id}:${distro_codename}-updates";
};
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "03:00";
EOF

echo "==> Prüfung: deploy und deploy-rb haben keine Rechte"
for u in deploy deploy-rb; do
  gruppen=$(id -nG "$u")
  for g in sudo admin wheel docker; do
    if [[ " $gruppen " == *" $g "* ]]; then
      echo "$u ist in der Gruppe $g. Abbruch." >&2
      exit 1
    fi
  done
  if ! sudo -l -U "$u" 2>&1 | grep -q "not allowed"; then
    echo "sudo -l -U $u meldet Rechte:" >&2
    sudo -l -U "$u" >&2
    exit 1
  fi
done

echo "==> Dienste starten"
# Zuletzt: erst wenn Home, Cache, cron, polkit und SSH-Sperre stehen.
if [[ -f /etc/deploy-runner/app.env && -f /etc/deploy-runner/app.pem ]]; then
  systemctl restart deploy-runner
  systemctl restart deploy-runner-rollback
else
  echo "    app.env oder app.pem fehlt in /etc/deploy-runner. Die Dienste starten noch nicht."
fi

echo "Fertig. Nächste Schritte: app.env und app.pem nach /etc/deploy-runner."
echo "Dann ziele.conf und repo-ziele.conf nach $BASE und ziel-schluessel.sh als root."
echo "Zum Schluss login-test.sh als root."
