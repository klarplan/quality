// Tests der Deploy-Bibliothek, Profil «Image». Alle Läufe gehen gegen einen
// lokalen Stack-Ordner (ZIEL=lokal) mit einem Fake-docker. Keine Box, kein SSH.
import assert from 'node:assert/strict'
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
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  DEPLOY_IMAGE_SH,
  fixtureImage,
  gzipWache,
  nfsWache,
  tailWache,
} from './deploy-test-hilfe.mjs'
import { paralleleTests } from './test-parallel.mjs'

// Jeder Test hat eigene Ordner und einen eigenen Port. Die Läufe warten vor allem
// auf Prozessstarts und Platte. 8 war am mini schneller als 4 und 6 (26.12.2026).
const { test, nachTest } = paralleleTests(8)

/** @param {import('./deploy-test-hilfe.mjs').ImageFixtureOptionen} [opt] */
async function neu(opt) {
  const f = await fixtureImage(opt)
  nachTest(f.close)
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
  const sha = await f.commit({ Dockerfile: 'FROM scratch\n# v2\n' }, { push: false })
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
  await f.commit({ 'docker-compose.yml': 'services: { anders: {} }\n' })
  f.bauen(f.head())
  const r = await f.run(['check', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Compose-Datei/)
})

test('Compose-Datei gleich wie auf der Box: check grün', async () => {
  const f = await neu({ conf: { COMPOSE_LOKAL: 'docker-compose.yml' } })
  await f.commit({ 'docker-compose.yml': 'services: {}\n' })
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
  assert.match(f.dockerLog(), /^compose up -d --no-deps web worker$/m)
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
  // B_DIGEST gehört zum zweiten Image im Stack und bleibt stehen.
  writeFileSync(join(f.stack, '.env'), `ANDERE=bleibt\nB_DIGEST=${f.v0b}\n`)
  const d = f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(f.envZeilen(), ['ANDERE=bleibt', `B_DIGEST=${f.v0b}`, `APP_DIGEST=${d}`])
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
    await f.commit({ Dockerfile: `FROM scratch\n# v${i + 1}\n` })
    f.bauen(f.head())
    const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: `20991130-12000${i}` })
    assert.equal(r.code, 0, r.stderr)
  }
  const ids = readdirSync(join(f.state, 'app', 'releases')).sort()
  assert.equal(ids.length, 2, ids.join(' '))
  assert.match(ids[1] ?? '', /^20991130-120003-/)
})

// ---------- Alte Images auf der Box ----------
// Befund adboard 30.11.2026: Die Box zieht per Digest. Alte Images bleiben ohne Tag
// liegen, pro Deploy rund 120 MB.

/** @param {Awaited<ReturnType<typeof neu>>} f @param {number} n @param {Record<string, string>} [env] */
async function deploysNacheinander(f, n, env = {}) {
  /** @type {string[]} */
  const digests = []
  for (let i = 1; i <= n; i++) {
    await f.commit({ Dockerfile: `FROM scratch\n# v${i + 1}\n` })
    digests.push(f.bauen(f.head()))
    const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: `20991130-12000${i}`, ...env })
    assert.equal(r.code, 0, r.stderr)
    if (i === n) return { digests, letzter: r }
  }
  throw new Error('n muss mindestens 1 sein')
}

test('IMAGES_AUFRAEUMEN=1: Images ausserhalb von KEEP_RELEASES sind weg', async () => {
  const f = await neu({ conf: { KEEP_RELEASES: '2', IMAGES_AUFRAEUMEN: '1' } })
  const { digests } = await deploysNacheinander(f, 3)
  const app = f.lokaleImages().filter((n) => n.startsWith(`${f.image}@`))
  assert.deepEqual(app.sort(), [`${f.image}@${digests[1]}`, `${f.image}@${digests[2]}`].sort())
  assert.ok(!f.lokaleImages().some((n) => n.includes(f.v0)), 'v0 ist weg')
})

test('IMAGES_AUFRAEUMEN=1: fremde Images bleiben', async () => {
  const f = await neu({ conf: { KEEP_RELEASES: '2', IMAGES_AUFRAEUMEN: '1' } })
  await deploysNacheinander(f, 3)
  const namen = f.lokaleImages()
  assert.ok(namen.includes('postgres:16'), namen.join(' '))
  assert.ok(namen.includes(`${f.imageB}@${f.v0b}`), namen.join(' '))
})

test('ohne IMAGES_AUFRAEUMEN: Standard räumt auf', async () => {
  const f = await neu({ conf: { KEEP_RELEASES: '2' } })
  await deploysNacheinander(f, 3)
  assert.match(f.dockerLog(), /^rmi /m)
  assert.ok(!f.lokaleImages().includes(`${f.image}@${f.v0}`))
})

test('IMAGES_AUFRAEUMEN=0: kein docker rmi', async () => {
  const f = await neu({ conf: { KEEP_RELEASES: '2', IMAGES_AUFRAEUMEN: '0' } })
  await deploysNacheinander(f, 3)
  assert.doesNotMatch(f.dockerLog(), /^rmi /m)
  assert.ok(f.lokaleImages().includes(`${f.image}@${f.v0}`))
})

test('IMAGES_AUFRAEUMEN=1: rmi scheitert, Deploy bleibt grün mit Warnung', async () => {
  const f = await neu({ conf: { KEEP_RELEASES: '2', IMAGES_AUFRAEUMEN: '1' } })
  writeFileSync(join(f.tmp, 'rmi-rot'), '')
  const { letzter } = await deploysNacheinander(f, 3)
  assert.match(letzter.stderr, /WARNUNG: .*Images/)
  assert.match(f.dockerLog(), /^rmi /m)
})

