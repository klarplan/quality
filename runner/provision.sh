#!/usr/bin/env bash
#
# Richtet eine frische Ubuntu-24.04-VM als GitHub-Actions-Runner-Host ein.
# Einmal als ubuntu-User mit sudo ausführen. Das Skript ist idempotent:
# ein zweiter Lauf überspringt, was schon da ist.
#
# Was danach vorhanden ist:
#   - 2 GB Swap
#   - Docker (für services:-Container wie postgres/redis)
#   - PHP 8.3, 8.4 und 8.5 CLI mit den Extensions der Quality-Workflows
#   - composer, git, curl, jq, unzip
#   - Google Chrome (headless, für die Sichtprüfung)
#   - User "runner" (sudo ohne Passwort, Mitglied der docker-Gruppe)
#   - /home/runner/.npmrc mit ignore-scripts=true (root, 0644)
#   - SSH nur mit Key (kein Passwort-Login)
#
# Node fehlt absichtlich: actions/setup-node installiert es je Lauf in den
# Runner-Tool-Cache und respektiert .nvmrc.

set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Mit sudo ausführen: sudo $0" >&2
  exit 1
fi

echo "==> Swap (2 GB)"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi

echo "==> Basispakete"
export DEBIAN_FRONTEND=noninteractive
# Die PPA ondrej/php ist eingefroren, und apt-get update endet mit ihr mit
# 100. Darum fällt ihre Quelle vor dem ersten Update weg. Der Schritt PHP
# legt danach die Quelle packages.sury.org an.
rm -f /etc/apt/sources.list.d/ondrej-ubuntu-php-*.list \
  /etc/apt/sources.list.d/ondrej-ubuntu-php-*.sources
apt-get update -qq
# Das Paket shellcheck ist auf GitHub-Hosted-Runnern vorinstalliert, hier nicht. Der
# mautic-Workflow ruft es direkt auf und scheitert sonst am fehlenden Befehl.
apt-get install -y -qq git curl jq unzip ca-certificates software-properties-common shellcheck

echo "==> Ubuntu-Codename"
# Die Repo-Zeilen für Docker und PGDG brauchen den Codename (z. B. noble).
# sed statt source: shellcheck kann os-release nicht folgen (SC1091).
# Die os-release-Spezifikation erlaubt Anführungszeichen um den Wert, darum tr.
CODENAME=$(sed -n 's/^VERSION_CODENAME=//p' /etc/os-release | tr -d "\"'")
if [[ -z $CODENAME ]]; then
  echo "VERSION_CODENAME fehlt in /etc/os-release" >&2
  exit 1
fi

echo "==> Docker"
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
https://download.docker.com/linux/ubuntu ${CODENAME} stable" \
    >/etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin
fi

echo "==> PHP 8.3 + 8.4 + 8.5"
# Quelle ist packages.sury.org. Die PPA ondrej/php ist seit dem 20.11.2026
# eingefroren. Ihr Release trägt ein neues Label, und apt-get update endet
# dort mit 100. Die Schritte folgen https://packages.sury.org/php/README.txt.
# Der Keyring kommt als Paket, damit ein Schlüsselwechsel über apt kommt.
curl -fsSL -o /tmp/debsuryorg-archive-keyring.deb \
  https://packages.sury.org/debsuryorg-archive-keyring.deb
dpkg -i /tmp/debsuryorg-archive-keyring.deb >/dev/null
rm -f /tmp/debsuryorg-archive-keyring.deb
cat >/etc/apt/sources.list.d/php.sources <<EOF
Types: deb
URIs: https://packages.sury.org/php/
Suites: ${CODENAME}
Components: main
Signed-By: /usr/share/keyrings/debsuryorg-archive-keyring.gpg
EOF
apt-get update -qq
# Extensions aus den Quality-Workflows (pdo_pgsql steckt im pgsql-Paket).
# xml und curl dazu: composer und Laravel brauchen beide.
# sqlite3 dazu: Die Tests von calcup (8.5) und adboard (8.4) laufen gegen
# SQLite :memory:. Ohne das Paket scheitert jeder Feature-Test mit
# "could not find driver". Auf der VM hatten 8.3 und 8.4 SQLite bis zum
# 17.11.2026 nur über Dateien ausserhalb von dpkg.
for v in 8.3 8.4 8.5; do
  apt-get install -y -qq \
    "php${v}-cli" "php${v}-pgsql" "php${v}-redis" "php${v}-intl" \
    "php${v}-mbstring" "php${v}-bcmath" "php${v}-zip" "php${v}-gd" \
    "php${v}-xml" "php${v}-curl" "php${v}-sqlite3"
