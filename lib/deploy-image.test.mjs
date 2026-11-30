// Tests der Deploy-Bibliothek, Profil «Image». Alle Läufe gehen gegen einen
// lokalen Stack-Ordner (ZIEL=lokal) mit einem Fake-docker. Keine Box, kein SSH.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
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

// ---------- deploy: Stage, Umschalten, Health-Wait, Protokoll ----------

/** @param {string} datei */
function manifest(datei) {
  /** @type {Record<string, string>} */
  const m = {}
  for (const z of readFileSync(datei, 'utf8').split('\n')) {
    const i = z.indexOf('=')
    if (i > 0) m[z.slice(0, i)] = z.slice(i + 1)
  }
  return m
}

test('deploy zieht per Digest und startet nur die Dienste dieses Image', async () => {
  const f = await neu()
  const d = f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 0, r.stderr)
  assert.ok(f.envZeilen().includes(`APP_DIGEST=${d}`), f.envZeilen().join('|'))
  assert.ok(f.envZeilen().includes('ANDERE=bleibt'))
  assert.ok(f.envZeilen().includes('# von Hand'))
  assert.match(f.dockerLog(), /^compose up -d web worker$/m)
  assert.doesNotMatch(f.dockerLog(), /up -d .*db/)
  assert.equal(f.container('web'), d)
  const id = `20261130-120001-${f.head().slice(0, 7)}`
  const m = manifest(join(f.state, 'app', 'releases', id))
  assert.equal(m.release, id)
  assert.equal(m.digest, d)
  assert.equal(m.commit, f.head())
  assert.equal(m.image, f.image)
  assert.equal(readFileSync(join(f.state, 'app', 'aktuell'), 'utf8').trim(), id)
  assert.equal(existsSync(join(f.state, 'lock')), false)
})

test('fehlende DIGEST_VAR-Zeile kommt dazu', async () => {
  const f = await neu()
  writeFileSync(join(f.stack, '.env'), 'ANDERE=bleibt\n')
  const d = f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(f.envZeilen(), ['ANDERE=bleibt', `APP_DIGEST=${d}`])
})

test('Dienst ohne Healthcheck: Warnung, Deploy grün', async () => {
  const f = await neu()
  const d = f.bauen(f.head())
  f.health(d, 'none')
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  // Das Umschalten schreibt in eine Logdatei auf der Box. Der Lauf gibt sie auf stdout aus.
  assert.match(r.stdout + r.stderr, /kein Healthcheck/)
})

test('dry-run ändert nichts und zeigt alten und neuen Digest', async () => {
  const f = await neu()
  const d = f.bauen(f.head())
  const vorher = f.envZeilen()
  const r = await f.run(['deploy', 'staging', '--dry-run'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(f.envZeilen(), vorher)
  assert.doesNotMatch(f.dockerLog(), /compose up/)
  assert.ok(r.stdout.includes(d), r.stdout)
  assert.ok(r.stdout.includes(f.v0), r.stdout)
  assert.match(r.stdout, /web worker/)
})

test('Sperre: ein zweiter Lauf bricht ab', async () => {
  const f = await neu()
  f.bauen(f.head())
  mkdirSync(join(f.state, 'lock'), { recursive: true })
  writeFileSync(
    join(f.state, 'lock', 'info'),
    `seit=${Math.floor(Date.now() / 1000)}\nlauf=anderer\nid=x\n`,
  )
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Sperre/)
  assert.equal(f.envDigest(), f.v0)
})

test('offener Zustand blockiert deploy', async () => {
  const f = await neu()
  f.bauen(f.head())
  mkdirSync(join(f.state, 'app'), { recursive: true })
  writeFileSync(join(f.state, 'app', 'umschalten'), 'neu=20261130-120001-aaaaaaa\nalt=\n')
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /nicht abgeschlossen/)
  assert.equal(f.envDigest(), f.v0)
})

test('KEEP_RELEASES=2 behält zwei Release-Einträge', async () => {
  const f = await neu({ conf: { KEEP_RELEASES: '2' } })
  for (let i = 1; i <= 3; i++) {
    f.commit({ Dockerfile: `FROM scratch\n# v${i + 1}\n` })
    f.bauen(f.head())
    const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: `20991130-12000${i}` })
    assert.equal(r.code, 0, r.stderr)
  }
  const ids = readdirSync(join(f.state, 'app', 'releases')).sort()
  assert.equal(ids.length, 2, ids.join(' '))
  assert.match(ids[1] ?? '', /^20991130-120003-/)
})

test('production setzt den Git-Tag deploy/production/<id>', async () => {
  const f = await neu()
  f.bauen(f.head())
  const r = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 0, r.stderr)
  const tags = f.git(['ls-remote', '--tags', 'origin'])
  assert.match(tags, new RegExp(`deploy/production/20261130-120001-${f.head().slice(0, 7)}`))
})

// ---------- Backup: DB-Dump vor anstehender Migration ----------

const PG_ENDE = 'PostgreSQL database dump complete'
const DUMP_OK = `echo DUMP >>"$FAKE_DOCKER_DIR/docker.log"; printf 'daten\n-- ${PG_ENDE}\n'`

/** @param {string} log @param {string} marke */
const vorUp = (log, marke) => {
  const m = log.indexOf(marke)
  const u = log.indexOf('compose up')
  return m >= 0 && (u < 0 || m < u)
}

test('anstehende Migration: Dump vor dem Start, auf Vollständigkeit geprüft', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 2', DB_DUMP_CMD: DUMP_OK, DB_DUMP_ENDE: PG_ENDE },
  })
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 0, r.stderr)
  const id = `20261130-120001-${f.head().slice(0, 7)}`
  assert.ok(existsSync(join(f.state, 'app', 'backups', id, 'db.sql.gz')))
  assert.ok(vorUp(f.dockerLog(), 'DUMP'), f.dockerLog())
})

test('Dump ohne Ende-Zeile: Abbruch, kein Start', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 1', DB_DUMP_CMD: 'echo halb', DB_DUMP_ENDE: PG_ENDE },
  })
  f.bauen(f.head())
  const vorher = f.envZeilen()
  const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /unvollständig/)
  assert.doesNotMatch(f.dockerLog(), /compose up/)
  assert.deepEqual(f.envZeilen(), vorher)
  const id = `20261130-120001-${f.head().slice(0, 7)}`
  assert.equal(existsSync(join(f.state, 'app', 'releases', id)), false)
})

test('keine anstehende Migration: kein Dump', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 0', DB_DUMP_CMD: DUMP_OK, DB_DUMP_ENDE: PG_ENDE },
  })
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(existsSync(join(f.state, 'app', 'backups')), false)
  assert.doesNotMatch(f.dockerLog(), /DUMP/)
})

test('MIGRATIONS_CMD leer: Dump vorsichtshalber immer', async () => {
  const f = await neu({ conf: { DB_DUMP_CMD: DUMP_OK, DB_DUMP_ENDE: PG_ENDE } })
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(f.dockerLog(), /DUMP/)
})

test('MIGRATIONS_CMD sieht DEPLOY_REF des neuen Image', async () => {
  const f = await neu({ conf: { MIGRATIONS_CMD: 'echo "$DEPLOY_REF" > ref; echo 0' } })
  const d = f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readFileSync(join(f.stack, 'ref'), 'utf8').trim(), `${f.image}@${d}`)
})