// Befund adboard 5.12.2026: Im containerd-Store (Docker 29) nimmt der Tag das ganze Image mit.
// Der Digest-Name meldet danach «No such image». Das Image ist trotzdem weg.
test('IMAGES_AUFRAEUMEN=1 im containerd-Store: zählt die Löschung, keine Warnung', async () => {
  const f = await neu({ conf: { KEEP_RELEASES: '2', IMAGES_AUFRAEUMEN: '1' } })
  writeFileSync(join(f.tmp, 'containerd'), '')
  const { letzter } = await deploysNacheinander(f, 3)
  assert.ok(!f.lokaleImages().some((n) => n.includes(f.v0)), 'v0 ist weg')
  assert.doesNotMatch(letzter.stderr, /nicht gelöscht|nicht vollständig/)
  assert.match(letzter.stdout + letzter.stderr, /1 alte Images von \S+ gelöscht/)
  assert.match(f.dockerLog(), new RegExp(`^rmi ${f.image}:v0$`, 'm'))
})

test('IMAGES_AUFRAEUMEN=1: Image mit fremdem Namen bleibt, keine Warnung', async () => {
  const f = await neu({ conf: { KEEP_RELEASES: '2', IMAGES_AUFRAEUMEN: '1' } })
  const id = createHash('sha256').update(`id:${f.v0}`).digest('hex')
  writeFileSync(join(f.tmp, 'lokal', id), `${f.image}:v0\n${f.image}@${f.v0}\nfremd/repo:x\n`)
  const { letzter } = await deploysNacheinander(f, 3)
  assert.ok(f.lokaleImages().includes('fremd/repo:x'), f.lokaleImages().join(' '))
  assert.ok(!f.lokaleImages().some((n) => n.startsWith(`${f.image}`) && n.includes(f.v0)))
  assert.doesNotMatch(letzter.stderr, /nicht gelöscht|nicht vollständig/)
})

test('IMAGES_AUFRAEUMEN mit anderem Wert als 0 oder 1 bricht ab', async () => {
  const f = await neu({ conf: { IMAGES_AUFRAEUMEN: 'ja' } })
  f.bauen(f.head())
  const r = await f.run(['check', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /IMAGES_AUFRAEUMEN/)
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

// Befund mautic_birlingo 01.12.2026: Mit umask 0002 war der Dump für die Gruppe lesbar.
test('umask 0002: Dump nur für den Deploy-Benutzer', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 2', DB_DUMP_CMD: DUMP_OK, DB_DUMP_ENDE: PG_ENDE },
  })
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261201-120001' }, { umask: '0002' })
  assert.equal(r.code, 0, r.stderr)
  const id = `20261201-120001-${f.head().slice(0, 7)}`
  /** @param {string} p */
  const modus = (p) => (statSync(p).mode & 0o777).toString(8)
  const backups = join(f.state, 'app', 'backups')
  assert.equal(modus(backups), '700')
  assert.equal(modus(join(backups, id)), '700')
  assert.equal(modus(join(backups, id, 'db.sql.gz')), '600')
  assert.equal(modus(join(backups, id, 'live')), '600')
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

// Befund adboard 30.11.2026: pg_dump 16.14 schreibt nach der Marke noch «--», eine
// Leerzeile, «\unrestrict <schlüssel>» und eine Leerzeile. Die letzte Zeile ist leer.
const PG_16_14_ENDE = `--\n-- ${PG_ENDE}\n--\n\n\\unrestrict Zq3xV9kTn2bWm4Yp7Lr1Hs8Dc5Fg6Jh0\n\n`

test('pg_dump 16.14: Ende mit \\unrestrict gilt als vollständig', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 1', DB_DUMP_CMD: 'cat dump.sql', DB_DUMP_ENDE: PG_ENDE },
  })
  writeFileSync(join(f.stack, 'dump.sql'), `COPY t FROM stdin;\n\\.\n\n${PG_16_14_ENDE}`)
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261201-120001' })
  assert.equal(r.code, 0, r.stderr)
  const id = `20261201-120001-${f.head().slice(0, 7)}`
  assert.ok(existsSync(join(f.state, 'app', 'backups', id, 'db.sql.gz')))
})

// Befund Deploy-Logs 15.12.2026: rm scheiterte auf NFS am offenen remote.sh.
test('Werkzeug-Verzeichnis ist nach dem Deploy weg, auch wenn rm offene Dateien ablehnt (NFS)', async () => {
  const f = await neu()
  f.bauen(f.head())
  const path = `${nfsWache(f.tmp)}:${join(f.tmp, 'fake-bin')}:${process.env.PATH ?? ''}`
  const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261201-120001', PATH: path })
  assert.equal(r.code, 0, r.stderr)
  assert.doesNotMatch(r.stderr, /Directory not empty/)
  assert.deepEqual(readdirSync(join(f.state, 'lauf')), [])
})

