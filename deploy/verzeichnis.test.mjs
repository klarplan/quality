// Tests der Deploy-Bibliothek, Profil «Verzeichnis». Alle Läufe gehen gegen
// ein lokales Zielverzeichnis (ZIEL=lokal), ohne SSH.
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fixture } from './test-hilfe.mjs'

/** @type {Array<() => void>} */
const aufraeumen = []
afterEach(() => {
  for (const f of aufraeumen.splice(0)) f()
})

/** @param {import('./test-hilfe.mjs').FixtureOptionen} [opt] */
async function neu(opt) {
  const f = await fixture(opt)
  aufraeumen.push(f.close)
  return f
}

// ---------- Preflight, Gate, Notweg ----------

test('preflight weist schmutzigen Arbeitsbaum ab', async () => {
  const f = await neu()
  writeFileSync(join(f.repo, 'index.html'), 'lokal geändert\n')
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /uncommittete Änderungen/)
  assert.equal(existsSync(join(f.basis, 'releases')), false)
})

test('preflight weist HEAD != origin/main ab', async () => {
  const f = await neu()
  f.commit({ 'index.html': 'nicht gepusht\n' }, { push: false })
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /origin\/main/)
  assert.equal(existsSync(join(f.basis, 'releases')), false)
})

test('gate rot bricht ab, Ziel unverändert', async () => {
  const f = await neu()
  writeFileSync(f.gateRot, '')
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Gate/)
  assert.equal(existsSync(join(f.basis, 'releases')), false)
})

test('deploy ohne GITHUB_ACTIONS und ohne DEPLOY_NOTFALL wird abgewiesen', async () => {
  const f = await neu()
  const r = await f.run(['deploy', 'production'], { GITHUB_ACTIONS: undefined })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /DEPLOY_NOTFALL/)
  assert.equal(existsSync(join(f.basis, 'releases')), false)
})

test('check läuft lokal ohne DEPLOY_NOTFALL', async () => {
  const f = await neu()
  const r = await f.run(['check', 'staging'], { GITHUB_ACTIONS: undefined })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /deploy-check: grün/)
  assert.equal(existsSync(join(f.basis, 'releases')), false)
})

test('unbekannte Umgebung → Exit 2', async () => {
  const f = await neu()
  const r = await f.run(['deploy', 'dev'])
  assert.equal(r.code, 2, r.stderr)
  assert.match(r.stderr, /staging oder production/)
})

test('fehlender Pflichtschlüssel in deploy.conf bricht ab', async () => {
  const f = await neu({ conf: { PRODUCTION_BASIS: '' } })
  const r = await f.run(['check', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /PRODUCTION_BASIS ist leer/)
})
