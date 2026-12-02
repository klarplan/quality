// Prüft runner/deploy/provision.sh und runner/deploy/runner-loop.sh.
// provision.sh läuft nur als root auf der VM. Der Test prüft darum den
// Skripttext auf die Sicherheitsregeln aus doc/deploy-standard.md (agent-desk),
// Abschnitt 5. Die Funktionen von runner-loop.sh führt er wirklich aus.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'

const PROVISION = fileURLToPath(new URL('../runner/deploy/provision.sh', import.meta.url))
const LOOP = fileURLToPath(new URL('../runner/deploy/runner-loop.sh', import.meta.url))
const UNIT = fileURLToPath(new URL('../runner/deploy/deploy-runner.service', import.meta.url))
const UNIT_RB = fileURLToPath(
  new URL('../runner/deploy/deploy-runner-rollback.service', import.meta.url),
)
const CI_PROVISION = fileURLToPath(new URL('../runner/provision.sh', import.meta.url))

/** Skripttext ohne Kommentarzeilen. @param {string} file */
function code(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n')
}

/** @type {string[]} */
const tempDirs = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'runner-deploy-'))
  tempDirs.push(dir)
  return dir
}

/**
 * Lädt runner-loop.sh als Bibliothek und führt `snippet` aus.
 * @param {string} snippet
 * @param {Record<string, string>} [env]
 */
function loop(snippet, env = {}) {
  return spawnSync('bash', ['-euo', 'pipefail', '-c', `source '${LOOP}'\n${snippet}`], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    encoding: 'utf8',
  })
}

test('provision.sh gibt dem User deploy weder sudo noch docker', () => {
  const c = code(PROVISION)
  assert.match(c, /useradd [^\n]*deploy/)
  assert.doesNotMatch(c, /NOPASSWD/)
  assert.doesNotMatch(c, /sudoers/)
  assert.doesNotMatch(c, /apt-get install[^\n]*docker/)
  assert.doesNotMatch(c, /usermod|gpasswd|adduser/)
})

test('provision.sh bricht ab, wenn deploy oder deploy-rb in sudo, admin oder docker steckt', () => {
  const c = code(PROVISION)
  assert.match(c, /for u in deploy deploy-rb; do/)
  assert.match(c, /id -nG "\$u"/)
  assert.match(c, /sudo -l -U "\$u"/)
})

test('provision.sh prüft die SHA-256 der Runner-Software', () => {
  const c = code(PROVISION)
  assert.match(c, /RUNNER_SHA256="[0-9a-f]{64}"/)
  assert.match(c, /sha256sum -c/)
})

test('provision.sh legt Hook und Loop root-eigen und nicht schreibbar für deploy ab', () => {
  const c = code(PROVISION)
  assert.match(c, /install -o root -g root -m 0755 [^\n]*job-started\.sh/)
  assert.match(c, /install -o root -g root -m 0755 [^\n]*runner-loop\.sh/)
  assert.match(c, /install -d -o root -g root -m 0700 \/etc\/deploy-runner/)
  assert.match(c, /install -o root -g root -m 0755 [^\n]*ziel-schluessel\.sh/)
  assert.match(c, /install -o root -g root -m 0755 [^\n]*login-test\.sh/)
})

test('provision.sh übernimmt die SSH-Härtung der CI-VM unverändert', () => {
  const block = /cat >\/etc\/ssh\/sshd_config\.d\/00-hardening\.conf <<'EOF'\n[\s\S]*?\nEOF\n/
  const ci = readFileSync(CI_PROVISION, 'utf8').match(block)
  const deploy = readFileSync(PROVISION, 'utf8').match(block)
  assert.ok(ci && deploy, 'Härtungsblock fehlt')
  assert.equal(deploy[0], ci[0])
})

// Befund 30.11.2026: Ohne Swap beendete der OOM-Killer webpack im Deploy-Job.
test('provision.sh legt Swap wie die CI-VM an und setzt swappiness 10', () => {
  const block = /if ! swapon --show \| grep -q \/swapfile; then\n[\s\S]*?\nfi\n/
  const ci = readFileSync(CI_PROVISION, 'utf8').match(block)
  const deploy = readFileSync(PROVISION, 'utf8').match(block)
  assert.ok(ci && deploy, 'Swap-Block fehlt')
  assert.equal(deploy[0], ci[0])
  const c = code(PROVISION)
  assert.match(c, /vm\.swappiness=10/)
  assert.match(c, /sysctl -p \/etc\/sysctl\.d\/60-swappiness\.conf/)
})