test('Prüfung entpackt den Dump nicht', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 1', DB_DUMP_CMD: 'cat dump.sql', DB_DUMP_ENDE: PG_ENDE },
  })
  writeFileSync(join(f.stack, 'dump.sql'), `COPY t FROM stdin;\n\\.\n\n${PG_16_14_ENDE}`)
  f.bauen(f.head())
  const path = `${gzipWache(f.tmp)}:${join(f.tmp, 'fake-bin')}:${process.env.PATH ?? ''}`
  const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261201-120001', PATH: path })
  assert.equal(r.code, 0, r.stderr)
  assert.doesNotMatch(r.stderr, /ENTPACKT/)
  const id = `20261201-120001-${f.head().slice(0, 7)}`
  assert.deepEqual(readdirSync(join(f.state, 'app', 'backups', id)).sort(), ['db.sql.gz', 'live'])
})

// Befund CI 01.12.2026: tail aus uutils (Ubuntu 26.04) hing an der Named Pipe auf stdin.
test('Dump-Prüfung gibt tail die Named Pipe als Pfad, nicht auf stdin', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 1', DB_DUMP_CMD: DUMP_OK, DB_DUMP_ENDE: PG_ENDE },
  })
  f.bauen(f.head())
  const path = `${tailWache(f.tmp)}:${join(f.tmp, 'fake-bin')}:${process.env.PATH ?? ''}`
  const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261201-120001', PATH: path })
  assert.equal(r.code, 0, r.stderr)
  assert.doesNotMatch(r.stderr, /TAIL LIEST PIPE/)
})

test('Dump mit Exit ungleich 0 nach der Marke: Abbruch, kein Start', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 1', DB_DUMP_CMD: `${DUMP_OK}; exit 3`, DB_DUMP_ENDE: PG_ENDE },
  })
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /DB-Dump fehlgeschlagen/)
  assert.doesNotMatch(f.dockerLog(), /compose up/)
})

test('pg_dump 16.14: \\unrestrict ohne Marke bleibt unvollständig', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 1', DB_DUMP_CMD: 'cat dump.sql', DB_DUMP_ENDE: PG_ENDE },
  })
  writeFileSync(join(f.stack, 'dump.sql'), `COPY t FROM stdin;\n--\n\n\\unrestrict abc\n\n`)
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /unvollständig/)
  assert.doesNotMatch(f.dockerLog(), /compose up/)
})

test('Marke in der Mitte zählt nicht: danach noch Daten', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 1', DB_DUMP_CMD: 'cat dump.sql', DB_DUMP_ENDE: PG_ENDE },
  })
  writeFileSync(join(f.stack, 'dump.sql'), `-- ${PG_ENDE}\nINSERT INTO t VALUES (1);\n\n`)
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /unvollständig/)
})

test('DB_DUMP_CMD scheitert nach der Marke: Abbruch', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo 1', DB_DUMP_CMD: 'cat dump.sql; exit 3', DB_DUMP_ENDE: PG_ENDE },
  })
  writeFileSync(join(f.stack, 'dump.sql'), `daten\n${PG_16_14_ENDE}`)
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /DB-Dump fehlgeschlagen/)
  assert.doesNotMatch(f.dockerLog(), /compose up/)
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

// Gegenstück zum Befund im Profil Verzeichnis (01.12.2026): Ein roter MIGRATIONS_CMD
// oder eine Ausgabe ohne Zahl stoppt den Deploy vor dem Umschalten.
for (const [fall, cmd] of Object.entries({
  rot: 'echo "DB nicht erreichbar" >&2; exit 3',
  'ohne Zahl': 'echo keine Ahnung',
})) {
  test(`MIGRATIONS_CMD ${fall}: Abbruch vor dem Umschalten`, async () => {
    const f = await neu({
      conf: { MIGRATIONS_CMD: cmd, MIGRATE_CMD: 'touch migriert', DB_DUMP_CMD: DUMP_OK },
    })
    const vorher = f.envDigest()
    f.bauen(f.head())
    const r = await f.run(['deploy', 'staging'])
    assert.equal(r.code, 1, r.stderr)
    assert.match(r.stderr, /MIGRATIONS_CMD/)
    assert.equal(f.envDigest(), vorher)
    assert.doesNotMatch(f.dockerLog(), /compose up/)
    assert.equal(existsSync(join(f.stack, 'migriert')), false)
  })
}

// ---------- Auto-Rollback, rollback, status ----------

/**
 * Deployt einen neuen Commit und gibt ID und Digest zurück.
 * @param {Awaited<ReturnType<typeof neu>>} f
 * @param {string} ts
 * @param {Record<string, string | undefined>} [env]
 */
async function deployNeu(f, ts, env = {}) {
  await f.commit({ Dockerfile: `FROM scratch\n# ${ts}\n` })
  const digest = f.bauen(f.head())
  const id = `${ts}-${f.head().slice(0, 7)}`
  const r = await f.run(['deploy', 'production'], { DEPLOY_TS: ts, ...env })
  return { id, digest, r }
}

/** @param {Awaited<ReturnType<typeof neu>>} f @param {string} datei */
const lesen = (f, datei) => readFileSync(join(f.state, 'app', datei), 'utf8').trim()

test('Smoke-Test rot: Auto-Rollback auf den vorigen Digest', async () => {
  const f = await neu()
  const a = await deployNeu(f, '20991130-120001')
  assert.equal(a.r.code, 0, a.r.stderr)
  const vorherA = lesen(f, 'vorher')
  await f.commit({ Dockerfile: 'FROM scratch\n# b\n' })
  const dB = f.bauen(f.head())
  f.smokeCode(dB, 500)
  const r = await f.run(['deploy', 'production'], { DEPLOY_TS: '20991130-120002' })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Auto-Rollback/)
  assert.equal(f.envDigest(), a.digest)
  assert.equal(f.container('web'), a.digest)
  assert.equal(lesen(f, 'aktuell'), a.id)
  assert.equal(lesen(f, 'vorher'), vorherA)
})

