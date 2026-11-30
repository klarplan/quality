// Tests der Deploy-Bibliothek, Profil «Image». Alle Läufe gehen gegen einen
// lokalen Stack-Ordner (ZIEL=lokal) mit einem Fake-docker. Keine Box, kein SSH.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fixtureImage } from './deploy-test-hilfe.mjs'

/** @type {Array<() => void>} */
const aufraeumen = []
afterEach(() => {
  for (const f of aufraeumen.splice(0)) f()
})

/** @param {import('./deploy-test-hilfe.mjs').ImageFixtureOptionen} [opt] */
async function neu(opt) {
  const f = await fixtureImage(opt)
  aufraeumen.push(f.close)
  return f
}

// ---------- check: Preflight, Gate, Artefakt ----------

test('check: grün ohne Änderung', async () => {
  const f = await neu()
  const d = f.bauen(f.head())
  const vorher = f.envZeilen()
  const r = await f.run(['check', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /deploy-check: grün/)
  assert.ok(r.stdout.includes(d), r.stdout)
  assert.doesNotMatch(f.dockerLog(), /compose up/)
  assert.deepEqual(f.envZeilen(), vorher)
})

test('preflight weist schmutzigen Arbeitsbaum ab', async () => {
  const f = await neu()
  f.bauen(f.head())
  writeFileSync(join(f.repo, 'Dockerfile'), 'lokal geändert\n')
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /uncommittete Änderungen/)
  assert.doesNotMatch(f.dockerLog(), /pull/)
})

test('preflight weist HEAD != origin/main ab', async () => {
  const f = await neu()
  const sha = f.commit({ Dockerfile: 'FROM scratch\n# v2\n' }, { push: false })
  f.bauen(sha)
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /origin\/main/)
  assert.doesNotMatch(f.dockerLog(), /pull/)
})

test('gate rot: kein Pull, Stack unverändert', async () => {
  const f = await neu()
  f.bauen(f.head())
  writeFileSync(f.gateRot, '')
  const vorher = f.envZeilen()
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Gate/)
  assert.doesNotMatch(f.dockerLog(), /pull/)
  assert.deepEqual(f.envZeilen(), vorher)
})

test('Image :<sha> fehlt in GHCR', async () => {
  const f = await neu()
  const r = await f.run(['check', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, new RegExp(`Image .*:${f.head()} fehlt`))
  assert.match(r.stderr, /Build-Workflow/)
})

test('Label revision passt nicht zum Commit', async () => {
  const f = await neu()
  f.bauen(f.head(), { revision: 'f'.repeat(40) })
  const r = await f.run(['check', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /revision/)
})

test('wenig Speicher auf der Box bricht ab', async () => {
  const f = await neu()
  f.bauen(f.head())
  writeFileSync(f.meminfo, 'MemTotal: 4000000 kB\nMemAvailable: 500000 kB\n')
  const r = await f.run(['check', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Speicher/)
})

test('Compose-Datei im Repo weicht von der Box ab', async () => {
  const f = await neu({ conf: { COMPOSE_LOKAL: 'docker-compose.yml' } })
  f.commit({ 'docker-compose.yml': 'services: { anders: {} }\n' })
  f.bauen(f.head())
  const r = await f.run(['check', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Compose-Datei/)
})

test('Compose-Datei gleich wie auf der Box: check grün', async () => {
  const f = await neu({ conf: { COMPOSE_LOKAL: 'docker-compose.yml' } })
  f.commit({ 'docker-compose.yml': 'services: {}\n' })
  f.bauen(f.head())
  const r = await f.run(['check', 'production'])
  assert.equal(r.code, 0, r.stderr)
})

test('deploy ohne GITHUB_ACTIONS und ohne DEPLOY_NOTFALL wird abgewiesen', async () => {
  const f = await neu()
  f.bauen(f.head())
  const r = await f.run(['deploy', 'production'], { GITHUB_ACTIONS: undefined })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /DEPLOY_NOTFALL/)
})

test('fehlendes DIGEST_VAR bricht ab', async () => {
  const f = await neu({ conf: { DIGEST_VAR: '' } })
  f.bauen(f.head())
  const r = await f.run(['check', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /DIGEST_VAR/)
})

test('unbekannte Umgebung → Exit 2', async () => {
  const f = await neu()
  const r = await f.run(['deploy', 'dev'])
  assert.equal(r.code, 2, r.stderr)
})
