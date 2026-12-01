// Prüft runner/deploy/provision.sh und runner/deploy/runner-loop.sh.
// provision.sh läuft nur als root auf der VM. Der Test prüft darum den
// Skripttext auf die Sicherheitsregeln aus doc/deploy-standard.md (agent-desk),
// Abschnitt 5. Die Funktionen von runner-loop.sh führt er wirklich aus.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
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
const SCHLUESSEL = fileURLToPath(
  new URL('../runner/deploy/rollback-schluessel.sh', import.meta.url),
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
  assert.match(main, /HOME="\/home\/\$\{RUNNER_USER\}"/)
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

test('provision.sh legt rollback-schluessel.sh root-eigen ab und ruft es auf', () => {
  const c = code(PROVISION)
  assert.match(c, /install -o root -g root -m 0755 [^\n]*rollback-schluessel\.sh/)
  assert.match(c, /"\$BASE\/rollback-schluessel\.sh"/)
})

/**
 * Führt kopieren aus rollback-schluessel.sh auf Temp-Verzeichnissen aus.
 * @param {string} quelle
 * @param {string} ziel
 */
function kopieren(quelle, ziel) {
  return spawnSync(
    'bash',
    ['-euo', 'pipefail', '-c', `source '${SCHLUESSEL}'\nkopieren '${quelle}' '${ziel}'`],
    { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, encoding: 'utf8' },
  )
}

/** @param {string} f */
const modus = (f) => (statSync(f).mode & 0o777).toString(8)

test('rollback-schluessel.sh kopiert Schlüssel, config und known_hosts mit 0600', () => {
  const dir = temp()
  const quelle = join(dir, 'deploy')
  const ziel = join(dir, 'deploy-rb')
  mkdirSync(quelle)
  for (const f of ['ziel-a', 'ziel-a.pub', 'ziel-b', 'ziel-b.pub', 'config', 'known_hosts']) {
    writeFileSync(join(quelle, f), f)
  }
  writeFileSync(join(quelle, 'authorized_keys'), 'nicht kopieren')
  const r = kopieren(quelle, ziel)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(ziel).sort(), [
    'config',
    'known_hosts',
    'ziel-a',
    'ziel-a.pub',
    'ziel-b',
    'ziel-b.pub',
  ])
  assert.equal(modus(ziel), '700')
  for (const f of readdirSync(ziel)) assert.equal(modus(join(ziel, f)), '600', f)
  assert.equal(readFileSync(join(ziel, 'ziel-a'), 'utf8'), 'ziel-a')
})

test('rollback-schluessel.sh entfernt Schlüssel, die es bei deploy nicht mehr gibt', () => {
  const dir = temp()
  const quelle = join(dir, 'deploy')
  const ziel = join(dir, 'deploy-rb')
  mkdirSync(quelle)
  mkdirSync(ziel)
  for (const f of ['ziel-a', 'config', 'known_hosts']) writeFileSync(join(quelle, f), f)
  writeFileSync(join(ziel, 'ziel-alt'), 'alt')
  writeFileSync(join(ziel, 'ziel-alt.pub'), 'alt')
  const r = kopieren(quelle, ziel)
  assert.equal(r.status, 0, r.stderr)
  assert.ok(!existsSync(join(ziel, 'ziel-alt')))
  assert.ok(!existsSync(join(ziel, 'ziel-alt.pub')))
  assert.ok(existsSync(join(ziel, 'ziel-a')))
})

test('rollback-schluessel.sh endet ohne Fehler, wenn deploy noch keine Schlüssel hat', () => {
  const dir = temp()
  const quelle = join(dir, 'deploy')
  const ziel = join(dir, 'deploy-rb')
  mkdirSync(quelle)
  const r = kopieren(quelle, ziel)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /keine Schlüssel/)
  assert.ok(!existsSync(join(ziel, 'config')))
})

test('rollback-schluessel.sh gibt die Dateien deploy-rb', () => {
  const c = code(SCHLUESSEL)
  assert.match(c, /chown -R deploy-rb:deploy-rb/)
  assert.match(c, /\/home\/deploy\/\.ssh/)
  assert.match(c, /\/home\/deploy-rb\/\.ssh/)
})
