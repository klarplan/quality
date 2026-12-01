// Prüft runner/deploy/ziel-schluessel.sh. Der Test führt das Skript mit
// einem Temp-Ordner als ZIELE_DIR aus. Auf der VM ist das
// /etc/deploy-runner/ziele (nur root). Die Ziele kommen aus einer ziele.conf mit
// erfundenen Hosts und frisch erzeugten Host-Keys.
//
// Die echten Ziele stehen nicht in diesem Repo. quality ist öffentlich,
// ziele.conf liegt in agent-desk (doc/deploy-runner/ziele.conf).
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

const SCRIPT = fileURLToPath(new URL('../runner/deploy/ziel-schluessel.sh', import.meta.url))
const DEPLOY_DIR = fileURLToPath(new URL('../runner/deploy/', import.meta.url))

/** @type {string[]} */
const tempDirs = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'runner-deploy-ziele-'))
  tempDirs.push(dir)
  return dir
}

/**
 * Erzeugt je Ziel einen Host-Key und schreibt ziele.conf.
 * @param {string} dir
 * @param {{ falscherFingerprint?: boolean }} [opt]
 */
function fixture(dir, opt = {}) {
  /** @type {Array<{ name: string, user: string, host: string }>} */
  const basis = [
    { name: 'web-a', user: 'alice', host: 'a.example.test' },
    { name: 'web-b', user: 'bob', host: 'b.example.test' },
    { name: 'box', user: 'ubuntu', host: 'box.example.test' },
  ]
  const ziele = basis.map(({ name, user, host }) => {
    const f = join(dir, `host-${name}`)
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', f])
    const key = readFileSync(`${f}.pub`, 'utf8').split(' ')[1] ?? ''
    const out = spawnSync('ssh-keygen', ['-l', '-f', `${f}.pub`], { encoding: 'utf8' }).stdout
    const fp = out.split(' ')[1] ?? ''
    return { name, user, host, login: `${user}@${host}`, key, fp }
  })
  const [a, b] = ziele
  if (opt.falscherFingerprint && a && b) b.fp = a.fp
  const conf = join(dir, 'ziele.conf')
  writeFileSync(
    conf,
    [
      '# name | login | Host-Key (ED25519) | Fingerprint',
      '',
      ...ziele.map((z) => `${z.name}|${z.login}|${z.key}|${z.fp}`),
      '',
    ].join('\n'),
  )
  return { conf, ziele }
}

/**
 * @param {string} home
 * @param {string} conf
 */
function run(home, conf) {
  return spawnSync('bash', [SCRIPT, conf], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ZIELE_DIR: join(home, 'ziele') },
    encoding: 'utf8',
  })
}

test('runner/deploy enthält keine IPv4-Adresse und keinen Login eines Ziels', () => {
  for (const f of readdirSync(DEPLOY_DIR)) {
    const text = readFileSync(join(DEPLOY_DIR, f), 'utf8')
    assert.doesNotMatch(
      text,
      /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
      `${f} enthält eine IPv4-Adresse`,
    )
    assert.doesNotMatch(
      text,
      /\b[a-z0-9_-]+@[a-z0-9-]+\.[a-z0-9.-]+\b/i,
      `${f} enthält einen Login`,
    )
  }
})