test('Health rot: Auto-Rollback auf den vorigen Digest', async () => {
  const f = await neu()
  const a = await deployNeu(f, '20991130-120001')
  assert.equal(a.r.code, 0, a.r.stderr)
  await f.commit({ Dockerfile: 'FROM scratch\n# b\n' })
  const dB = f.bauen(f.head())
  f.health(dB, 'unhealthy')
  const r = await f.run(['deploy', 'production'], { DEPLOY_TS: '20991130-120002' })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Auto-Rollback/)
  assert.equal(f.envDigest(), a.digest)
  assert.equal(lesen(f, 'aktuell'), a.id)
  assert.equal(existsSync(join(f.state, 'app', 'umschalten')), false)
  const nachher = await deployNeu(f, '20991130-120003')
  assert.equal(nachher.r.code, 0, nachher.r.stderr)
})

test('erster Deploy: der Stand von Hand wird <ts>-vorher und ist Rollback-Ziel', async () => {
  const f = await neu()
  const a = await deployNeu(f, '20991130-120001')
  assert.equal(a.r.code, 0, a.r.stderr)
  assert.match(lesen(f, 'vorher'), /^\d{8}-\d{6}-vorher$/)
  const r = await f.run(['rollback', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.envDigest(), f.v0)
  assert.equal(f.container('worker'), f.v0)
})

test('rollback ohne ID nimmt den vorigen Digest', async () => {
  const f = await neu()
  const a = await deployNeu(f, '20991130-120001')
  const b = await deployNeu(f, '20991130-120002')
  assert.equal(b.r.code, 0, b.r.stderr)
  const r = await f.run(['rollback', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.envDigest(), a.digest)
  assert.equal(lesen(f, 'aktuell'), a.id)
  assert.equal(lesen(f, 'vorher'), b.id)
})

test('rollback <id> nimmt den benannten Digest', async () => {
  const f = await neu()
  const a = await deployNeu(f, '20991130-120001')
  await deployNeu(f, '20991130-120002')
  await deployNeu(f, '20991130-120003')
  const r = await f.run(['rollback', 'production', a.id])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.envDigest(), a.digest)
})

test('rollback --with-db spielt den Dump von vor dem ablösenden Deploy ein', async () => {
  const f = await neu({
    conf: {
      DB_DUMP_CMD: `cat dbstand; printf -- '-- ${PG_ENDE}\\n'`,
      DB_DUMP_ENDE: PG_ENDE,
      DB_RESTORE_CMD: 'cat > restored',
    },
  })
  writeFileSync(join(f.stack, 'dbstand'), 'stand-0\n')
  const a = await deployNeu(f, '20991130-120001')
  assert.equal(a.r.code, 0, a.r.stderr)
  writeFileSync(join(f.stack, 'dbstand'), 'stand-a\n')
  const b = await deployNeu(f, '20991130-120002')
  assert.equal(b.r.code, 0, b.r.stderr)
  writeFileSync(join(f.stack, 'dbstand'), 'stand-b\n')
  const r = await f.run(['rollback', 'production', a.id, '--with-db'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stderr, /Alle Daten seit dem Deploy gehen verloren/)
  assert.match(readFileSync(join(f.stack, 'restored'), 'utf8'), /^stand-a$/m)
  assert.equal(f.envDigest(), a.digest)
})

test('rollback --with-db ohne Dump nennt den Grund', async () => {
  const f = await neu({
    conf: {
      MIGRATIONS_CMD: 'echo 0',
      DB_DUMP_CMD: DUMP_OK,
      DB_DUMP_ENDE: PG_ENDE,
      DB_RESTORE_CMD: 'cat > restored',
    },
  })
  const a = await deployNeu(f, '20991201-120001')
  assert.equal(a.r.code, 0, a.r.stderr)
  const b = await deployNeu(f, '20991201-120002')
  assert.equal(b.r.code, 0, b.r.stderr)
  const r = await f.run(['rollback', 'production', a.id, '--with-db'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /ohne anstehende Migration/)
  assert.match(r.stderr, /Backup ausserhalb des Deploys/)
  assert.equal(f.envDigest(), b.digest)
  assert.equal(existsSync(join(f.stack, 'restored')), false)
})

test('rollback mit ungültiger ID bricht ab', async () => {
  const f = await neu()
  const r = await f.run(['rollback', 'production', '../../etc'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Form JJJJMMTT/)
})

test('status zeigt laufenden Digest und Releases', async () => {
  const f = await neu()
  const a = await deployNeu(f, '20991130-120001')
  const r = await f.run(['status', 'production'], { GITHUB_ACTIONS: undefined })
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.stdout.includes(a.digest), r.stdout)
  assert.ok(r.stdout.includes(a.id), r.stdout)
  assert.match(r.stdout, /web/)
})

// ---------- Einzelne Funktionen der Runner-Seite ----------

/** @param {string} skript */
function bashImage(skript) {
  const dir = dirname(DEPLOY_IMAGE_SH)
  return spawnSync(
    'bash',
    ['-c', `set -euo pipefail; . "${dir}/remote.sh"; . "${dir}/lib.sh"; ${skript}`],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } },
  )
}

test('SSH-Abbruch im Umschalten löst keinen Auto-Rollback aus', () => {
  const r = bashImage(
    'ziel() { echo "ziel $*"; [ "$1" = umschalten ] && return 255; return 0; }; ID=x; UMGEBUNG=production; umschalten',
  )
  assert.equal(r.status, 1)
  assert.match(r.stderr, /Verbindung/)
  assert.doesNotMatch(r.stdout, /ziel rollback/)
})

test('rotes Umschalten (Code 1 oder 17) löst den Auto-Rollback aus', () => {
  const r = bashImage(
    'ziel() { echo "ziel $*"; [ "$1" = umschalten ] && return 1; return 0; }; smoke() { return 0; }; ID=x; UMGEBUNG=production; umschalten',
  )
  assert.equal(r.status, 1)
  assert.match(r.stdout, /ziel rollback --auto/)
  const r17 = bashImage(
    'ziel() { echo "ziel $*"; [ "$1" = umschalten ] && return 17; return 0; }; smoke() { return 0; }; ID=x; UMGEBUNG=production; umschalten',
  )
  assert.equal(r17.status, 1)
  assert.match(r17.stdout, /ziel rollback --auto/)
})

// ---------- Befunde aus dem Review ----------

test('I1: rollback --with-db auf das laufende Release nach einem Auto-Rollback', async () => {
  const f = await neu({
    conf: {
      DB_DUMP_CMD: `cat dbstand; printf -- '-- ${PG_ENDE}\\n'`,
      DB_DUMP_ENDE: PG_ENDE,
      DB_RESTORE_CMD: 'cat > restored',
    },
  })
  writeFileSync(join(f.stack, 'dbstand'), 'stand-0\n')
  const a = await deployNeu(f, '20991130-120001')
  assert.equal(a.r.code, 0, a.r.stderr)
  writeFileSync(join(f.stack, 'dbstand'), 'stand-a\n')
  await f.commit({ Dockerfile: 'FROM scratch\n# b\n' })
  f.smokeCode(f.bauen(f.head()), 500)
  const b = await f.run(['deploy', 'production'], { DEPLOY_TS: '20991130-120002' })
  assert.equal(b.code, 1, b.stderr)
  assert.equal(lesen(f, 'aktuell'), a.id)
  const r = await f.run(['rollback', 'production', a.id, '--with-db'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(readFileSync(join(f.stack, 'restored'), 'utf8'), /^stand-a$/m)
  assert.equal(f.envDigest(), a.digest)
  assert.notEqual(lesen(f, 'vorher'), a.id)
})

test('I2: abgebrochener Auto-Rollback, danach rollback ohne ID: Ziel ist das alte Release, nicht das rote', async () => {
  const f = await neu()
  const a = await deployNeu(f, '20991130-120001')
  assert.equal(a.r.code, 0, a.r.stderr)
  await f.commit({ Dockerfile: 'FROM scratch\n# b\n' })
  f.smokeCode(f.bauen(f.head()), 500)
  f.health(a.digest, 'unhealthy')
  const b = await f.run(['deploy', 'production'], { DEPLOY_TS: '20991130-120002' })
  assert.equal(b.code, 1, b.stderr)
  assert.ok(existsSync(join(f.state, 'app', 'umschalten')))
  f.health(a.digest, 'healthy')
  const r = await f.run(['rollback', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.envDigest(), a.digest)
})

test('I3: erster Deploy ohne DIGEST_VAR-Zeile, Compose mit ${VAR:?}', async () => {
  const f = await neu()
  // B_DIGEST gehört zum zweiten Image im Stack und bleibt stehen.
  writeFileSync(join(f.stack, '.env'), `ANDERE=bleibt\nB_DIGEST=${f.v0b}\n`)
  const d = f.bauen(f.head())
  const dry = await f.run(['deploy', 'staging', '--dry-run'])
  assert.equal(dry.code, 0, dry.stderr)
  assert.match(dry.stdout, /web worker/)
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.envDigest(), d)
})

test('I5: SSH-Abbruch im Umschalten lässt die Sperre liegen', () => {
  const r = bashImage(
    'ziel() { echo "ziel $*"; [ "$1" = umschalten ] && return 255; return 0; }; ID=x; UMGEBUNG=production; GESPERRT=1; trap aufraeumen EXIT; umschalten',
  )
  assert.equal(r.status, 1)
  assert.doesNotMatch(r.stdout, /ziel freigeben/)
  assert.match(r.stderr, /Sperre bleibt/)
})

// ---------- DEPLOY_CONF: mehrere Images aus einem Repo ----------

const B = { DEPLOY_CONF: 'deploy/b.conf' }

/** Zustand von Image app: .env-Zeile, Container und Zustandsordner. @param {any} f */
const zustandA = (f) => ({
  digest: f.envDigest(),
  web: f.container('web'),
  worker: f.container('worker'),
  ordner: existsSync(join(f.state, 'app')) ? readdirSync(join(f.state, 'app')).sort() : [],
})

test('DEPLOY_CONF=deploy/b.conf: deploy ändert nur Image b', async () => {
  const f = await neu()
  const db = f.bauen(f.head(), { image: 'b' })
  const vorher = zustandA(f)
  const r = await f.run(['deploy', 'staging'], { ...B, DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.envDigestVon('B_DIGEST'), db)
  assert.equal(f.container('b-web'), db)
  assert.match(f.dockerLog(), /^compose up -d --no-deps b-web$/m)
  assert.deepEqual(zustandA(f), vorher)
  const id = `20261130-120001-${f.head().slice(0, 7)}`
  assert.equal(manifest(join(f.state, 'b', 'releases', id)).image, f.imageB)
})

test('DEPLOY_CONF mit ./ am Anfang gilt wie ohne', async () => {
  const f = await neu()
  const db = f.bauen(f.head(), { image: 'b' })
  const r = await f.run(['deploy', 'staging'], { DEPLOY_CONF: './deploy/b.conf' })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.envDigestVon('B_DIGEST'), db)
})

test('deploy app, dann deploy b: getrennte Release-Ordner im selben Stack', async () => {
  const f = await neu()
  const da = f.bauen(f.head())
  const db = f.bauen(f.head(), { image: 'b' })
  const ra = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261130-120001' })
  assert.equal(ra.code, 0, ra.stderr)
  const rb = await f.run(['deploy', 'staging'], { ...B, DEPLOY_TS: '20261130-120002' })
  assert.equal(rb.code, 0, rb.stderr)
  assert.equal(f.envDigest(), da)
  assert.equal(f.envDigestVon('B_DIGEST'), db)
  const kurz = f.head().slice(0, 7)
  assert.ok(existsSync(join(f.state, 'app', 'releases', `20261130-120001-${kurz}`)))
  assert.ok(existsSync(join(f.state, 'b', 'releases', `20261130-120002-${kurz}`)))
  assert.equal(existsSync(join(f.state, 'b', 'releases', `20261130-120001-${kurz}`)), false)
})

test('rollback mit DEPLOY_CONF ändert Image app nicht', async () => {
  const f = await neu()
  f.bauen(f.head(), { image: 'b' })
  const r1 = await f.run(['deploy', 'production'], { ...B, DEPLOY_TS: '20991130-120001' })
  assert.equal(r1.code, 0, r1.stderr)
  const erstes = f.envDigestVon('B_DIGEST')
  const sha = await f.commit({ Dockerfile: 'FROM scratch\n# b2\n' })
  f.bauen(sha, { image: 'b' })
  const r2 = await f.run(['deploy', 'production'], { ...B, DEPLOY_TS: '20991130-120002' })
  assert.equal(r2.code, 0, r2.stderr)
  const vorher = zustandA(f)
  const r = await f.run(['rollback', 'production'], B)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.envDigestVon('B_DIGEST'), erstes)
  assert.equal(f.container('b-web'), erstes)
  assert.deepEqual(zustandA(f), vorher)
})

for (const [fall, wert] of [
  ['absoluter Pfad', '/etc/deploy.conf'],
  ['Segment ..', 'deploy/../deploy.conf'],
  ['nur ..', '..'],
  ['fehlende Datei', 'deploy/fehlt.conf'],
]) {
  test(`DEPLOY_CONF ${fall} → Exit 2`, async () => {
    const f = await neu()
    f.bauen(f.head())
    const vorher = f.envZeilen()
    const r = await f.run(['check', 'staging'], { DEPLOY_CONF: wert })
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /DEPLOY_CONF/)
    assert.deepEqual(f.envZeilen(), vorher)
  })
}

test('leere DEPLOY_CONF gilt als deploy.conf', async () => {
  const f = await neu()
  const d = f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'], { DEPLOY_CONF: '' })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.envDigest(), d)
})

test('production mit DEPLOY_CONF setzt den Git-Tag deploy/production/b/<id>', async () => {
  const f = await neu()
  f.bauen(f.head(), { image: 'b' })
  const r = await f.run(['deploy', 'production'], { ...B, DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 0, r.stderr)
  const tags = f.git(['ls-remote', '--tags', 'origin'])
  assert.match(
    tags,
    new RegExp(`refs/tags/deploy/production/b/20261130-120001-${f.head().slice(0, 7)}`),
  )
})

test('DEPLOY_CONF=deploy.conf setzt den Tag ohne Dienstnamen', async () => {
  const f = await neu()
  f.bauen(f.head())
  const r = await f.run(['deploy', 'production'], {
    DEPLOY_CONF: 'deploy.conf',
    DEPLOY_TS: '20261130-120001',
  })
  assert.equal(r.code, 0, r.stderr)
  const tags = f.git(['ls-remote', '--tags', 'origin'])
  assert.match(
    tags,
    new RegExp(`refs/tags/deploy/production/20261130-120001-${f.head().slice(0, 7)}`),
  )
})

// ---------- TAG_ZIEL: Prod-Tag nennt das Ziel ----------
// Befund mcp-servers 11.12.2026: Ein Image geht auf zwei Boxen. Ohne TAG_ZIEL
// zeigt der Tag nicht, auf welche Box ein Deploy ging.

test('TAG_ZIEL mit DEPLOY_CONF setzt den Tag deploy/production/<ziel>/b/<id>', async () => {
  const f = await neu({ conf: { TAG_ZIEL: 'klarplan' } })
  f.bauen(f.head(), { image: 'b' })
  const r = await f.run(['deploy', 'production'], { ...B, DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 0, r.stderr)
  const tags = f.git(['ls-remote', '--tags', 'origin'])
  assert.match(
    tags,
    new RegExp(
      `refs/tags/deploy/production/klarplan/b/20261130-120001-${f.head().slice(0, 7)}$`,
      'm',
    ),
  )
})

test('TAG_ZIEL ohne DEPLOY_CONF setzt den Tag deploy/production/<ziel>/<id>', async () => {
  const f = await neu({ conf: { TAG_ZIEL: 'klarplan' } })
  f.bauen(f.head())
  const r = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 0, r.stderr)
  const tags = f.git(['ls-remote', '--tags', 'origin'])
  assert.match(
    tags,
    new RegExp(
      `refs/tags/deploy/production/klarplan/20261130-120001-${f.head().slice(0, 7)}$`,
      'm',
    ),
  )
})

test('leeres TAG_ZIEL lässt den Tag wie ohne Schlüssel', async () => {
  const f = await neu({ conf: { TAG_ZIEL: '' } })
  f.bauen(f.head(), { image: 'b' })
  const r = await f.run(['deploy', 'production'], { ...B, DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 0, r.stderr)
  const tags = f.git(['ls-remote', '--tags', 'origin'])
  assert.match(
    tags,
    new RegExp(`refs/tags/deploy/production/b/20261130-120001-${f.head().slice(0, 7)}$`, 'm'),
  )
})

/** @type {[string, string][]} */
const UNGUELTIGE_TAG_ZIELE = [
  ['Schrägstrich', 'klarplan/box'],
  ['Leerzeichen', 'klar plan'],
  ['Grossbuchstabe', 'Klarplan'],
  ['Punkt', 'klar..plan'],
]
for (const [fall, wert] of UNGUELTIGE_TAG_ZIELE) {
  test(`TAG_ZIEL mit ${fall} bricht vor dem Deploy ab`, async () => {
    const f = await neu({ conf: { TAG_ZIEL: wert } })
    const d = f.bauen(f.head(), { image: 'b' })
    const vorher = f.envZeilen()
    const r = await f.run(['deploy', 'production'], { ...B, DEPLOY_TS: '20261130-120001' })
    assert.equal(r.code, 1, r.stderr)
    assert.match(r.stderr, /TAG_ZIEL/)
    assert.deepEqual(f.envZeilen(), vorher)
    assert.doesNotMatch(f.envZeilen().join('\n'), new RegExp(d.slice(7)))
    assert.doesNotMatch(f.git(['ls-remote', '--tags', 'origin']), /deploy\/production/)
  })
}

// ---------- hook: Startdateien von bash unter ssh ----------

const ZIEL_SH = new URL('../deploy/gemeinsam/ziel.sh', import.meta.url).pathname
const DEPLOY_DIR = new URL('../deploy/', import.meta.url).pathname

// Unter sshd liest bash -c die ~/.bashrc, wenn SSH_CLIENT gesetzt ist und SHLVL < 2.
// Mit -u bricht dann Ubuntus Zeile `[ -z "$PS1" ] && return` (lightsail-box, 30.11.2026).
// SHLVL=-5 setzt bash auf 0 zurück; so läuft der Hook mit SHLVL 1 wie auf der Box.
test('hook liest weder ~/.bashrc noch BASH_ENV', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'deploy-hook-'))
  nachTest(() => rmSync(tmp, { recursive: true, force: true }))
  writeFileSync(join(tmp, '.bashrc'), '[ -z "$PS1" ] && return\n')
  writeFileSync(join(tmp, 'env.sh'), ': "$UNGESETZT"\n')
  const r = spawnSync(
    'bash',
    ['-c', 'source "$1"; BASIS=b UMGEBUNG=u; X="echo lief"; hook X "$2"', 'probe', ZIEL_SH, tmp],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: tmp,
        SSH_CLIENT: 'runner 50000 22',
        SHLVL: '-5',
        BASH_ENV: join(tmp, 'env.sh'),
      },
    },
  )
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'lief\n')
  assert.doesNotMatch(r.stderr, /unbound variable/)
})