test('jwt erzeugt ein RS256-Token, das der Public Key bestätigt', () => {
  const dir = temp()
  const pem = join(dir, 'app.pem')
  spawnSync('openssl', ['genrsa', '-out', pem, '2048'], { encoding: 'utf8' })
  const r = loop(`jwt 123456 '${pem}'`)
  assert.equal(r.status, 0, r.stderr)
  const [h = '', p = '', s = ''] = r.stdout.trim().split('.')
  /** @param {string} x */
  const b64 = (x) => Buffer.from(x.replaceAll('-', '+').replaceAll('_', '/'), 'base64')
  assert.deepEqual(JSON.parse(b64(h).toString()), { alg: 'RS256', typ: 'JWT' })
  const payload = JSON.parse(b64(p).toString())
  assert.equal(payload.iss, '123456')
  const now = Math.floor(Date.now() / 1000)
  assert.ok(payload.iat <= now && payload.exp > now && payload.exp - payload.iat <= 600)
  writeFileSync(join(dir, 'data'), `${h}.${p}`)
  writeFileSync(join(dir, 'sig'), b64(s))
  spawnSync('openssl', ['rsa', '-in', pem, '-pubout', '-out', join(dir, 'pub.pem')])
  const v = spawnSync(
    'openssl',
    [
      'dgst',
      '-sha256',
      '-verify',
      join(dir, 'pub.pem'),
      '-signature',
      join(dir, 'sig'),
      join(dir, 'data'),
    ],
    { encoding: 'utf8' },
  )
  assert.match(v.stdout, /Verified OK/)
})

// Nur das Label deploy: Mit self-hosted und linux nahm der Runner am
// 30.11.2026 einen CI-Job aus calcup an (Run 46415354569).
test('jit_body verlangt nur das Label deploy und die Standard-Gruppe', () => {
  const r = loop(`jit_body deploy-runner-42 deploy`)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), {
    name: 'deploy-runner-42',
    runner_group_id: 1,
    labels: ['deploy'],
    work_folder: '_work',
  })
})

test('runner_env setzt den Job-Start-Hook', () => {
  const r = loop(`runner_env /opt/deploy-runner/job-started.sh`)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^ACTIONS_RUNNER_HOOK_JOB_STARTED=\/opt\/deploy-runner\/job-started\.sh$/m)
})

test('runner-loop.sh startet den Runner als RUNNER_USER mit frischem Verzeichnis', () => {
  const c = code(LOOP)
  assert.match(c, /rm -rf "\$RUN_DIR"/)
  assert.match(c, /runuser -u "\$RUNNER_USER" --/)
  assert.match(c, /^ORG="standout-ch"$/m)
  assert.match(c, /\/orgs\/\$\{ORG\}\/actions\/runners\/generate-jitconfig/)
})

// tar setzt den Modus von RUN_DIR aus dem Eintrag ./ des Tarballs auf 0755.
// Ohne chmod danach liest deploy die Zugangsdaten von deploy-rb und umgekehrt.
test('runner-loop.sh setzt RUN_DIR nach dem Entpacken wieder auf 0700', () => {
  const c = code(LOOP)
  const main = c.slice(c.indexOf('main() {'))
  const tar = main.indexOf('tar -xzf')
  const chmod = main.indexOf('chmod 0700 "$RUN_DIR"')
  const start = main.indexOf('runuser -u')
  assert.ok(tar >= 0, 'tar -xzf fehlt')
  assert.ok(chmod > tar, 'chmod 0700 "$RUN_DIR" fehlt nach tar -xzf')
  assert.ok(chmod < start, 'chmod 0700 "$RUN_DIR" steht nach runuser')
})

test('deploy-runner.service startet den Loop nach jedem Job neu', () => {
  const unit = readFileSync(UNIT, 'utf8')
  assert.match(unit, /^ExecStart=\/opt\/deploy-runner\/runner-loop\.sh$/m)
  assert.match(unit, /^Restart=always$/m)
  assert.match(unit, /^User=root$/m)
})

test('jit_body setzt für den Rollback-Runner nur das Label deploy-rollback', () => {
  const r = loop(`jit_body deploy-rollback-runner-42 deploy-rollback`)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout).labels, ['deploy-rollback'])
})

