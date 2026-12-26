// Prüft lib/test-parallel.mjs über den echten Testlauf. Fiele dort ein Test
// still weg, bliebe das Gate grün. Darum zählt jeder Fall die gelaufenen Tests.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const HILFE = new URL('./test-parallel.mjs', import.meta.url).href

/** @param {string} rumpf Inhalt der Testdatei nach dem Import */
function lauf(rumpf) {
  const dir = mkdtempSync(join(tmpdir(), 'test-parallel-'))
  const datei = join(dir, 'probe.test.mjs')
  writeFileSync(
    datei,
    `import { paralleleTests } from ${JSON.stringify(HILFE)}\n` +
      `const { test, nachTest } = paralleleTests(2)\n${rumpf}`,
  )
  // Ohne NODE_TEST_CONTEXT hält sich der innere Lauf nicht für einen Teil des äusseren.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', datei], {
    encoding: 'utf8',
    env,
  })
  rmSync(dir, { recursive: true, force: true })
  return { code: r.status, text: r.stdout + r.stderr }
}

test('paralleleTests: zwei Tests laufen gleichzeitig, jeder zählt', () => {
  // Jeder Test wartet auf den anderen. Nacheinander liefe der erste in die Frist.
  const r = lauf(`
let da = 0
let los
const beide = new Promise((r) => (los = r))
const treffen = async () => { if (++da === 2) los(); await beide }
test('a', { timeout: 20000 }, treffen)
test('b', { timeout: 20000 }, treffen)
`)
  assert.equal(r.code, 0, r.text)
  assert.match(r.text, /^# tests 2$/m)
  assert.match(r.text, /^# pass 2$/m)
})

test('paralleleTests: die Optionen gelten, eine Frist macht einen Hänger rot', () => {
  const r = lauf(`
test('hängt', { timeout: 50 }, () => new Promise((r) => setTimeout(r, 2000)))
`)
  assert.equal(r.code, 1, r.text)
  assert.match(r.text, /timed out after 50ms/)
})

test('paralleleTests: ein roter Test macht den Lauf rot, die übrigen laufen', () => {
  const r = lauf(`
test('rot', () => { throw new Error('kaputt') })
test('grün', () => {})
`)
  assert.equal(r.code, 1, r.text)
  assert.match(r.text, /^# pass 1$/m)
  assert.match(r.text, /^# fail 1$/m)
})

test('paralleleTests: scheitert das Aufräumen, bleibt der Fehler des Tests sichtbar', () => {
  const r = lauf(`
test('rot', () => {
  nachTest(() => console.log('zweiter Aufräumer lief'))
  nachTest(() => { throw new Error('Aufräumen kaputt') })
  throw new Error('Test kaputt')
})
test('nur Aufräumen rot', () => {
  nachTest(() => { throw new Error('Ordner bleibt') })
})
`)
  assert.equal(r.code, 1, r.text)
  assert.match(r.text, /^# fail 2$/m)
  assert.match(r.text, /Test kaputt/)
  assert.match(r.text, /zweiter Aufräumer lief/)
  assert.match(r.text, /Ordner bleibt/)
})

test('paralleleTests: nachTest räumt nur den eigenen Test auf, zuletzt Gemeldetes zuerst', () => {
  const r = lauf(`
import assert from 'node:assert/strict'
const log = []
let weiter
const kurzFertig = new Promise((r) => (weiter = r))
test('lang', async () => {
  nachTest(() => log.push('lang'))
  await kurzFertig
  assert.deepEqual(log, ['kurz 2', 'kurz 1'])
})
test('kurz, auch rot', async () => {
  nachTest(() => { log.push('kurz 1'); weiter() })
  await null
  nachTest(() => log.push('kurz 2'))
  throw new Error('kaputt')
})
`)
  assert.equal(r.code, 1, r.text)
  assert.match(r.text, /^# pass 1$/m)
  assert.match(r.text, /^# fail 1$/m)
})