test('Ziel-Skripte starten bash -c nur über hook_bash', () => {
  for (const datei of ['gemeinsam/ziel.sh', 'image/remote.sh', 'verzeichnis/remote.sh']) {
    const text = readFileSync(join(DEPLOY_DIR, datei), 'utf8')
    const treffer = text
      .split('\n')
      .filter((z) => !z.trimStart().startsWith('#'))
      .filter((z) => /\bbash\b[^#]*\s-c\b/.test(z) && !z.includes('--norc --noprofile'))
    assert.deepEqual(treffer, [], datei)
  }
})

// ---------- Abhängige Dienste (depends_on) ----------
// Im Fixture hängen web und worker per depends_on an db. Der Fake-docker erstellt
// eine Abhängigkeit bei jedem up ohne --no-deps neu, als wiche ihre Konfiguration ab.
// So fiel MySQL im connector-stack am 13.10.2026 rund 20 Sekunden aus.

test('deploy erstellt die DB, an der das Image hängt, nicht neu', async () => {
  const f = await neu()
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.erstellt('db'), 0, f.dockerLog())
  assert.equal(f.erstellt('web'), 1)
})

test('rollback und Auto-Rollback erstellen die DB nicht neu', async () => {
  const f = await neu()
  const a = await deployNeu(f, '20991130-120001')
  assert.equal(a.r.code, 0, a.r.stderr)
  await f.commit({ Dockerfile: 'FROM scratch\n# b\n' })
  f.health(f.bauen(f.head()), 'unhealthy')
  const auto = await f.run(['deploy', 'production'], { DEPLOY_TS: '20991130-120002' })
  assert.equal(auto.code, 1, auto.stderr)
  assert.match(auto.stderr, /Auto-Rollback/)
  const r = await f.run(['rollback', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.erstellt('db'), 0, f.dockerLog())
})

test('gestoppte DB: deploy startet sie vor den Diensten des Image', async () => {
  const f = await neu()
  f.stoppen('db')
  f.bauen(f.head())
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.container('db'), 'ohne-digest')
  assert.equal(f.erstellt('db'), 1)
})

// ---------- Fremde Docker-Läufe auf der Box ----------
// Parallele docker pull lösen auf der Box einen containerd-Race aus. Die Sperre
// gilt nur je Stack. Darum wartet die Box-Seite vor Pull, Start und Rollback.

const KURZ = { DOCKER_WARTEN_MAX: '2', DOCKER_WARTEN_INTERVALL: '1' }

test('fremder docker pull: deploy wartet begrenzt und ändert nichts', async () => {
  const f = await neu({ conf: KURZ })
  f.bauen(f.head())
  f.fremd('4711 docker pull ghcr.io/example/anderes:1')
  const vorher = f.envZeilen()
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /fremder Docker-Lauf/)
  assert.match(r.stderr, /4711 docker pull ghcr\.io\/example\/anderes:1/)
  assert.doesNotMatch(f.dockerLog(), /pull/)
  assert.deepEqual(f.envZeilen(), vorher)
  assert.equal(existsSync(join(f.state, 'lock')), false)
})