test('runner-loop.sh nimmt ohne Umgebung User deploy, Label deploy und run', () => {
  const r = loop(`echo "$RUNNER_USER $RUNNER_LABEL $RUN_DIR"`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), 'deploy deploy /opt/deploy-runner/run')
})

/** @type {Array<[string, string, boolean]>} */
const ROLLEN = [
  ['deploy', 'deploy', true],
  ['deploy-rb', 'deploy-rollback', true],
  ['deploy', 'deploy-rollback', false],
  ['deploy-rb', 'deploy', false],
  ['root', 'deploy', false],
  ['deploy', 'self-hosted', false],
]
for (const [user, label, ok] of ROLLEN) {
  test(`rolle_pruefen ${ok ? 'lässt zu' : 'weist ab'}: ${user} mit Label ${label}`, () => {
    const r = loop(`rolle_pruefen`, { RUNNER_USER: user, RUNNER_LABEL: label })
    assert.equal(r.status, ok ? 0 : 1, r.stderr)
  })
}

test('runner-loop.sh prüft die Rolle und nutzt RUNNER_USER überall', () => {
  const c = code(LOOP)
  const main = c.slice(c.indexOf('main() {'))
  assert.match(main, /^\s*rolle_pruefen$/m)
  assert.match(main, /runuser -u "\$RUNNER_USER" --/)
  assert.match(main, /HOME="\$RUN_DIR\/home"/)
  assert.match(main, /jit_body "\$name" "\$RUNNER_LABEL"/)
  assert.doesNotMatch(main, /-u deploy\b|deploy:deploy|\/home\/deploy\b/)
})

test('deploy-runner-rollback.service startet den Loop als deploy-rb mit Label deploy-rollback', () => {
  const unit = readFileSync(UNIT_RB, 'utf8')
  assert.match(unit, /^ExecStart=\/opt\/deploy-runner\/runner-loop\.sh$/m)
  assert.match(unit, /^Restart=always$/m)
  assert.match(unit, /^User=root$/m)
  assert.match(unit, /^Environment=RUNNER_USER=deploy-rb$/m)
  assert.match(unit, /^Environment=RUNNER_LABEL=deploy-rollback$/m)
  assert.match(unit, /^Environment=RUN_DIR=\/opt\/deploy-runner\/run-rollback$/m)
})

test('provision.sh legt deploy-rb an', () => {
  assert.match(code(PROVISION), /useradd [^\n]*deploy-rb$/m)
})

test('provision.sh installiert und startet den Rollback-Dienst', () => {
  const c = code(PROVISION)
  assert.match(
    c,
    /install -o root -g root -m 0644 [^\n]*deploy-runner-rollback\.service"? \/etc\/systemd\/system\/deploy-runner-rollback\.service/,
  )
  assert.match(c, /systemctl enable deploy-runner-rollback/)
  assert.match(c, /systemctl restart deploy-runner-rollback/)
})

/**
 * Lädt provision.sh als Bibliothek und führt `snippet` aus.
 * @param {string} snippet
 */
function provision(snippet) {
  return spawnSync('bash', ['-euo', 'pipefail', '-c', `source '${PROVISION}'\n${snippet}`], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    encoding: 'utf8',
  })
}

/** @param {string} f */
const modus = (f) => (statSync(f).mode & 0o777).toString(8)

test('provision.sh führt mit source geladen nichts aus', () => {
  const r = provision('echo GELADEN')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), 'GELADEN')
})

test('schluessel_uebernehmen kopiert die Schlüssel von deploy nach ZIELE_DIR', () => {
  const dir = temp()
  const quelle = join(dir, 'ssh')
  const ziele = join(dir, 'ziele')
  mkdirSync(quelle)
  mkdirSync(ziele)
  for (const f of ['ziel-a', 'ziel-a.pub', 'ziel-b', 'ziel-b.pub', 'config', 'known_hosts']) {
    writeFileSync(join(quelle, f), f)
  }
  const r = provision(`schluessel_uebernehmen '${quelle}' '${ziele}'`)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(ziele).sort(), ['ziel-a', 'ziel-a.pub', 'ziel-b', 'ziel-b.pub'])
  assert.equal(modus(join(ziele, 'ziel-a')), '600')
  assert.equal(modus(join(ziele, 'ziel-a.pub')), '644')
  assert.equal(readFileSync(join(ziele, 'ziel-b'), 'utf8'), 'ziel-b')
})

