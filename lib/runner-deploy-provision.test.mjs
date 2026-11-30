// Prüft runner/deploy/provision.sh und runner/deploy/runner-loop.sh.
// provision.sh läuft nur als root auf der VM. Der Test prüft darum den
// Skripttext auf die Sicherheitsregeln aus doc/deploy-standard.md (agent-desk),
// Abschnitt 5. Die Funktionen von runner-loop.sh führt er wirklich aus.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'

const PROVISION = fileURLToPath(new URL('../runner/deploy/provision.sh', import.meta.url))
const LOOP = fileURLToPath(new URL('../runner/deploy/runner-loop.sh', import.meta.url))
const UNIT = fileURLToPath(new URL('../runner/deploy/deploy-runner.service', import.meta.url))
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

test('provision.sh bricht ab, wenn deploy in sudo, admin oder docker steckt', () => {
  const c = code(PROVISION)
  assert.match(c, /id -nG deploy/)
  assert.match(c, /sudo -l -U deploy/)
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
  const r = loop(`jit_body deploy-runner-42`)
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

test('runner-loop.sh startet den Runner als deploy mit frischem Verzeichnis', () => {
  const c = code(LOOP)
  assert.match(c, /rm -rf "\$RUN_DIR"/)
  assert.match(c, /runuser -u deploy --/)
  assert.match(c, /^ORG="standout-ch"$/m)
  assert.match(c, /\/orgs\/\$\{ORG\}\/actions\/runners\/generate-jitconfig/)
})

test('deploy-runner.service startet den Loop nach jedem Job neu', () => {
  const unit = readFileSync(UNIT, 'utf8')
  assert.match(unit, /^ExecStart=\/opt\/deploy-runner\/runner-loop\.sh$/m)
  assert.match(unit, /^Restart=always$/m)
  assert.match(unit, /^User=root$/m)
})