test('fremder Lauf endet während des Wartens: deploy grün', async () => {
  const f = await neu({ conf: { DOCKER_WARTEN_MAX: '20', DOCKER_WARTEN_INTERVALL: '1' } })
  const d = f.bauen(f.head())
  f.fremd('4711 docker compose -f /srv/b/docker-compose.yml pull', { rest: 2 })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout + r.stderr, /warte auf fremden Docker-Lauf/)
  assert.equal(f.envDigest(), d)
})

test('docker compose exec (pg_dump) ist kein Grund zu warten', async () => {
  const f = await neu({ conf: KURZ })
  const d = f.bauen(f.head())
  f.fremd('99 docker compose exec -T db pg_dump -U app\n100 docker compose logs -f web')
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.doesNotMatch(r.stdout + r.stderr, /warte auf fremden/)
  assert.equal(f.envDigest(), d)
})

test('fremder Lauf vor dem Umschalten: kein Start, kein Auto-Rollback', async () => {
  const f = await neu({ conf: KURZ })
  f.bauen(f.head())
  // artefakt und stage sehen nichts, ab dem Umschalten läuft ein fremder Pull.
  f.fremd('4711 docker pull ghcr.io/example/anderes:1', { ab: 2 })
  const vorher = f.envZeilen()
  const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: '20261130-120001' })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /fremder Docker-Lauf/)
  assert.doesNotMatch(r.stdout + r.stderr, /Auto-Rollback/)
  assert.doesNotMatch(f.dockerLog(), /compose up/)
  assert.deepEqual(f.envZeilen(), vorher)
  assert.equal(existsSync(join(f.state, 'app', 'umschalten')), false)
  const releases = join(f.state, 'app', 'releases')
  const ids = existsSync(releases) ? readdirSync(releases) : []
  assert.ok(!ids.some((n) => n.startsWith('20261130-120001-')), ids.join(' '))
  assert.equal(existsSync(join(f.state, 'lock')), false)
})

