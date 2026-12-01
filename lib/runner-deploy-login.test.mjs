// Prüft runner/deploy/login-test.sh mit einem Ersatz-ssh und einer erfundenen ziele.conf. Der Ersatz
// schreibt seine Argumente in eine Datei und scheitert für das Ziel in FAIL_HOST.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'

const SCRIPT = fileURLToPath(new URL('../runner/deploy/login-test.sh', import.meta.url))
const ZIELE = ['web-a', 'web-b', 'box']

/** @type {string[]} */
const tempDirs = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** @param {string} failHost */
function run(failHost = '') {
  const dir = mkdtempSync(join(tmpdir(), 'runner-deploy-login-'))
  tempDirs.push(dir)
  const bin = join(dir, 'bin')
  const calls = join(dir, 'calls.log')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh\necho "$*" >>'${calls}'\nfor a in "$@"; do [ "$a" = "${failHost}" ] && exit 255; done\nexit 0\n`,
  )
  chmodSync(join(bin, 'ssh'), 0o755)
  const conf = join(dir, 'ziele.conf')
  writeFileSync(
    conf,
    `# Kommentar\n\n${ZIELE.map((z) => `${z}|u@${z}.example.test|KEY|FP`).join('\n')}\n`,
  )
  const r = spawnSync('bash', [SCRIPT, conf], {
    env: { PATH: `${bin}:${process.env.PATH}`, ZIELE_DIR: join(dir, 'ziele') },
    encoding: 'utf8',
  })
  return { ...r, dir, calls: readFileSync(calls, 'utf8') }
}

test('login-test.sh meldet OK für jedes Ziel und endet mit 0', () => {
  const r = run()
  assert.equal(r.status, 0, r.stderr)
  for (const z of ZIELE) assert.match(r.stdout, new RegExp(`^${z}\\s+OK$`, 'm'))
})

test('login-test.sh prüft ohne Rückfrage und ohne Agent', () => {
  const { calls } = run()
  for (const line of calls.trim().split('\n')) {
    assert.match(line, /-o BatchMode=yes/)
    assert.match(line, /-o ConnectTimeout=10/)
    assert.match(line, / true$/)
  }
  assert.equal(calls.trim().split('\n').length, ZIELE.length)
})

test('login-test.sh meldet FAIL und endet mit 1, wenn ein Ziel scheitert', () => {
  const r = run('web-b')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /^web-b\s+FAIL \(rc=255\)$/m)
  assert.match(r.stdout, /^web-a\s+OK$/m)
})

test('login-test.sh nutzt die config in ZIELE_DIR', () => {
  const { calls, dir } = run()
  for (const line of calls.trim().split('\n')) {
    assert.ok(line.includes(`-F ${join(dir, 'ziele', 'config')}`), line)
  }
})