done
update-alternatives --set php /usr/bin/php8.4

echo "==> PostgreSQL-Client 17 + redis-tools"
# Auch das ist auf ubuntu-latest vorinstalliert: Laravel lädt den
# Schema-Dump (database/schema/*.sql) über psql statt über Migrationen.
# Fehlt psql, scheitert jeder Test, der eine Datenbank anfasst — mit
# "sh: 1: psql: not found" tief in einer ProcessFailedException.
# Aus dem PGDG-Repo, damit der Client zur Server-Version 17 passt.
if ! command -v psql >/dev/null; then
  install -d /usr/share/postgresql-common/pgdg
  curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    https://www.postgresql.org/media/keys/ACCC4CF8.asc
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] \
https://apt.postgresql.org/pub/repos/apt ${CODENAME}-pgdg main" \
    >/etc/apt/sources.list.d/pgdg.list
  apt-get update -qq
fi
apt-get install -y -qq postgresql-client-17 redis-tools

echo "==> Google Chrome (headless, Sichtprüfung)"
# Die Sichtprüfung (skills/sichtpruefung) braucht einen Chrome auf dem
# Runner. Auf ubuntu-latest ist er vorinstalliert, hier nicht. Ubuntu 24.04
# liefert chromium nur als Snap, darum das apt-Repo von Google. Das Paket
# zieht libnss3, libgbm1 und die übrigen Bibliotheken mit. Chrome for
# Testing aus einer Action scheitert ohne diese Bibliotheken.
# sichtpruefung.mjs findet /usr/bin/google-chrome-stable von selbst.
if ! command -v google-chrome-stable >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
    -o /etc/apt/keyrings/google-chrome.asc
  chmod a+r /etc/apt/keyrings/google-chrome.asc
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.asc] \
https://dl.google.com/linux/chrome/deb/ stable main" \
    >/etc/apt/sources.list.d/google-chrome.list
  apt-get update -qq
fi
apt-get install -y -qq google-chrome-stable
# Das Paket pflegt seine Quelle selbst. Es ersetzt google-chrome.list durch
# google-chrome.sources mit eigenem Keyring. Unser Schlüssel dient nur der
# ersten Installation. Nutzt ihn keine Quelle mehr, löscht das Skript ihn.
# grep endet mit 1 ohne Treffer und mit 2 bei einem Fehler. Nur bei 1 ist
# sicher, dass keine Quelle den Schlüssel nennt.
treffer=0
grep -rqs google-chrome.asc /etc/apt/sources.list /etc/apt/sources.list.d/ ||
  treffer=$?
if [ "$treffer" -eq 1 ]; then
  rm -f /etc/apt/keyrings/google-chrome.asc
fi
# Endet apt-get update mit einem Fehler zu Signed-By, bricht das Skript
# hier ab statt beim nächsten Lauf.
apt-get update -qq