test('ziel-schluessel.sh ruft nie ssh-keyscan auf', () => {
  const code = readFileSync(SCRIPT, 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
  assert.doesNotMatch(code.join('\n'), /ssh-keyscan/)
})

test('ziel-schluessel.sh bricht ohne ziele.conf ab', () => {
  const h = temp()
  const r = run(h, join(h, 'fehlt.conf'))
  assert.equal(r.status, 1)
  assert.match(r.stderr, /ziele\.conf|fehlt/)
})

test('ziel-schluessel.sh legt je Ziel einen eigenen Schlüssel mit 0600 an', () => {
  const h = temp()
  const { conf, ziele } = fixture(h)
  const r = run(h, conf)
  assert.equal(r.status, 0, r.stderr)
  const pubs = new Set()
  for (const { name } of ziele) {
    const key = join(h, 'ziele', `ziel-${name}`)
    assert.equal(statSync(key).mode & 0o777, 0o600, `${key} hat nicht 0600`)
    const pub = readFileSync(`${key}.pub`, 'utf8')
    assert.match(pub, new RegExp(`^ssh-ed25519 \\S+ deploy-runner-${name}\\n$`))
    pubs.add(pub)
  }
  assert.equal(pubs.size, ziele.length, 'zwei Ziele teilen einen Schlüssel')
})

test('known_hosts hält genau die Host-Keys aus ziele.conf', () => {
  const h = temp()
  const { conf, ziele } = fixture(h)
  assert.equal(run(h, conf).status, 0)
  const lines = readFileSync(join(h, 'ziele', 'known_hosts'), 'utf8')
    .trim()
    .split('\n')
  assert.deepEqual(
    lines,
    ziele.map((z) => `${z.host} ssh-ed25519 ${z.key}`),
  )
})

test('ein falscher Fingerprint bricht ab, bevor known_hosts entsteht', () => {
  const h = temp()
  const { conf } = fixture(h, { falscherFingerprint: true })
  const r = run(h, conf)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /web-b/)
  assert.equal(existsSync(join(h, 'ziele', 'known_hosts')), false)
})

test('ssh-config bindet je Ziel Schlüssel, Host-Key-Prüfung und keinen Agent', () => {
  const h = temp()
  const { conf, ziele } = fixture(h)
  assert.equal(run(h, conf).status, 0)
  const config = readFileSync(join(h, 'ziele', 'config'), 'utf8')
  for (const { name, user, host } of ziele) {
    const block = config.split(/\n(?=Host )/).find((b) => b.startsWith(`Host ${name}\n`))
    assert.ok(block, `Host ${name} fehlt`)
    assert.match(block, new RegExp(`HostName ${host.replaceAll('.', '\\.')}\\n`))
    assert.match(block, new RegExp(`User ${user}\\n`))
    assert.ok(block.includes(`IdentityFile ${join(h, 'ziele', `ziel-${name}`)}\n`), 'IdentityFile')
    assert.ok(
      block.includes(`UserKnownHostsFile ${join(h, 'ziele', 'known_hosts')}\n`),
      'known_hosts',
    )
    assert.match(block, /IdentitiesOnly yes\n/)
    assert.match(block, /StrictHostKeyChecking yes\n/)
    assert.match(block, /IdentityAgent none\n/)
  }
})

test('ein zweiter Lauf behält die Schlüssel', () => {
  const h = temp()
  const { conf } = fixture(h)
  assert.equal(run(h, conf).status, 0)
  const vorher = readFileSync(join(h, 'ziele', 'ziel-web-a.pub'), 'utf8')
  const r = run(h, conf)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(join(h, 'ziele', 'ziel-web-a.pub'), 'utf8'), vorher)
})

test('ziel-schluessel.sh legt ZIELE_DIR mit 0700 an', () => {
  const h = temp()
  const { conf } = fixture(h)
  assert.equal(run(h, conf).status, 0)
  assert.equal(statSync(join(h, 'ziele')).mode & 0o777, 0o700)
})

// Läuft das neue Skript vor provision.sh, entstünden neue Schlüssel, die
// kein Ziel kennt. provision.sh übernimmt die alten zuerst.
test('ziel-schluessel.sh bricht ab, solange die alten Schlüssel nicht übernommen sind', () => {
  const h = temp()
  const { conf } = fixture(h)
  const alt = join(h, 'alt-ssh')
  mkdirSync(alt)
  writeFileSync(join(alt, 'ziel-web-a'), 'alt')
  const r = spawnSync('bash', [SCRIPT, conf], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ZIELE_DIR: join(h, 'ziele'), ALT_SSH: alt },
    encoding: 'utf8',
  })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /provision\.sh/)
  assert.equal(existsSync(join(h, 'ziele', 'ziel-web-a')), false)
})