test('schluessel_uebernehmen überschreibt keinen vorhandenen Schlüssel', () => {
  const dir = temp()
  const quelle = join(dir, 'ssh')
  const ziele = join(dir, 'ziele')
  mkdirSync(quelle)
  mkdirSync(ziele)
  writeFileSync(join(quelle, 'ziel-a'), 'neu')
  writeFileSync(join(ziele, 'ziel-a'), 'alt')
  const r = provision(`schluessel_uebernehmen '${quelle}' '${ziele}'`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(join(ziele, 'ziel-a'), 'utf8'), 'alt')
})

test('schluessel_uebernehmen endet ohne Fehler, wenn die Quelle fehlt', () => {
  const dir = temp()
  mkdirSync(join(dir, 'ziele'))
  const r = provision(`schluessel_uebernehmen '${join(dir, 'fehlt')}' '${join(dir, 'ziele')}'`)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(join(dir, 'ziele')), [])
})

/**
 * Führt home_neu aus. root_besitz ist ein Stub: chown root braucht root.
 * @param {string} home @param {string} ziel @param {string} sicherung
 */
function homeNeu(home, ziel, sicherung) {
  return provision(
    `root_besitz() { :; }\nroot_baum() { :; }\nhome_neu '${home}' '${ziel}' '${sicherung}'`,
  )
}

test('home_neu sichert das alte Home und legt ein neues nur mit dem Link .ssh an', () => {
  const dir = temp()
  const home = join(dir, 'home')
  mkdirSync(join(home, '.ssh'), { recursive: true })
  writeFileSync(join(home, '.ssh', 'ziel-a'), 'a')
  writeFileSync(join(home, '.gitconfig'), 'x')
  const sicherung = join(dir, 'sicherung')
  const r = homeNeu(home, '/run/deploy-runner/deploy/ssh', sicherung)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(home), ['.ssh'])
  assert.ok(lstatSync(join(home, '.ssh')).isSymbolicLink())
  assert.equal(readlinkSync(join(home, '.ssh')), '/run/deploy-runner/deploy/ssh')
  assert.equal(modus(home), '755')
  assert.equal(readFileSync(join(sicherung, '.ssh', 'ziel-a'), 'utf8'), 'a')
  assert.equal(readFileSync(join(sicherung, '.gitconfig'), 'utf8'), 'x')
})

test('home_neu ist idempotent', () => {
  const dir = temp()
  const home = join(dir, 'home')
  mkdirSync(home)
  assert.equal(homeNeu(home, '/run/x/ssh', join(dir, 's1')).status, 0)
  const r = homeNeu(home, '/run/x/ssh', join(dir, 's2'))
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readlinkSync(join(home, '.ssh')), '/run/x/ssh')
  assert.equal(existsSync(join(dir, 's2')), false)
})

test('home_neu sichert erneut, wenn im neuen Home etwas dazukam', () => {
  const dir = temp()
  const home = join(dir, 'home')
  mkdirSync(home)
  assert.equal(homeNeu(home, '/run/x/ssh', join(dir, 's1')).status, 0)
  writeFileSync(join(home, '.bashrc'), 'x')
  const r = homeNeu(home, '/run/x/ssh', join(dir, 's2'))
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(home), ['.ssh'])
  assert.ok(existsSync(join(dir, 's2', '.bashrc')))
})

test('provision.sh sperrt den SSH-Login für deploy und deploy-rb', () => {
  const c = code(PROVISION)
  assert.match(c, /\/etc\/ssh\/sshd_config\.d\/10-deploy-runner\.conf/)
  assert.match(c, /DenyUsers deploy deploy-rb/)
  const sperre = c.slice(c.indexOf('10-deploy-runner.conf'))
  assert.ok(sperre.indexOf('sshd -t') >= 0, 'sshd -t fehlt nach der Sperre')
})

test('provision.sh stoppt beide Dienste, bevor es Hook und Loop ersetzt', () => {
  const c = code(PROVISION)
  const stopp = c.indexOf('systemctl stop deploy-runner deploy-runner-rollback')
  const hook = c.indexOf('job-started.sh" "$BASE/job-started.sh"')
  assert.ok(stopp >= 0, 'systemctl stop fehlt')
  assert.ok(hook > stopp, 'Hook wird vor dem Stopp ersetzt')
})