echo "==> composer"
if ! command -v composer >/dev/null; then
  EXPECTED=$(curl -fsSL https://composer.github.io/installer.sig)
  curl -fsSL https://getcomposer.org/installer -o /tmp/composer-setup.php
  echo "${EXPECTED}  /tmp/composer-setup.php" | sha384sum -c - >/dev/null
  php /tmp/composer-setup.php --quiet --install-dir=/usr/local/bin --filename=composer
  rm /tmp/composer-setup.php
fi

echo "==> User runner"
if ! id runner >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash runner
fi
usermod -aG docker runner

# Passwortloses sudo ist Voraussetzung, nicht Bequemlichkeit: GitHub-Hosted-
# Runner geben ihrem Job-User genau das, und Actions verlassen sich darauf.
# shivammathur/setup-php etwa legt sein Lock-Verzeichnis per sudo an — ohne
# sudo scheitert es nicht, sondern wartet endlos, und der Job hängt bis zum
# Timeout. Das kostet nichts an Sicherheit: wer einen PR schreiben kann,
# führt hier ohnehin eigenen Code aus (Tests, Build, composer-Scripts). Die
# Schutzgrenze ist, dass nur private Repos ohne Fork-PRs hier laufen.
echo "runner ALL=(ALL) NOPASSWD:ALL" >/etc/sudoers.d/runner
chmod 0440 /etc/sudoers.d/runner
visudo -c -f /etc/sudoers.d/runner >/dev/null

echo "==> npm: Install-Skripte aus"
# npm ci führt sonst die Install-Skripte jedes Pakets aus, auch die eines
# verseuchten. Die Datei gehört root, damit npm sie nicht nebenbei ändert.
# Der Job-User kann sie löschen (sein HOME, dazu sudo): Die Sperre hält
# fremde Pakete auf, keinen Job, der sie absichtlich abschaltet.
# Ausnahme: Ein Repo, das ein Install-Skript braucht, setzt
# ignore-scripts=false in seiner eigenen .npmrc und begründet das dort.
# Die Projekt-.npmrc schlägt ~/.npmrc.
printf 'ignore-scripts=true\n' >/home/runner/.npmrc
chown root:root /home/runner/.npmrc
chmod 0644 /home/runner/.npmrc

echo "==> Docker-Aufräum-Cron (täglich)"
# system prune räumt Volumes nicht ab, und "until" lässt sich mit --volumes
# nicht kombinieren. Jeder services:-Container (postgres, redis) hinterlässt
# aber ein anonymes Volume. Am 03.10.2026 lagen 634 davon mit 29 GB auf der
# Platte. volume prune löscht ohne -a nur anonyme, unbenutzte Volumes.
# Täglich statt wöchentlich: Ende Oktober 2026 kamen an einem Werktag bis
# 11 GB Volumes dazu, die 80-GB-Platte wäre vor dem Sonntag voll gewesen.
# Die Images behalten ihre 7 Tage, damit der Cache warm bleibt.
cat >/etc/cron.daily/docker-prune <<'EOF'
#!/bin/sh
docker system prune -af --filter "until=168h" >/dev/null 2>&1
docker volume prune -f >/dev/null 2>&1
EOF
chmod +x /etc/cron.daily/docker-prune
rm -f /etc/cron.weekly/docker-prune

echo "==> Aufräum-Cron für Runner-Updates (täglich)"
# Jedes Selbstupdate eines Runners lässt die vorige Version (bin.<ver>,
# externals.<ver>) und _work/_update liegen, zusammen rund 1,4 GB je Runner.
# Am 15.11.2026 lagen so 25 GB unter /opt/gh-runner.
# Es fallen nur Versionen weg, die älter als die aktive sind. Das Selbstupdate
# legt bin.<neu> an und wartet dann auf das Ende des laufenden Jobs. Erst
# danach stellt update.sh die Links um, ohne zu prüfen, ob das Ziel noch da
# ist. Fehlt bin.<neu> dann, startet der Runner nicht mehr.
# Zeigen bin und externals auf verschiedene Versionen, ist ein Update halb
# umgestellt, und der Cron lässt den Runner-Ordner ganz in Ruhe.
# Die Altersgrenze von 60 Minuten ist eine zweite Absicherung.
# _update fällt erst weg, wenn kein Job läuft und beide Links auf die
# neueste Version zeigen. Den Test dazu enthält lib/runner-update-reste.test.mjs.
# RUNNER_ROOT, RUNNER_WORKER_PATTERN und RUNNER_LOG setzt nur der Test.
# pgrep -f taugt hier, anders als im SSH-Befehl der Doku: im Cron steht das
# Muster in keiner fremden Befehlszeile, und pgrep meldet sich nie selbst.
cat >/etc/cron.daily/runner-update-reste <<'EOF'
#!/bin/sh
root=${RUNNER_ROOT:-/opt/gh-runner}
pattern=${RUNNER_WORKER_PATTERN:-'[R]unner\.Worker'}
log=${RUNNER_LOG:-logger -t runner-update-reste}

for dir in "$root"/*/*/; do
  dir=${dir%/}
  [ -L "$dir/bin" ] && [ -L "$dir/externals" ] || continue
  bin=$(basename "$(readlink "$dir/bin")")
  ext=$(basename "$(readlink "$dir/externals")")
  active=${bin#bin.}
  [ "$active" = "${ext#externals.}" ] || continue

  for old in "$dir"/bin.* "$dir"/externals.*; do
    [ -d "$old" ] && [ ! -L "$old" ] || continue
    ver=${old##*/}
    ver=${ver#*.}
    [ "$ver" != "$active" ] || continue
    newer=$(printf '%s\n%s\n' "$ver" "$active" | sort -V | tail -n 1)
    [ "$newer" = "$active" ] || continue
    [ -n "$(find "$old" -maxdepth 0 -mmin +60)" ] || continue
    rm -rf "$old" && $log "entfernt $old"
  done

  update="$dir/_work/_update"
  [ -d "$update" ] || continue
  pgrep -f "$pattern" >/dev/null && continue
  newest=$(for p in "$dir"/bin.* "$dir"/externals.*; do
    [ -d "$p" ] && echo "${p##*/}"
  done | sed 's/^[a-z]*\.//' | sort -V | tail -n 1)
  [ "$bin" = "bin.$newest" ] && [ "$ext" = "externals.$newest" ] || continue
  [ -z "$(find "$update" -mmin -60 | head -n 1)" ] || continue
  rm -rf "$update" && $log "entfernt $update"
done
exit 0
EOF
chmod +x /etc/cron.daily/runner-update-reste

echo "==> Journal auf 500 MB begrenzt"
# Ohne Grenze nimmt journald bis zu 10 % des Dateisystems, höchstens 4 GB.
# Am 15.11.2026 belegte das Journal 2,1 GB. Mit 500 MB reichte es danach
# bis zum 29.10.2026 zurück.
# Den Test dazu enthält lib/runner-journald.test.mjs.
install -d /etc/systemd/journald.conf.d
cat >/etc/systemd/journald.conf.d/50-groesse.conf <<'EOF'
[Journal]
SystemMaxUse=500M
EOF
systemctl restart systemd-journald

echo "==> SSH nur mit Key"
# In /etc/ssh/sshd_config ist "#PasswordAuthentication yes" auskommentiert,
# und sshd_config.d ist leer. Dann gilt der OpenSSH-Standard yes. Am
# 24.11.2026 meldete "sshd -T" auf der Runner-VM darum passwordauthentication
# yes. Ein Passwort hatte kein Konto, die Lücke war aber offen.
# 00- vor dem Namen: sshd nimmt den ersten Wert, den es liest.
# Reload statt Restart, und nur nach "sshd -t": Eine kaputte Konfiguration
# sperrt sonst den Zugang. try-reload-or-restart lädt nur, wenn ssh.service
# läuft. Unter ssh.socket ist der Dienst ohne Verbindung inaktiv; ein reload
# scheiterte dann. Den Test dazu enthält lib/runner-sshd.test.mjs.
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
systemctl try-reload-or-restart ssh

echo "==> unattended-upgrades: noble-updates und nächtlicher Neustart"
# Die Ubuntu-Vorgabe installiert nur das Release- und das Security-Pocket
# und startet nie neu. Am 27.10.2026 wartete ein Kernel-Update seit zwölf
# Tagen auf den Neustart. Eine eigene Datei statt 50unattended-upgrades:
# ein Update des Pakets überschreibt sie nicht. Listen in apt.conf.d werden
# zusammengeführt, die Origins der Vorgabe bleiben also erhalten.
# Docker, PHP von packages.sury.org und pgdg bleiben Handarbeit.
# gh installiert provision.sh nicht: kein Workflow braucht es auf dem
# Runner. Wer gh von Hand installiert, aktualisiert es auch von Hand.
# Google Chrome bekommt Updates automatisch. Er öffnet in der Sichtprüfung
# Seiten der Repos, und ein alter Chrome sammelt Sicherheitslücken.
# Der Neustart um 03:00 bricht einen Job ab, der gerade läuft. Die
# Runner-Dienste starten danach von selbst.
cat >/etc/apt/apt.conf.d/52unattended-upgrades-local <<'EOF'
Unattended-Upgrade::Allowed-Origins {
	"${distro_id}:${distro_codename}-updates";
	"Google LLC:stable";
};
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "03:00";
EOF

# Verwaiste Service-Container: Bricht ein Job ab, räumt der Runner seine
# services:-Container nicht immer weg. Auf GitHub-Hosted fällt die ganze VM
# danach weg, hier bleiben sie laufen — mit belegten Ports, an denen der
# nächste Lauf schon beim "Initialize containers" scheitert.
# Stündlich, Grenze 6 h: kein Job dieser Repos läuft länger (Timeout 45 min),
# und auf dieser VM laufen ausschliesslich Runner-Container.
cat >/etc/cron.hourly/runner-stale-containers <<'EOF'
#!/bin/sh
now=$(date +%s)
docker ps -q | while read -r id; do
  started=$(docker inspect -f '{{.State.StartedAt}}' "$id" 2>/dev/null) || continue
  ts=$(date -d "$started" +%s 2>/dev/null) || continue
  [ $((now - ts)) -gt 21600 ] && docker rm -f "$id" >/dev/null 2>&1
done
EOF
chmod +x /etc/cron.hourly/runner-stale-containers

echo "Fertig. Nächster Schritt: runner/register.sh je Repository."
