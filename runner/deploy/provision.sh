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
#   - Der User deploy hat kein sudo und nicht die Gruppe docker.
#     Auf dieser VM liegen die Schlüssel aller Deploy-Ziele.
#   - Kein Docker, kein PHP: Builds laufen nicht hier, nur Deploys.
#   - Der Runner ist ephemer und hängt an der Org standout-ch.
#     runner-loop.sh registriert ihn vor jedem Job neu.
#
# Was danach vorhanden ist:
#   - 2 GB Swap, vm.swappiness 10
#   - User deploy ohne sudo
#   - /opt/deploy-runner: Runner-Software, job-started.sh, runner-loop.sh,
#     ziel-schluessel.sh, login-test.sh
#   - /etc/deploy-runner (nur root): Platz für app.env und app.pem der GitHub App
#   - systemd-Dienst deploy-runner (startet erst, wenn app.env und app.pem da sind)
#   - SSH nur mit Key, Journal 500 MB, unattended-upgrades mit Neustart
#
# Die Tests dazu enthält lib/runner-deploy-provision.test.mjs.

set -euo pipefail

# Vor einer neuen Version: gh api repos/actions/runner/releases/latest -q .tag_name
# Die SHA-256 steht im Text des Releases (BEGIN SHA linux-x64).
RUNNER_VERSION="2.338.2"
RUNNER_SHA256="baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40"

BASE=/opt/deploy-runner
HIER=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

if [[ $EUID -ne 0 ]]; then
  echo "Als root ausführen." >&2
  exit 1
fi
for f in job-started.sh runner-loop.sh deploy-runner.service ziel-schluessel.sh login-test.sh; do
  [[ -f "$HIER/$f" ]] || { echo "$f fehlt neben provision.sh." >&2; exit 1; }
done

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

echo "==> User deploy (ohne sudo)"
if ! id deploy >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash deploy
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
# root-eigen: Ein zugelassener Job läuft als deploy und darf den Hook
# nicht ändern. Sonst schaltet er den Schutz für alle späteren Läufe ab.
install -o root -g root -m 0755 "$HIER/job-started.sh" "$BASE/job-started.sh"
install -o root -g root -m 0755 "$HIER/runner-loop.sh" "$BASE/runner-loop.sh"
install -o root -g root -m 0755 "$HIER/ziel-schluessel.sh" "$BASE/ziel-schluessel.sh"
install -o root -g root -m 0755 "$HIER/login-test.sh" "$BASE/login-test.sh"
install -o root -g root -m 0644 "$HIER/deploy-runner.service" /etc/systemd/system/deploy-runner.service
install -d -o root -g root -m 0700 /etc/deploy-runner
systemctl daemon-reload
systemctl enable deploy-runner >/dev/null
if [[ -f /etc/deploy-runner/app.env && -f /etc/deploy-runner/app.pem ]]; then
  systemctl restart deploy-runner
else
  echo "    app.env oder app.pem fehlt in /etc/deploy-runner. Der Dienst startet noch nicht."
fi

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
systemctl reload ssh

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

echo "==> Prüfung: deploy hat keine Rechte"
gruppen=$(id -nG deploy)
for g in sudo admin wheel docker; do
  if [[ " $gruppen " == *" $g "* ]]; then
    echo "deploy ist in der Gruppe $g. Abbruch." >&2
    exit 1
  fi
done
if ! sudo -l -U deploy 2>&1 | grep -q "not allowed"; then
  echo "sudo -l -U deploy meldet Rechte:" >&2
  sudo -l -U deploy >&2
  exit 1
fi

echo "Fertig. Nächste Schritte: app.env und app.pem nach /etc/deploy-runner, dann ziel-schluessel.sh als deploy."
