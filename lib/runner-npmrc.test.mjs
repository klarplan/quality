// Prüft den npm-Abschnitt von runner/provision.sh. Der Test schneidet den
// Abschnitt aus provision.sh aus und führt ihn mit bash aus. Den Pfad
// /home/runner biegt er auf einen Temp-Ordner um. Ein Ersatz für chown
// schreibt seine Argumente in eine Datei.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

const PROVISION = new URL('../runner/provision.sh', import.meta.url)
const START = 'echo "==> npm: Install-Skripte aus"\n'
const HOME = '/home/runner'

/** Schneidet den npm-Abschnitt bis zum nächsten «echo "» aus. */
function section() {
  const text = readFileSync(PROVISION, 'utf8')
  const start = text.indexOf(START)
  assert.notEqual(start, -1, 'provision.sh hat keinen npm-Abschnitt')
  const rest = text.slice(start + START.length)
  return rest.slice(0, rest.indexOf('\necho "') + 1)
}

/** @type {string[]} */
const tempDirs = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function vm() {
  const dir = mkdtempSync(join(tmpdir(), 'runner-npmrc-'))
  tempDirs.push(dir)
  const bin = join(dir, 'bin')
  const home = join(dir, 'home')
  const calls = join(dir, 'chown.log')
  mkdirSync(bin)
  mkdirSync(home)
  writeFileSync(join(bin, 'chown'), `#!/bin/sh\necho "$*" >>'${calls}'\n`)
  chmodSync(join(bin, 'chown'), 0o755)
  return { bin, home, calls }
}

/** @param {{ bin: string, home: string }} v */
function run({ bin, home }) {
  const body = section().replaceAll(HOME, home)
  const r = spawnSync('bash', ['-euo', 'pipefail', '-c', body], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
}

test('provision.sh schreibt ~runner/.npmrc mit ignore-scripts=true und Modus 0644', () => {
  const v = vm()
  run(v)
  const f = join(v.home, '.npmrc')
  assert.equal(readFileSync(f, 'utf8'), 'ignore-scripts=true\n')
  assert.equal(statSync(f).mode & 0o777, 0o644)
})

test('provision.sh gibt ~runner/.npmrc root', () => {
  const v = vm()
  run(v)
  assert.equal(readFileSync(v.calls, 'utf8'), `root:root ${join(v.home, '.npmrc')}\n`)
})

test('provision.sh überschreibt eine geänderte ~runner/.npmrc', () => {
  const v = vm()
  writeFileSync(join(v.home, '.npmrc'), 'ignore-scripts=false\n', { mode: 0o666 })
  run(v)
  run(v)
  const f = join(v.home, '.npmrc')
  assert.equal(readFileSync(f, 'utf8'), 'ignore-scripts=true\n')
  assert.equal(statSync(f).mode & 0o777, 0o644)
})