test('rollback wartet auf fremden Lauf und ändert nichts', async () => {
  const f = await neu({ conf: KURZ })
  await deployNeu(f, '20991130-120001')
  const b = await deployNeu(f, '20991130-120002')
  assert.equal(b.r.code, 0, b.r.stderr)
  f.fremd('4711 docker compose up -d mcp')
  const r = await f.run(['rollback', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /fremder Docker-Lauf/)
  assert.equal(f.envDigest(), b.digest)
  assert.equal(existsSync(join(f.state, 'app', 'umschalten')), false)
})

test('DOCKER_WARTEN_MAX=0 schaltet das Warten ab', async () => {
  const f = await neu({ conf: { DOCKER_WARTEN_MAX: '0' } })
  const d = f.bauen(f.head())
  f.fremd('4711 docker pull ghcr.io/example/anderes:1')
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.pgrepLog(), '')
  assert.equal(f.envDigest(), d)
})

test('docker_fremd_lauf erkennt ziehende und startende Docker-Befehle', () => {
  const dir = dirname(DEPLOY_IMAGE_SH)
  /** @type {Array<[string, boolean]>} */
  const faelle = [
    ['docker pull ghcr.io/a/b:1', true],
    ['/usr/bin/docker pull -q ghcr.io/a/b:1', true],
    ['docker build -t x .', true],
    ['docker buildx build .', true],
    ['docker image pull x', true],
    ['docker compose pull', true],
    ['docker compose -f a.yml --env-file .env pull web', true],
    ['docker compose -p mcp up -d', true],
    ['docker compose up -d --no-deps web', true],
    ['docker compose create web', true],
    ['docker compose build', true],
    ['docker-compose up -d', true],
    ['bash -c docker compose pull', true],
    ['docker compose exec -T db pg_dump -U app', false],
    ['docker compose exec db psql -c select', false],
    ['docker compose logs -f web', false],
    ['docker compose ps -q web', false],
    ['docker inspect abc', false],
    ['docker exec x pull', false],
    ['/usr/bin/dockerd -H fd://', false],
    ['containerd --config x', false],
    ['grep docker pull', false],
  ]
  for (const [zeile, soll] of faelle) {
    const r = spawnSync(
      'bash',
      ['-c', `. "${dir}/remote.sh"; docker_fremd_lauf "$1"`, '_', zeile],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } },
    )
    assert.equal(r.status === 0, soll, `${zeile}: ${r.stderr}`)
  }
})