test('provision.sh bricht ohne repo-ziele.conf vor dem Start der Dienste ab', () => {
  const c = code(PROVISION)
  const pruefung = c.indexOf('if [[ ! -f $BASE/repo-ziele.conf ]]; then')
  assert.ok(pruefung >= 0, 'Prüfung fehlt')
  const block = c.slice(pruefung, c.indexOf('fi\n', pruefung))
  assert.match(block, /exit 1/)
  assert.ok(c.indexOf('systemctl restart deploy-runner\n') > pruefung)
})

test('provision.sh legt die Cache-Ablage je Repo nur für root an', () => {
  const c = code(PROVISION)
  assert.match(c, /install -d -o root -g root -m 0700 \/var\/cache\/deploy-runner\/repos/)
})

test('provision.sh installiert schluessel-lib.sh und entfernt rollback-schluessel.sh', () => {
  const c = code(PROVISION)
  assert.match(c, /install -o root -g root -m 0755 [^\n]*schluessel-lib\.sh/)
  assert.match(c, /rm -f "\$BASE\/rollback-schluessel\.sh"/)
  assert.doesNotMatch(c, /^\s*"\$BASE\/rollback-schluessel\.sh"$/m)
  assert.ok(!existsSync(join(PROVISION, '..', 'rollback-schluessel.sh')))
})

test('provision.sh legt /etc/deploy-runner/ziele mit 0700 an', () => {
  assert.match(code(PROVISION), /install -d -o root -g root -m 0700 \/etc\/deploy-runner\/ziele/)
})

test('provision.sh erlaubt cron und at nur root', () => {
  const c = code(PROVISION)
  assert.match(c, /printf 'root\\n' >\/etc\/cron\.allow/)
  assert.match(c, /printf 'root\\n' >\/etc\/at\.allow/)
})

test('provision.sh übernimmt die Schlüssel vor dem Link und startet die Dienste danach', () => {
  const c = code(PROVISION)
  const uebernehmen = c.indexOf('schluessel_uebernehmen /home/deploy/.ssh')
  const link = c.indexOf('home_neu "/home/$u"')
  const restart = c.indexOf('systemctl restart deploy-runner\n')
  assert.ok(uebernehmen >= 0, 'schluessel_uebernehmen fehlt')
  assert.ok(link > uebernehmen, 'home_neu vor schluessel_uebernehmen')
  assert.ok(restart > link, 'Dienste starten vor home_neu neu')
})

test('home_neu gibt die Sicherung ganz root (0700)', () => {
  const dir = temp()
  const home = join(dir, 'home')
  mkdirSync(home)
  writeFileSync(join(home, '.bashrc'), 'x')
  const sicherung = join(dir, 'sicherung')
  const log = join(dir, 'log')
  const r = provision(
    [
      `root_besitz() { echo "besitz $*" >>'${log}'; }`,
      `root_baum() { echo "baum $*" >>'${log}'; chmod 0700 "$1"; }`,
      `home_neu '${home}' /run/x/ssh '${sicherung}'`,
    ].join('\n'),
  )
  assert.equal(r.status, 0, r.stderr)
  assert.match(readFileSync(log, 'utf8'), new RegExp(`^baum ${sicherung}$`, 'm'))
  assert.equal(modus(sicherung), '700')
})

test('provision.sh verbietet deploy und deploy-rb Linger und alle login1-Aktionen', () => {
  const c = readFileSync(PROVISION, 'utf8')
  assert.match(c, /\/etc\/polkit-1\/rules\.d\/10-deploy-runner\.rules/)
  assert.match(c, /org\.freedesktop\.login1\./)
  assert.match(c, /polkit\.Result\.NO/)
  assert.match(code(PROVISION), /loginctl disable-linger deploy deploy-rb/)
})

test('provision.sh startet die Dienste erst nach der SSH-Sperre', () => {
  const c = code(PROVISION)
  const sperre = c.indexOf('DenyUsers deploy deploy-rb')
  const start = c.indexOf('systemctl restart deploy-runner\n')
  assert.ok(sperre >= 0 && start > sperre, 'Dienste starten vor der SSH-Sperre')
})

test('provision.sh lädt sshd nur neu, wenn ssh.service läuft', () => {
  // Ein reload auf ein inaktives ssh.service scheitert und bricht unter set -e ab.
  // Dann blieben beide Runner gestoppt, obwohl die SSH-Sperre schon wirkt.
  const c = readFileSync(PROVISION, 'utf8')
  assert.doesNotMatch(c, /^systemctl reload ssh$/m)
  assert.match(c, /^systemctl try-reload-or-restart ssh$/m)
})
