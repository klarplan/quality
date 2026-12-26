// Tests der Deploy-Bibliothek, Profil «Verzeichnis». Alle Läufe gehen gegen
// ein lokales Zielverzeichnis (ZIEL=lokal), ohne SSH.
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { DEPLOY_SH, fixture, gzipWache, nfsWache, tailWache } from './deploy-test-hilfe.mjs'
import { paralleleTests } from './test-parallel.mjs'

// Jeder Test hat eigene Ordner und einen eigenen Port. Die Läufe warten vor allem
// auf Prozessstarts und Platte. 8 war am mini schneller als 4 und 6 (26.12.2026).
const { test, nachTest } = paralleleTests(8)

/** @param {import('./deploy-test-hilfe.mjs').FixtureOptionen} [opt] */
async function neu(opt) {
  const f = await fixture(opt)
  nachTest(f.close)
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
  await f.commit({ 'index.html': 'nicht gepusht\n' }, { push: false })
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

// ---------- Build, Stage, Umschalten, Protokoll ----------

/**
 * Liest das RELEASE-Manifest der laufenden Instanz.
 * @param {string} live
 * @returns {Record<string, string>}
 */
function manifest(live) {
  /** @type {Record<string, string>} */
  const m = {}
  for (const zeile of readFileSync(join(live, 'RELEASE'), 'utf8').split('\n')) {
    const i = zeile.indexOf('=')
    if (i > 0) m[zeile.slice(0, i)] = zeile.slice(i + 1)
  }
  return m
}

for (const umschalten of /** @type {const} */ (['mv', 'symlink'])) {
  test(`deploy tauscht das Release (${umschalten})`, async () => {
    const f = await neu({ umschalten })
    await f.commit({ '.gitignore': 'geheim.txt\n' })
    writeFileSync(join(f.repo, 'geheim.txt'), 'nur lokal\n')
    const r1 = await f.run(['deploy', 'production'])
    assert.equal(r1.code, 0, r1.stderr)
    const sha = await f.commit({ 'index.html': 'v2\n' })
    const r2 = await f.run(['deploy', 'production'])
    assert.equal(r2.code, 0, r2.stderr)
    assert.equal(readFileSync(join(f.live, 'index.html'), 'utf8'), 'v2\n')
    const m = manifest(f.live)
    assert.equal(m.commit, sha)
    assert.equal(m.umgebung, 'production')
    assert.match(m.release ?? '', new RegExp(`^\\d{8}-\\d{6}-${sha.slice(0, 7)}$`))
    assert.equal(existsSync(join(f.live, 'geheim.txt')), false)
  })

  test(`KEEP_RELEASES: nach 7 Deploys liegen 5 Releases (${umschalten})`, async () => {
    const f = await neu({ umschalten })
    for (let i = 1; i <= 7; i++) {
      await f.commit({ 'index.html': `v${i + 1}\n` })
      const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: `20261130-12000${i}` })
      assert.equal(r.code, 0, r.stderr)
    }
    const inaktiv = readdirSync(join(f.basis, 'releases')).length
    assert.equal(umschalten === 'symlink' ? inaktiv : inaktiv + 1, 5)
    assert.equal(readFileSync(join(f.live, 'index.html'), 'utf8'), 'v8\n')
  })

  // Befund calcup 30.11.2026: mktemp -d legt den Export mit 0700 an, rsync -p
  // übertrug den Modus. Der Webserver konnte die Instanz nicht durchqueren.
  test(`Release-Verzeichnis hat 0755 (${umschalten})`, async () => {
    const f = await neu({ umschalten })
    const r = await f.run(['deploy', 'staging'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal((statSync(f.live).mode & 0o777).toString(8), '755')
    if (umschalten === 'symlink') {
      const id = manifest(f.live).release ?? ''
      const release = join(f.basis, 'releases', id)
      assert.equal((statSync(release).mode & 0o777).toString(8), '755')
    }
  })
}

// Befund mautic_birlingo 01.12.2026: Mit umask 0002 lagen Dumps mit 0664 und
// backups/ mit 2775 auf dem Server. www-data las alle Kundendaten.
/** @param {string} p */
const modus = (p) => (statSync(p).mode & 0o777).toString(8)

const DUMP_OK = 'printf "daten\\n-- Dump completed\\n"'

for (const umschalten of /** @type {const} */ (['mv', 'symlink'])) {
  test(`umask 0002: Dump und Zustand nur für den Deploy-Benutzer (${umschalten})`, async () => {
    const f = await neu({ umschalten, conf: { DB_DUMP_CMD: DUMP_OK } })
    const r = await f.run(
      ['deploy', 'production'],
      { DEPLOY_TS: '20261201-120001' },
      { umask: '0002' },
    )
    assert.equal(r.code, 0, r.stderr)
    const ids = readdirSync(join(f.basis, 'backups'))
    assert.equal(ids.length, 1)
    const dir = join(f.basis, 'backups', ids[0] ?? '')
    assert.equal(modus(join(f.basis, 'backups')), '700')
    assert.equal(modus(dir), '700')
    assert.equal(modus(join(dir, 'db.sql.gz')), '600')
    assert.equal(modus(join(dir, 'live')), '600')
    assert.equal(modus(join(f.basis, '.deploy')), '700')
    for (const d of ['releases', 'shared']) {
      assert.equal(statSync(join(f.basis, d)).mode & 0o022, 0, `${d}: ${modus(join(f.basis, d))}`)
    }
  })
}

test('umask 0002: der nächste Deploy zieht offene Rechte nach', async () => {
  const f = await neu({ conf: { DB_DUMP_CMD: DUMP_OK } })
  const r1 = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
  assert.equal(r1.code, 0, r1.stderr)
  for (const d of ['backups', 'releases', 'shared', '.deploy']) {
    chmodSync(join(f.basis, d), 0o775)
  }
  await f.commit({ 'index.html': 'v2\n' })
  const r2 = await f.run(
    ['deploy', 'production'],
    { DEPLOY_TS: '20261201-120002' },
    { umask: '0002' },
  )
  assert.equal(r2.code, 0, r2.stderr)
  assert.equal(modus(join(f.basis, 'backups')), '700')
  assert.equal(modus(join(f.basis, '.deploy')), '700')
  assert.equal(modus(join(f.basis, 'releases')), '755')
  assert.equal(modus(join(f.basis, 'shared')), '755')
})

test('production setzt Tag deploy/production/<id> im origin', async () => {
  const f = await neu()
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 0, r.stderr)
  const id = manifest(f.live).release
  const tags = f.git(['ls-remote', '--tags', 'origin'])
  assert.match(tags, new RegExp(`refs/tags/deploy/production/${id}$`, 'm'))
})

test('staging setzt keinen Tag', async () => {
  const f = await neu()
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(f.git(['ls-remote', '--tags', 'origin']), '')
})

test('BUILD_LOKAL läuft im Export, BUILD_ZIEL im Stage', async () => {
  const f = await neu({
    conf: { BUILD_LOKAL: 'echo lokal > build-lokal.txt', BUILD_ZIEL: 'echo ziel > build-ziel.txt' },
  })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readFileSync(join(f.live, 'build-lokal.txt'), 'utf8'), 'lokal\n')
  assert.equal(readFileSync(join(f.live, 'build-ziel.txt'), 'utf8'), 'ziel\n')
  assert.equal(existsSync(join(f.repo, 'build-lokal.txt')), false)
})

// Befund deploy-runner 30.11.2026: /tmp ist auf der VM ein tmpfs im RAM.
// npm ci und webpack im Export unter /tmp füllten 551 MB RAM, dann kam der OOM.
// Auf einem GitHub-Runner liegt der Export darum unter RUNNER_TEMP auf der Platte.
test('BUILD_LOKAL läuft unter RUNNER_TEMP, wenn gesetzt', async () => {
  const f = await neu({ conf: { BUILD_LOKAL: 'pwd > export-ort.txt' } })
  const runnerTemp = join(f.tmp, 'runner-temp')
  mkdirSync(runnerTemp)
  const r = await f.run(['deploy', 'staging'], { RUNNER_TEMP: runnerTemp })
  assert.equal(r.code, 0, r.stderr)
  const ort = readFileSync(join(f.live, 'export-ort.txt'), 'utf8').trim()
  assert.equal(dirname(ort), runnerTemp)
})

test('SHARED_PATHS zeigen nach shared/ und überleben den Tausch', async () => {
  const f = await neu({ conf: { SHARED_PATHS: 'storage/ .env' } })
  const r1 = await f.run(['deploy', 'staging'])
  assert.equal(r1.code, 0, r1.stderr)
  writeFileSync(join(f.live, 'storage', 'upload.txt'), 'bleibt\n')
  await f.commit({ 'index.html': 'v2\n' })
  const r2 = await f.run(['deploy', 'staging'])
  assert.equal(r2.code, 0, r2.stderr)
  assert.equal(readFileSync(join(f.live, 'storage', 'upload.txt'), 'utf8'), 'bleibt\n')
  assert.ok(existsSync(join(f.basis, 'shared', '.env')))
})

test('--dry-run ändert nichts', async () => {
  const f = await neu()
  const r = await f.run(['deploy', 'staging', '--dry-run'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(existsSync(f.live), false)
  assert.equal(existsSync(join(f.basis, 'releases')), false)
})

test('status zeigt laufendes Release und Liste', async () => {
  const f = await neu()
  await f.run(['deploy', 'staging'])
  const id = manifest(f.live).release ?? ''
  const r = await f.run(['status', 'staging'], { GITHUB_ACTIONS: undefined })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, new RegExp(`release=${id}`))
  assert.match(r.stdout, /Releases:/)
})

for (const befehl of ['deploy', 'status']) {
  test(`${befehl}: Werkzeug-Verzeichnis ist danach weg, auch wenn rm offene Dateien ablehnt (NFS)`, async () => {
    const f = await neu()
    const env = { PATH: `${nfsWache(f.tmp)}:${process.env.PATH ?? ''}` }
    if (befehl === 'status') await f.run(['deploy', 'staging'])
    const r = await f.run(
      [befehl, 'staging'],
      befehl === 'status' ? { ...env, GITHUB_ACTIONS: undefined } : env,
    )
    assert.equal(r.code, 0, r.stderr)
    assert.doesNotMatch(r.stderr, /Directory not empty/)
    assert.deepEqual(readdirSync(join(f.basis, '.deploy', 'lauf')), [])
  })
}

test('Stage verlinkt unveränderte Dateien hart auf die laufende Instanz', async () => {
  const f = await neu()
  const r1 = await f.run(['deploy', 'staging'])
  assert.equal(r1.code, 0, r1.stderr)
  const alt = manifest(f.live).release ?? ''
  await f.commit({ 'index.html': 'v2\n' })
  const r2 = await f.run(['deploy', 'staging'])
  assert.equal(r2.code, 0, r2.stderr)
  const vorher = statSync(join(f.basis, 'releases', alt, 'status'))
  const jetzt = statSync(join(f.live, 'status'))
  assert.equal(jetzt.ino, vorher.ino)
  assert.notEqual(
    statSync(join(f.live, 'index.html')).ino,
    statSync(join(f.basis, 'releases', alt, 'index.html')).ino,
  )
})

// ---------- QUELLE: Unterordner als Release-Wurzel ----------

// Befund mautic-standout 30.11.2026: Die App liegt im Unterordner, daneben
// liegen Ops-Dateien und Doku. Ohne QUELLE ging das ganze Repo ins Release.
for (const umschalten of /** @type {const} */ (['mv', 'symlink'])) {
  test(`QUELLE liefert nur den Unterordner aus (${umschalten})`, async () => {
    const f = await neu({ umschalten, conf: { QUELLE: 'app/' } })
    await f.commit({ 'app/index.html': 'app\n', 'app/status': '200\n', 'ops/notiz.txt': 'ops\n' })
    const r = await f.run(['deploy', 'staging'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(readFileSync(join(f.live, 'index.html'), 'utf8'), 'app\n')
    assert.ok(existsSync(join(f.live, 'RELEASE')))
    assert.equal(existsSync(join(f.live, 'ops')), false)
    assert.equal(existsSync(join(f.live, 'app')), false)
    assert.equal(existsSync(join(f.live, 'deploy.conf')), false)
  })
}

test('QUELLE: BUILD_LOKAL läuft in der Wurzel des Unterordners', async () => {
  const f = await neu({
    conf: { QUELLE: 'app', BUILD_LOKAL: 'test ! -e ops && echo lokal > build.txt' },
  })
  await f.commit({ 'app/index.html': 'app\n', 'app/status': '200\n', 'ops/notiz.txt': 'ops\n' })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readFileSync(join(f.live, 'build.txt'), 'utf8'), 'lokal\n')
})

for (const befehl of /** @type {const} */ (['check', 'deploy'])) {
  test(`QUELLE fehlt im Commit: ${befehl} bricht im Preflight ab`, async () => {
    const f = await neu({ conf: { QUELLE: 'gibtsnicht' } })
    const r = await f.run([befehl, 'staging'])
    assert.equal(r.code, 1, r.stderr)
    assert.match(r.stderr, /QUELLE gibtsnicht fehlt/)
    assert.equal(existsSync(join(f.basis, 'releases')), false)
  })
}

test('QUELLE auf eine Datei bricht im Preflight ab', async () => {
  const f = await neu({ conf: { QUELLE: 'index.html' } })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /QUELLE index\.html ist kein Verzeichnis/)
  assert.equal(existsSync(join(f.basis, 'releases')), false)
})

for (const pfad of ['../app', '/app', 'app/../..']) {
  test(`QUELLE ${pfad} wird abgewiesen`, async () => {
    const f = await neu({ conf: { QUELLE: pfad } })
    const r = await f.run(['deploy', 'staging'])
    assert.equal(r.code, 1, r.stderr)
    assert.match(r.stderr, /QUELLE muss ein Pfad relativ zum Repo sein/)
    assert.equal(existsSync(join(f.basis, 'releases')), false)
  })
}

// ---------- Backup, Smoke-Test, Auto-Rollback, rollback ----------

test('roter Smoke-Test schaltet automatisch zurück', async () => {
  const f = await neu()
  const r1 = await f.run(['deploy', 'production'])
  assert.equal(r1.code, 0, r1.stderr)
  const id1 = manifest(f.live).release
  await f.commit({ status: '500\n', 'index.html': 'kaputt\n' })
  const r2 = await f.run(['deploy', 'production'])
  assert.equal(r2.code, 1, r2.stderr)
  assert.match(r2.stderr, /Auto-Rollback/)
  assert.equal(manifest(f.live).release, id1)
  assert.equal(readFileSync(join(f.live, 'index.html'), 'utf8'), 'v1\n')
})

test('roter Smoke-Test beim ersten Deploy meldet: kein voriges Release', async () => {
  const f = await neu()
  await f.commit({ status: '500\n' })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /kein voriges Release/)
})

test('rollback auf benanntes Release', async () => {
  const f = await neu({ umschalten: 'mv' })
  /** @type {string[]} */
  const ids = []
  for (let i = 1; i <= 3; i++) {
    await f.commit({ 'index.html': `v${i + 1}\n` })
    const r = await f.run(['deploy', 'production'], { DEPLOY_TS: `20261130-12000${i}` })
    assert.equal(r.code, 0, r.stderr)
    ids.push(manifest(f.live).release ?? '')
  }
  const r = await f.run(['rollback', 'production', ids[0] ?? ''])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(manifest(f.live).release, ids[0])
  assert.equal(readFileSync(join(f.live, 'index.html'), 'utf8'), 'v2\n')
})

test('rollback ohne ID nimmt das vorige Release', async () => {
  const f = await neu()
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  const id1 = manifest(f.live).release
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120002' })
  const r = await f.run(['rollback', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(manifest(f.live).release, id1)
})

test('rollback auf unbekannte ID bricht ab, Ziel unverändert', async () => {
  const f = await neu()
  await f.run(['deploy', 'production'])
  const id = manifest(f.live).release
  const r = await f.run(['rollback', 'production', '20990101-000000-abcdef0'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /20990101-000000-abcdef0/)
  assert.equal(manifest(f.live).release, id)
})

test('Backup bricht ab bei unvollständigem Dump', async () => {
  const f = await neu({ conf: { DB_DUMP_CMD: 'echo "-- nur ein Teil"' } })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Dump unvollständig/)
  assert.equal(existsSync(f.live), false)
})

// Befund adboard 30.11.2026: pg_dump 16.14 endet mit «--», Leerzeile, \unrestrict, Leerzeile.
test('Backup: pg_dump-16.14-Ende mit \\unrestrict gilt als vollständig', async () => {
  const f = await neu({
    conf: {
      DB_DUMP_CMD:
        "printf 'daten\\n--\\n-- PostgreSQL database dump complete\\n--\\n\\n\\\\unrestrict Zq3xV9\\n\\n'",
      DB_DUMP_ENDE: 'PostgreSQL database dump complete',
    },
  })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readdirSync(join(f.basis, 'backups')).length, 1)
})

test('rollback --with-db warnt und spielt den Dump von vor dem Deploy ein', async () => {
  const f = await neu({
    conf: {
      DB_DUMP_CMD: 'printf "stand vor %s\\n-- Dump completed\\n" "$DEPLOY_RELEASE"',
      DB_RESTORE_CMD: 'cat > "$DEPLOY_BASIS/restore.sql"',
    },
  })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  const id1 = manifest(f.live).release ?? ''
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120002' })
  const id2 = manifest(f.live).release ?? ''
  const r = await f.run(['rollback', 'production', id1, '--with-db'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stderr, /Alle Daten seit dem Deploy gehen verloren/)
  assert.equal(manifest(f.live).release, id1)
  assert.equal(
    readFileSync(join(f.basis, 'restore.sql'), 'utf8'),
    `stand vor ${id2}\n-- Dump completed\n`,
  )
})

test('ohne DB_DUMP_CMD meldet --with-db: keine DB konfiguriert', async () => {
  const f = await neu()
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  const id1 = manifest(f.live).release ?? ''
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120002' })
  const id2 = manifest(f.live).release
  const r = await f.run(['rollback', 'production', id1, '--with-db'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /keine DB konfiguriert/)
  assert.equal(manifest(f.live).release, id2)
})

// ---------- Backup nur bei anstehender Migration (BACKUP_NUR_BEI_MIGRATION) ----------

const DUMP = 'printf "daten\\n-- Dump completed\\n"'

/** @param {Record<string, string>} conf */
const mitSchluessel = (conf) => ({
  conf: { DB_DUMP_CMD: DUMP, BACKUP_NUR_BEI_MIGRATION: '1', ...conf },
})

/** @param {string} basis */
const backupOrdner = (basis) => {
  const b = join(basis, 'backups')
  return existsSync(b) ? readdirSync(b) : []
}

/** @param {string} text @param {string} a @param {string} b */
const vorher = (text, a, b) => {
  const i = text.indexOf(a)
  const j = text.indexOf(b)
  return i >= 0 && j >= 0 && i < j
}

test('Schlüssel, 0 Migrationen: kein Backup, Log nennt den Grund', async () => {
  const f = await neu(mitSchluessel({ MIGRATIONS_CMD: 'echo 0' }))
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(backupOrdner(f.basis), [])
  assert.match(r.stdout, /keine anstehende Migration, kein Backup/)
})

test('Schlüssel, 2 Migrationen: Backup nach der Prüfung', async () => {
  const f = await neu(mitSchluessel({ MIGRATIONS_CMD: 'echo 2' }))
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(backupOrdner(f.basis).length, 1)
  assert.ok(vorher(r.stdout, '==> Prüfung', '==> Backup'), r.stdout)
})

test('Schlüssel, Zahl mit Leerzeichen und CR gilt', async () => {
  const f = await neu(mitSchluessel({ MIGRATIONS_CMD: "printf ' 3 \\r\\n'" }))
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(backupOrdner(f.basis).length, 1)
})

test('Schlüssel, MIGRATIONS_CMD scheitert: Abbruch, Stage weg, Instanz unverändert', async () => {
  const f = await neu(
    mitSchluessel({ MIGRATIONS_CMD: '[ -f "$DEPLOY_BASIS/rot" ] && exit 4; echo 0' }),
  )
  const r1 = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
  assert.equal(r1.code, 0, r1.stderr)
  const id1 = manifest(f.live).release
  writeFileSync(join(f.basis, 'rot'), '')
  await f.commit({ 'index.html': 'v2\n' })
  const r = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120002' })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /MIGRATIONS_CMD rot/)
  assert.equal(manifest(f.live).release, id1)
  assert.deepEqual(readdirSync(join(f.basis, 'releases')), [id1])
  assert.deepEqual(backupOrdner(f.basis), [])
})

test('Schlüssel, MIGRATIONS_CMD ohne Zahl: Abbruch', async () => {
  const f = await neu(mitSchluessel({ MIGRATIONS_CMD: 'echo keine' }))
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /keine Zahl/)
  assert.equal(existsSync(f.live), false)
})

test('Schlüssel ohne MIGRATIONS_CMD: Abbruch im Preflight', async () => {
  const f = await neu(mitSchluessel({}))
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /BACKUP_NUR_BEI_MIGRATION braucht MIGRATIONS_CMD/)
  assert.equal(existsSync(join(f.basis, 'releases')), false)
})

test('ohne Schlüssel: Backup vor dem Stage wie bisher, auch bei 0 Migrationen', async () => {
  const f = await neu({ conf: { DB_DUMP_CMD: DUMP, MIGRATIONS_CMD: 'echo 0' } })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(backupOrdner(f.basis).length, 1)
  assert.ok(vorher(r.stdout, '==> Backup', '==> Stage'), r.stdout)
})

test('rollback --with-db ohne Dump nennt den Grund', async () => {
  const f = await neu(
    mitSchluessel({
      MIGRATIONS_CMD: 'echo 0',
      DB_RESTORE_CMD: 'cat > "$DEPLOY_BASIS/restore.sql"',
    }),
  )
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
  const id1 = manifest(f.live).release ?? ''
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120002' })
  const id2 = manifest(f.live).release
  const r = await f.run(['rollback', 'production', id1, '--with-db'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /ohne anstehende Migration/)
  assert.match(r.stderr, /Backup ausserhalb des Deploys/)
  assert.equal(manifest(f.live).release, id2)
  assert.equal(existsSync(join(f.basis, 'restore.sql')), false)
})

// ---------- Prüfung des Dumps ohne zweites Entpacken ----------

/** @param {Awaited<ReturnType<typeof neu>>} f */
const ohneEntpacken = (f) => ({ PATH: `${gzipWache(f.tmp)}:${process.env.PATH ?? ''}` })

test('Prüfung entpackt den Dump nicht', async () => {
  const f = await neu({ conf: { DB_DUMP_CMD: DUMP } })
  const r = await f.run(['deploy', 'staging'], ohneEntpacken(f))
  assert.equal(r.code, 0, r.stderr)
  assert.doesNotMatch(r.stderr, /ENTPACKT/)
  assert.equal(backupOrdner(f.basis).length, 1)
})

// Befund CI 01.12.2026: tail aus uutils (Ubuntu 26.04) hing an der Named Pipe auf stdin.
test('Dump-Prüfung gibt tail die Named Pipe als Pfad, nicht auf stdin', async () => {
  const f = await neu({ conf: { DB_DUMP_CMD: DUMP } })
  const r = await f.run(['deploy', 'staging'], {
    PATH: `${tailWache(f.tmp)}:${process.env.PATH ?? ''}`,
  })
  assert.equal(r.code, 0, r.stderr)
  assert.doesNotMatch(r.stderr, /TAIL LIEST PIPE/)
  assert.equal(backupOrdner(f.basis).length, 1)
})

test('Dump mit Exit ungleich 0 nach der Marke: Abbruch', async () => {
  const f = await neu({ conf: { DB_DUMP_CMD: `${DUMP}; exit 3` } })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /DB-Dump fehlgeschlagen/)
  assert.deepEqual(backupOrdner(f.basis), [])
  assert.equal(existsSync(f.live), false)
})

// Die Frist fängt nur einen Hänger. Neben sieben anderen Tests und fremder Last
// brauchte ein Deploy am mini bis 15 s (26.12.2026).
test('Dump scheitert ohne Ausgabe: Abbruch ohne Hänger', { timeout: 120000 }, async () => {
  const f = await neu({ conf: { DB_DUMP_CMD: 'exit 5' } })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /DB-Dump fehlgeschlagen/)
  assert.deepEqual(backupOrdner(f.basis), [])
})

test('Dump ohne Zeilenumbruch nach der Marke gilt als vollständig', async () => {
  const f = await neu({ conf: { DB_DUMP_CMD: 'printf "daten\\n-- Dump completed"' } })
  const r = await f.run(['deploy', 'staging'], ohneEntpacken(f))
  assert.equal(r.code, 0, r.stderr)
  assert.equal(backupOrdner(f.basis).length, 1)
})

test('Backup-Ordner hält nach Erfolg nur db.sql.gz und live, der Dump ist byte-gleich', async () => {
  const f = await neu({
    conf: {
      DB_DUMP_CMD:
        'for i in $(seq 1 50); do echo "INSERT $i;"; done; echo "-- Dump completed on x"',
    },
  })
  const r = await f.run(['deploy', 'staging'], ohneEntpacken(f))
  assert.equal(r.code, 0, r.stderr)
  const [id = ''] = backupOrdner(f.basis)
  const dir = join(f.basis, 'backups', id)
  assert.deepEqual(readdirSync(dir).sort(), ['db.sql.gz', 'live'])
  const erwartet =
    Array.from({ length: 50 }, (_, i) => `INSERT ${i + 1};\n`).join('') + '-- Dump completed on x\n'
  assert.equal(
    execFileSync('gzip', ['-dc', join(dir, 'db.sql.gz')], { encoding: 'utf8' }),
    erwartet,
  )
})

// ---------- Abbruch-Sicherheit ----------

test('halber Tausch (mv) wird beim nächsten Lauf repariert', async () => {
  const f = await neu({ umschalten: 'mv' })
  const r1 = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  assert.equal(r1.code, 0, r1.stderr)
  const a = manifest(f.live).release ?? ''
  // Abbruch nach dem ersten mv: LIVE ist weg, das alte Release liegt in releases/.
  const b = '20261130-120002-bbbbbbb'
  mkdirSync(join(f.basis, 'releases', b), { recursive: true })
  renameSync(f.live, join(f.basis, 'releases', a))
  writeFileSync(join(f.basis, '.deploy', 'umschalten'), `neu=${b}\nalt=${a}\n`)
  const r = await f.run(['status', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stderr, /repariert/)
  assert.equal(manifest(f.live).release, a)
  assert.equal(existsSync(join(f.basis, '.deploy', 'umschalten')), false)
})

test('offener Zustand mit laufender Instanz bricht deploy ab mit Hinweis auf rollback', async () => {
  const f = await neu()
  await f.run(['deploy', 'production'])
  const id = manifest(f.live).release
  writeFileSync(join(f.basis, '.deploy', 'umschalten'), `neu=${id}\nalt=\n`)
  await f.commit({ 'index.html': 'v2\n' })
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /rollback/)
  assert.match(r.stderr, /DEPLOY_ZUSTAND_FREIGEBEN/)
  assert.equal(manifest(f.live).release, id)
})

test('DEPLOY_ZUSTAND_FREIGEBEN=1 lässt den Deploy nach Prüfung zu', async () => {
  const f = await neu()
  await f.run(['deploy', 'production'])
  const id = manifest(f.live).release
  writeFileSync(join(f.basis, '.deploy', 'umschalten'), `neu=${id}\nalt=\n`)
  const sha = await f.commit({ 'index.html': 'v2\n' })
  const r = await f.run(['deploy', 'production'], { DEPLOY_ZUSTAND_FREIGEBEN: '1' })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(manifest(f.live).commit, sha)
})

test('zweiter Lauf bricht an der Sperre ab', async () => {
  const f = await neu()
  await f.run(['deploy', 'production'])
  const id = manifest(f.live).release
  mkdirSync(join(f.basis, '.deploy', 'lock'))
  writeFileSync(
    join(f.basis, '.deploy', 'lock', 'info'),
    `seit=${Math.floor(Date.now() / 1000)}\nlauf=test\n`,
  )
  await f.commit({ 'index.html': 'v2\n' })
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Sperre/)
  assert.equal(manifest(f.live).release, id)
  assert.ok(existsSync(join(f.basis, '.deploy', 'lock')), 'fremde Sperre bleibt liegen')
})

test('nach einem Lauf ist die Sperre wieder frei', async () => {
  const f = await neu()
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(existsSync(join(f.basis, '.deploy', 'lock')), false)
})

// ---------- Befunde aus dem Review ----------

test('Review C1: ein roter QUIESCE_CMD bricht vor dem Tausch ab', async () => {
  const f = await neu({ conf: { QUIESCE_CMD: 'test ! -f quiesce-rot' } })
  await f.run(['deploy', 'production'])
  const id = manifest(f.live).release
  await f.commit({ 'quiesce-rot': 'x\n', 'index.html': 'v2\n' })
  // Die neue Version liegt erst im Stage. QUIESCE_CMD läuft in der laufenden Instanz.
  writeFileSync(join(f.live, 'quiesce-rot'), 'x\n')
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stdout)
  assert.doesNotMatch(r.stdout, /Deploy fertig/)
  assert.equal(manifest(f.live).release, id)
})

test('Review C1: current als echtes Verzeichnis bricht ab statt still weiterzulaufen', async () => {
  const f = await neu()
  mkdirSync(join(f.basis, 'current'))
  writeFileSync(join(f.basis, 'current', 'status'), '200\n')
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stdout)
  assert.match(r.stderr, /current/)
  assert.doesNotMatch(r.stdout, /Deploy fertig/)
})

test('Review I1: ein roter VERIFY_CMD hinterlässt keinen Stage in releases/', async () => {
  const f = await neu({ conf: { VERIFY_CMD: 'test -f gibt-es-nicht' } })
  const r = await f.run(['deploy', 'staging'])
  assert.equal(r.code, 1, r.stderr)
  assert.deepEqual(readdirSync(join(f.basis, 'releases')), [])
})

test('Review I2: DEPLOY_SPERRE_BRECHEN=1 übernimmt eine liegengebliebene Sperre', async () => {
  const f = await neu()
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  const id1 = manifest(f.live).release
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120002' })
  mkdirSync(join(f.basis, '.deploy', 'lock'))
  writeFileSync(
    join(f.basis, '.deploy', 'lock', 'info'),
    `seit=${Math.floor(Date.now() / 1000)}\nlauf=abgebrochen\n`,
  )
  const r = await f.run(['rollback', 'production'], { DEPLOY_SPERRE_BRECHEN: '1' })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stderr, /Sperre/)
  assert.equal(manifest(f.live).release, id1)
})

test('Review I3: status repariert nicht, solange ein anderer Lauf die Sperre hält', async () => {
  const f = await neu({ umschalten: 'mv' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  const a = manifest(f.live).release ?? ''
  renameSync(f.live, join(f.basis, 'releases', a))
  writeFileSync(join(f.basis, '.deploy', 'umschalten'), `neu=20261130-120002-bbbbbbb\nalt=${a}\n`)
  mkdirSync(join(f.basis, '.deploy', 'lock'))
  writeFileSync(
    join(f.basis, '.deploy', 'lock', 'info'),
    `seit=${Math.floor(Date.now() / 1000)}\nlauf=anderer\nid=fremd\n`,
  )
  const r = await f.run(['status', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(existsSync(f.live), false)
  assert.match(r.stderr, /Sperre/)
})

test('Review I4: rollback lehnt eine Release-ID mit falschem Format ab', async () => {
  const f = await neu({ conf: { SHARED_PATHS: 'storage/' } })
  await f.run(['deploy', 'production'])
  const id = manifest(f.live).release
  mkdirSync(join(f.basis, 'releases', '..', 'shared', 'x'), { recursive: true })
  const r = await f.run(['rollback', 'production', '../shared'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Release-ID/)
  assert.equal(manifest(f.live).release, id)
})

test('Review I5: SHARED_PATHS übernimmt beim ersten Mal den Inhalt der laufenden Instanz', async () => {
  const f = await neu({ umschalten: 'mv', conf: { SHARED_PATHS: 'uploads/' } })
  mkdirSync(join(f.live, 'uploads'), { recursive: true })
  writeFileSync(join(f.live, 'uploads', 'bild.jpg'), 'bild\n')
  writeFileSync(join(f.live, 'status'), '200\n')
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readFileSync(join(f.live, 'uploads', 'bild.jpg'), 'utf8'), 'bild\n')
})

test('Review I7: --with-db nimmt den Dump des Deploys, der das Ziel-Release abgelöst hat', async () => {
  const f = await neu({
    conf: {
      DB_DUMP_CMD: 'printf "stand vor %s\\n-- Dump completed\\n" "$DEPLOY_RELEASE"',
      DB_RESTORE_CMD: 'cat > "$DEPLOY_BASIS/restore.sql"',
    },
  })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  const a = manifest(f.live).release ?? ''
  await f.commit({ status: '500\n' })
  const rot = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120002' })
  assert.equal(rot.code, 1, 'Auto-Rollback erwartet')
  assert.equal(manifest(f.live).release, a)
  await f.commit({ status: '200\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120003' })
  const n = manifest(f.live).release ?? ''
  const r = await f.run(['rollback', 'production', a, '--with-db'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(
    readFileSync(join(f.basis, 'restore.sql'), 'utf8'),
    `stand vor ${n}\n-- Dump completed\n`,
  )
})

test('Review I8: rollback ohne ID nimmt nach Abbruch das alte Release aus dem Zustand', async () => {
  const f = await neu()
  /** @type {string[]} */
  const ids = []
  for (let i = 1; i <= 3; i++) {
    await f.commit({ 'index.html': `v${i + 1}\n` })
    await f.run(['deploy', 'production'], { DEPLOY_TS: `20261130-12000${i}` })
    ids.push(manifest(f.live).release ?? '')
  }
  // Abbruch in MIGRATE_CMD: vorher zeigt noch auf das Release davor.
  writeFileSync(join(f.basis, '.deploy', 'vorher'), `${ids[0]}\n`)
  writeFileSync(join(f.basis, '.deploy', 'umschalten'), `neu=${ids[2]}\nalt=${ids[1]}\n`)
  const r = await f.run(['rollback', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(manifest(f.live).release, ids[1])
})

// ---------- Wartungsmodus und MIGRATIONS_CMD (Befund 01.12.2026, mautic-birlingo) ----------

// MIGRATIONS_CMD ist rot oder gibt keine Zahl aus, sobald im Release die Datei db-weg liegt.
// Die Variante «zweiter Aufruf» ist erst im Umschalten rot, nach einer grünen Prüfung.
const MIGRATIONS_ROT = {
  verify: 'if [ -f db-weg ]; then echo "DB nicht erreichbar" >&2; exit 3; fi; echo 0',
  keineZahl: 'if [ -f db-weg ]; then echo "keine Ahnung"; else echo 0; fi',
  umschalten:
    'echo x >>.aufrufe; if [ -f db-weg ] && [ "$(wc -l <.aufrufe)" -ge 2 ]; then exit 3; fi; echo 0',
}

for (const [fall, cmd] of Object.entries(MIGRATIONS_ROT)) {
  test(`MIGRATIONS_CMD rot (${fall}): Deploy bricht vor dem Tausch ab, MIGRATE_CMD läuft nicht`, async () => {
    const f = await neu({
      conf: {
        MIGRATIONS_CMD: cmd,
        MIGRATE_CMD: 'touch "$DEPLOY_BASIS/migriert"',
        MAINTENANCE_ON_CMD: 'touch "$DEPLOY_BASIS/wartung"',
        QUIESCE_CMD: 'touch "$DEPLOY_BASIS/quiesce"',
      },
    })
    const r1 = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
    assert.equal(r1.code, 0, r1.stderr)
    const id1 = manifest(f.live).release
    rmSync(join(f.basis, 'migriert'), { force: true })
    rmSync(join(f.basis, 'quiesce'), { force: true })
    await f.commit({ 'db-weg': 'x\n', 'index.html': 'v2\n' })
    const r = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120002' })
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /MIGRATIONS_CMD/)
    assert.doesNotMatch(r.stdout, /Deploy fertig/)
    assert.equal(manifest(f.live).release, id1)
    assert.equal(existsSync(join(f.basis, 'migriert')), false, 'MIGRATE_CMD lief')
    assert.equal(existsSync(join(f.basis, 'wartung')), false, 'Wartung an')
    assert.equal(existsSync(join(f.basis, 'quiesce')), false, 'QUIESCE_CMD lief ohne RESUME')
    assert.equal(existsSync(join(f.basis, '.deploy', 'umschalten')), false, 'Zustand offen')
  })
}

/** Hooks, die ihren Aufruf mit Release und Ordner in <BASIS>/ablauf schreiben. */
const ABLAUF = {
  DB_DUMP_CMD: 'printf "stand vor %s\\n-- Dump completed\\n" "$DEPLOY_RELEASE"',
  DB_RESTORE_CMD: 'cat >/dev/null; echo "restore $(pwd -P)" >>"$DEPLOY_BASIS/ablauf"',
  MAINTENANCE_ON_CMD: 'echo "an $DEPLOY_RELEASE $(pwd -P)" >>"$DEPLOY_BASIS/ablauf"',
  MAINTENANCE_OFF_CMD: 'echo "aus $(pwd -P)" >>"$DEPLOY_BASIS/ablauf"',
  RESUME_CMD: 'echo "resume" >>"$DEPLOY_BASIS/ablauf"',
}

for (const umschalten of /** @type {const} */ (['mv', 'symlink'])) {
  test(`rollback --with-db: Wartung an vor dem Tausch, aus nach dem Restore (${umschalten})`, async () => {
    const f = await neu({ umschalten, conf: ABLAUF })
    await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
    const id1 = manifest(f.live).release ?? ''
    await f.commit({ 'index.html': 'v2\n' })
    await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120002' })
    const alt = realpathSync(f.live)
    rmSync(join(f.basis, 'ablauf'), { force: true })
    const r = await f.run(['rollback', 'production', id1, '--with-db'])
    assert.equal(r.code, 0, r.stderr)
    const neuLive = realpathSync(f.live)
    // ON läuft wie beim Deploy vor dem Tausch in der alten Instanz. DEPLOY_RELEASE nennt das Ziel.
    assert.deepEqual(readFileSync(join(f.basis, 'ablauf'), 'utf8').trim().split('\n'), [
      `an ${id1} ${alt}`,
      `restore ${neuLive}`,
      `aus ${neuLive}`,
      'resume',
    ])
  })
}

test('rollback ohne --with-db schaltet keinen Wartungsmodus', async () => {
  const f = await neu({ conf: ABLAUF })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
  const id1 = manifest(f.live).release ?? ''
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120002' })
  rmSync(join(f.basis, 'ablauf'), { force: true })
  const r = await f.run(['rollback', 'production', id1])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readFileSync(join(f.basis, 'ablauf'), 'utf8'), 'resume\n')
})

test('rollback --with-db: roter Restore lässt den Wartungsmodus an', async () => {
  const f = await neu({
    conf: { ...ABLAUF, DB_RESTORE_CMD: 'cat >/dev/null; echo kaputt >&2; exit 1' },
  })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
  const id1 = manifest(f.live).release ?? ''
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120002' })
  rmSync(join(f.basis, 'ablauf'), { force: true })
  const r = await f.run(['rollback', 'production', id1, '--with-db'])
  assert.equal(r.code, 1, r.stdout)
  assert.match(r.stderr, /DB-Restore/)
  assert.match(r.stderr, /Wartungsmodus bleibt/)
  const ablauf = readFileSync(join(f.basis, 'ablauf'), 'utf8')
  assert.match(ablauf, /^an /)
  assert.doesNotMatch(ablauf, /^aus /m)
})

// ---------- rollback --with-db auf ein Ziel, das schon läuft ----------

/** Wie ABLAUF, aber der Restore ist rot, solange <BASIS>/restore-rot liegt. */
const ABLAUF_SCHALTER = {
  ...ABLAUF,
  DB_RESTORE_CMD:
    'cat >"$DEPLOY_BASIS/restore.sql"; echo "restore $(pwd -P)" >>"$DEPLOY_BASIS/ablauf"; [ ! -e "$DEPLOY_BASIS/restore-rot" ]',
}

/**
 * Zwei Deploys, danach ein Rollback auf das erste Release mit rotem Restore.
 * @param {'mv' | 'symlink'} umschalten
 */
async function nachRotemRestore(umschalten) {
  const f = await neu({ umschalten, conf: ABLAUF_SCHALTER })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-130001' })
  const id1 = manifest(f.live).release ?? ''
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-130002' })
  const id2 = manifest(f.live).release ?? ''
  writeFileSync(join(f.basis, 'restore-rot'), '')
  const r = await f.run(['rollback', 'production', id1, '--with-db'])
  assert.equal(r.code, 1, r.stdout)
  assert.equal(manifest(f.live).release, id1)
  rmSync(join(f.basis, 'ablauf'), { force: true })
  rmSync(join(f.basis, 'restore.sql'), { force: true })
  return { f, id1, id2 }
}

for (const umschalten of /** @type {const} */ (['mv', 'symlink'])) {
  test(`rollback --with-db nach rotem Restore: zweiter Lauf spielt den Dump ohne Tausch ein (${umschalten})`, async () => {
    const { f, id1, id2 } = await nachRotemRestore(umschalten)
    rmSync(join(f.basis, 'restore-rot'))
    const live = realpathSync(f.live)
    const releases = readdirSync(join(f.basis, 'releases')).sort()
    const r = await f.run(['rollback', 'production', id1, '--with-db'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(manifest(f.live).release, id1)
    assert.equal(realpathSync(f.live), live, 'LIVE wurde getauscht')
    assert.deepEqual(readdirSync(join(f.basis, 'releases')).sort(), releases)
    assert.deepEqual(readFileSync(join(f.basis, 'ablauf'), 'utf8').trim().split('\n'), [
      `an ${id1} ${live}`,
      `restore ${live}`,
      `aus ${live}`,
      'resume',
    ])
    assert.equal(
      readFileSync(join(f.basis, 'restore.sql'), 'utf8'),
      `stand vor ${id2}\n-- Dump completed\n`,
    )
    assert.equal(existsSync(join(f.basis, '.deploy', 'umschalten')), false, 'Zustand offen')
    // Der zweite Lauf schliesst ab, was der erste begann: vorher ist das verlassene Release.
    assert.equal(readFileSync(join(f.basis, '.deploy', 'vorher'), 'utf8').trim(), id2)
  })

  test(`rollback --with-db nach rotem Restore: wieder rot, Meldung nennt die Wiederholung (${umschalten})`, async () => {
    const { f, id1, id2 } = await nachRotemRestore(umschalten)
    const r = await f.run(['rollback', 'production', id1, '--with-db'])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /Wartungsmodus bleibt/)
    assert.ok(
      r.stderr.includes(`bin/deploy rollback production ${id1} --with-db`),
      `Wiederholung fehlt in: ${r.stderr}`,
    )
    const zustand = readFileSync(join(f.basis, '.deploy', 'umschalten'), 'utf8')
    assert.match(zustand, new RegExp(`^alt=${id1}$`, 'm'))
    assert.doesNotMatch(readFileSync(join(f.basis, 'ablauf'), 'utf8'), /^aus /m)
    assert.equal(manifest(f.live).release, id1)
    // Der dritte Lauf ist grün. vorher nennt trotz zwei roter Läufe das verlassene Release.
    rmSync(join(f.basis, 'restore-rot'))
    const r3 = await f.run(['rollback', 'production', id1, '--with-db'])
    assert.equal(r3.code, 0, r3.stderr)
    assert.equal(readFileSync(join(f.basis, '.deploy', 'vorher'), 'utf8').trim(), id2)
  })

  test(`rollback --with-db nach Auto-Rollback spielt den Dump von vor dem roten Deploy ein (${umschalten})`, async () => {
    const f = await neu({ umschalten, conf: ABLAUF_SCHALTER })
    await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-140001' })
    const id1 = manifest(f.live).release ?? ''
    await f.commit({ status: '500\n', 'index.html': 'kaputt\n' })
    const rot = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-140002' })
    assert.equal(rot.code, 1, rot.stderr)
    assert.match(rot.stderr, /Auto-Rollback/)
    assert.equal(manifest(f.live).release, id1)
    const idRot = readdirSync(join(f.basis, 'backups')).find((n) => n !== id1) ?? ''
    assert.match(idRot, /^20261201-140002-/)
    const vorher = readFileSync(join(f.basis, '.deploy', 'vorher'), 'utf8')
    const live = realpathSync(f.live)
    rmSync(join(f.basis, 'ablauf'), { force: true })
    // Der Smoke-Test nach dem Rollback braucht wieder Status 200.
    await f.commit({ status: '200\n', 'index.html': 'v1\n' })
    const r = await f.run(['rollback', 'production', id1, '--with-db'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(realpathSync(f.live), live, 'LIVE wurde getauscht')
    assert.equal(
      readFileSync(join(f.basis, 'restore.sql'), 'utf8'),
      `stand vor ${idRot}\n-- Dump completed\n`,
    )
    assert.equal(readFileSync(join(f.basis, '.deploy', 'vorher'), 'utf8'), vorher)
    assert.equal(existsSync(join(f.basis, '.deploy', 'umschalten')), false, 'Zustand offen')
  })
}

test('rollback ohne --with-db auf das laufende Release bricht ab', async () => {
  const f = await neu()
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-150001' })
  const id1 = manifest(f.live).release ?? ''
  const r = await f.run(['rollback', 'production', id1])
  assert.equal(r.code, 1, r.stdout)
  assert.match(r.stderr, /läuft schon/)
})

test('rollback --with-db: roter MAINTENANCE_ON_CMD bricht ab, RESUME läuft, kein Zustand bleibt', async () => {
  const f = await neu({
    conf: {
      ...ABLAUF,
      MAINTENANCE_ON_CMD: 'exit 1',
      QUIESCE_CMD: 'echo quiesce >>"$DEPLOY_BASIS/ablauf"',
    },
  })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
  const id1 = manifest(f.live).release ?? ''
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120002' })
  const id2 = manifest(f.live).release
  rmSync(join(f.basis, 'ablauf'), { force: true })
  const r = await f.run(['rollback', 'production', id1, '--with-db'])
  assert.equal(r.code, 1, r.stdout)
  assert.match(r.stderr, /MAINTENANCE_ON_CMD/)
  assert.equal(manifest(f.live).release, id2)
  assert.equal(readFileSync(join(f.basis, 'ablauf'), 'utf8'), 'quiesce\nresume\n')
  assert.equal(existsSync(join(f.basis, '.deploy', 'umschalten')), false, 'Zustand offen')
})

test('deploy: roter MAINTENANCE_ON_CMD bricht vor dem Tausch ab, RESUME läuft', async () => {
  const f = await neu({
    conf: {
      MIGRATIONS_CMD: 'echo 1',
      MIGRATE_CMD: 'touch "$DEPLOY_BASIS/migriert"',
      MAINTENANCE_ON_CMD: 'test ! -f wartung-rot',
      QUIESCE_CMD: 'echo quiesce >>"$DEPLOY_BASIS/ablauf"',
      RESUME_CMD: 'echo resume >>"$DEPLOY_BASIS/ablauf"',
    },
  })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
  const id1 = manifest(f.live).release
  rmSync(join(f.basis, 'ablauf'), { force: true })
  rmSync(join(f.basis, 'migriert'), { force: true })
  writeFileSync(join(f.live, 'wartung-rot'), 'x\n')
  await f.commit({ 'index.html': 'v2\n' })
  const r = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120002' })
  assert.equal(r.code, 1, r.stdout)
  assert.match(r.stderr, /MAINTENANCE_ON_CMD/)
  assert.equal(manifest(f.live).release, id1)
  assert.equal(existsSync(join(f.basis, 'migriert')), false)
  assert.equal(readFileSync(join(f.basis, 'ablauf'), 'utf8'), 'quiesce\nresume\n')
  assert.equal(existsSync(join(f.basis, '.deploy', 'umschalten')), false, 'Zustand offen')
})

test('MIGRATIONS_CMD sieht DEPLOY_BASIS und DEPLOY_RELEASE', async () => {
  const f = await neu({
    conf: { MIGRATIONS_CMD: 'echo "$DEPLOY_RELEASE" >>"$DEPLOY_BASIS/migrationen-ref"; echo 0' },
  })
  const r = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-120001' })
  assert.equal(r.code, 0, r.stderr)
  const id = manifest(f.live).release
  assert.equal(readFileSync(join(f.basis, 'migrationen-ref'), 'utf8'), `${id}\n${id}\n`)
})

// ---------- kleinere Befunde aus dem Review ----------

/**
 * Führt ein Bash-Stück mit den Funktionen aus remote.sh und lib.sh aus.
 * @param {string} skript
 * @param {Record<string, string>} [env]
 */
function bashLib(skript, env = {}) {
  const dir = dirname(DEPLOY_SH)
  return spawnSync(
    'bash',
    ['-c', `set -euo pipefail; . "${dir}/remote.sh"; . "${dir}/lib.sh"; ${skript}`],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } },
  )
}

test('Minor 1: eine Instanz ohne Manifest fällt mit KEEP_RELEASES weg wie jedes Release', async () => {
  const f = await neu({ umschalten: 'mv' })
  mkdirSync(f.live, { recursive: true })
  writeFileSync(join(f.live, 'status'), '200\n')
  for (let i = 1; i <= 6; i++) {
    await f.commit({ 'index.html': `v${i + 1}\n` })
    const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: `20991130-12000${i}` })
    assert.equal(r.code, 0, r.stderr)
  }
  const inaktiv = readdirSync(join(f.basis, 'releases'))
  assert.equal(inaktiv.length, 4)
  assert.equal(
    inaktiv.some((n) => !/^\d{8}-\d{6}-/.test(n)),
    false,
    `unerwarteter Name: ${inaktiv.join(' ')}`,
  )
})

test('Minor 2: nach_live verschiebt nie in eine bestehende Instanz', () => {
  const f = spawnSync('mktemp', ['-d'], { encoding: 'utf8' }).stdout.trim()
  try {
    const r = bashLib(`LIVE="${f}/live"; mkdir -p "$LIVE" "${f}/neu"; nach_live "${f}/neu"`)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /besteht schon/)
    assert.ok(existsSync(join(f, 'neu')))
    assert.equal(existsSync(join(f, 'live', 'neu')), false)
  } finally {
    spawnSync('rm', ['-rf', f])
  }
})

test('Minor 3: auto_rollback meldet einen Fehler beim Lesen des vorigen Release', () => {
  const r = bashLib('ziel() { return 255; }; ID=x; auto_rollback')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /vorige Release ist nicht lesbar/)
})

test('Minor 4: ein SSH-Fehler bei live_vorhanden ist keine fehlende Instanz', () => {
  const r = bashLib('ziel() { return 255; }; live_da')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /nicht erreichbar/)
  const ja = bashLib('ziel() { return 0; }; live_da && echo ja')
  assert.match(ja.stdout, /ja/)
  const nein = bashLib('ziel() { return 1; }; live_da || echo nein')
  assert.match(nein.stdout, /nein/)
})

test('Minor 5: nach dem Auto-Rollback zeigt vorher wieder auf das Release davor', async () => {
  const f = await neu({ conf: { MIGRATE_CMD: 'true' } })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120001' })
  const x = manifest(f.live).release
  await f.commit({ 'index.html': 'v2\n' })
  await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120002' })
  await f.commit({ status: '500\n' })
  const r = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261130-120003' })
  assert.equal(r.code, 1)
  assert.match(r.stderr, /Migration/)
  assert.equal(readFileSync(join(f.basis, '.deploy', 'vorher'), 'utf8').trim(), x)
})

test('Minor 6: die Release-ID nutzt UTC', async () => {
  const f = await neu()
  const r = await f.run(['deploy', 'staging'], { TZ: 'Pacific/Kiritimati' })
  assert.equal(r.code, 0, r.stderr)
  const id = manifest(f.live).release ?? ''
  const m = id.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/)
  assert.ok(m, id)
  const [, j, mo, t, h, mi, se] = m.map(Number)
  const zeit = Date.UTC(j ?? 0, (mo ?? 1) - 1, t, h, mi, se)
  assert.ok(Math.abs(Date.now() - zeit) < 10 * 60 * 1000, `ID ${id} ist nicht UTC`)
})

test('Minor 7: der Text für die Sperre ist reines ASCII', () => {
  const r = bashLib('ascii "Grün über Zürich"', { LC_ALL: 'C' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^[\x20-\x7e]*$/)
  assert.match(r.stdout, /^Gr/)
})

test('Minor 8: mv ohne -T und -h bricht mit klarer Meldung ab', async () => {
  const f = await neu()
  const bin = join(f.tmp, 'fake-bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'mv'),
    '#!/usr/bin/env bash\nfor a in "$@"; do case "$a" in --version|-h|-T) exit 1 ;; esac; done\nexec /bin/mv "$@"\n',
  )
  spawnSync('chmod', ['+x', join(bin, 'mv')])
  const r = await f.run(['deploy', 'staging'], { PATH: `${bin}:${process.env.PATH ?? ''}` })
  assert.equal(r.code, 1)
  assert.match(r.stderr, /-T noch -h/)
})

// ---------- Altes RELEASE-Manifest (Befund 30.11.2026) ----------
// Ein früherer Ablauf schrieb `release=v1.1.0-70-ge66f54b7` ins Manifest. Diese
// ID hat nicht die Form, die rollback annimmt.

/** @param {string} live */
function alteInstanz(live) {
  mkdirSync(live, { recursive: true })
  writeFileSync(join(live, 'status'), '200\n')
  writeFileSync(join(live, 'index.html'), 'alt\n')
  writeFileSync(join(live, 'RELEASE'), 'release=v1.2.3-4-gabcdef0\ncommit=abc\n')
}

test('altes Manifest: der erste Deploy nennt die laufende Instanz <ts>-vorher', async () => {
  const f = await neu({ umschalten: 'mv' })
  alteInstanz(f.live)
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 0, r.stderr)
  const inaktiv = readdirSync(join(f.basis, 'releases'))
  assert.equal(inaktiv.length, 1, inaktiv.join(' '))
  assert.match(inaktiv[0] ?? '', /^\d{8}-\d{6}-vorher$/)
  const vorher = readFileSync(join(f.basis, '.deploy', 'vorher'), 'utf8').trim()
  assert.equal(vorher, inaktiv[0])
})

test('altes Manifest: rollback ohne ID holt die alte Instanz zurück', async () => {
  const f = await neu({ umschalten: 'mv' })
  alteInstanz(f.live)
  const r1 = await f.run(['deploy', 'production'])
  assert.equal(r1.code, 0, r1.stderr)
  const r = await f.run(['rollback', 'production'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readFileSync(join(f.live, 'index.html'), 'utf8'), 'alt\n')
})

test('altes Manifest: roter Smoke-Test beim ersten Deploy schaltet zurück', async () => {
  const f = await neu({ umschalten: 'mv' })
  alteInstanz(f.live)
  await f.commit({ status: '500\n' })
  const r = await f.run(['deploy', 'production'])
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stderr, /Auto-Rollback/)
  assert.equal(readFileSync(join(f.live, 'index.html'), 'utf8'), 'alt\n')
})

test('fremder Name in releases/ bleibt liegen und belegt keinen Platz', async () => {
  const f = await neu({ umschalten: 'mv' })
  const fremd = 'v1.1.0-70-ge66f54b7'
  mkdirSync(join(f.basis, 'releases', fremd), { recursive: true })
  // Die Warnung läuft durch geschuetzt() und steht darum in stdout.
  let ausgabe = ''
  for (let i = 1; i <= 6; i++) {
    await f.commit({ 'index.html': `v${i + 1}\n` })
    const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: `20261130-12000${i}` })
    assert.equal(r.code, 0, r.stderr)
    ausgabe += r.stdout + r.stderr
  }
  const inaktiv = readdirSync(join(f.basis, 'releases'))
  assert.ok(inaktiv.includes(fremd), inaktiv.join(' '))
  assert.equal(inaktiv.filter((n) => /^\d{8}-\d{6}-/.test(n)).length, 4, inaktiv.join(' '))
  assert.match(ausgabe, /keine gültige Release-ID/)
})

test('status markiert fremde Namen in releases/', async () => {
  const f = await neu({ umschalten: 'mv' })
  await f.run(['deploy', 'staging'])
  mkdirSync(join(f.basis, 'releases', 'v1.1.0-70-ge66f54b7'), { recursive: true })
  const r = await f.run(['status', 'staging'], { GITHUB_ACTIONS: undefined })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /v1\.1\.0-70-ge66f54b7 \(keine gültige Release-ID/)
})

test('status nennt eine laufende Instanz mit altem Manifest', async () => {
  const f = await neu({ umschalten: 'mv' })
  alteInstanz(f.live)
  const r = await f.run(['status', 'staging'], { GITHUB_ACTIONS: undefined })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /altem RELEASE-Manifest/)
})

test('all_but_newest übergeht Namen ohne gültige Release-ID', () => {
  const r = bashLib(
    'all_but_newest 1 v1.0 20261130-120001-abcdef0 20261130-120002-abcdef0 2>/dev/null',
  )
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, '20261130-120001-abcdef0\n')
})

// ---------- DEPLOY_CONF ----------

test('DEPLOY_CONF wählt eine zweite Konfiguration, Standard bleibt deploy.conf', async () => {
  const f = await neu({ umschalten: 'symlink' })
  const basis2 = join(f.tmp, 'basis2')
  mkdirSync(basis2)
  const conf = readFileSync(join(f.repo, 'deploy.conf'), 'utf8')
  // Der Smoke-Server der Fixture liest nur die Instanz unter f.basis. Darum ohne Smoke-Test.
  const zwei = conf
    .replaceAll(`'${f.basis}'`, `'${basis2}'`)
    .replace(/^SMOKE_CHECKS=.*$/m, "SMOKE_CHECKS=''")
  await f.commit({ 'deploy/zwei.conf': zwei })
  const r = await f.run(['deploy', 'staging'], { DEPLOY_CONF: 'deploy/zwei.conf' })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readdirSync(join(basis2, 'releases')).length, 1)
  assert.equal(existsSync(join(f.basis, 'releases')), false)
  const s = await f.run(['deploy', 'staging'])
  assert.equal(s.code, 0, s.stderr)
  assert.equal(readdirSync(join(f.basis, 'releases')).length, 1)
})

test('DEPLOY_CONF mit .. → Exit 2', async () => {
  const f = await neu({ umschalten: 'symlink' })
  const r = await f.run(['check', 'staging'], { DEPLOY_CONF: '../deploy.conf' })
  assert.equal(r.code, 2, r.stderr)
  assert.match(r.stderr, /DEPLOY_CONF/)
})

// ---------- Aufräumen alter Releases ----------

// Befund mautic-birlingo 01.12.2026: HTMLPurifier legt als www-data Ordner mit 0755
// im Release an. rm -rf als SSH-Benutzer scheiterte, der Deploy brach nach dem Tausch
// ab: kein Smoke-Test, kein Tag. Hier sperrt ein Ordner mit 0555 das Löschen.
// root darf trotzdem löschen. Unter root fehlt der Fehlerfall.
const alsRoot = typeof process.getuid === 'function' && process.getuid() === 0

/**
 * Drei Deploys mit KEEP_RELEASES=2. Im ersten Release liegt ein gesperrter Ordner.
 * Der dritte Deploy räumt das erste Release auf.
 * @param {import('./deploy-test-hilfe.mjs').FixtureOptionen} opt
 */
async function dreiDeploysMitSperre(opt) {
  const f = await neu({ ...opt, conf: { KEEP_RELEASES: '2', ...opt.conf } })
  const r1 = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-100001' })
  assert.equal(r1.code, 0, r1.stderr)
  const erstes = manifest(f.live).release ?? ''
  const gesperrt = join(f.live, 'var', 'cache')
  mkdirSync(gesperrt, { recursive: true })
  writeFileSync(join(gesperrt, 'eintrag.ser'), 'x\n')
  chmodSync(gesperrt, 0o555)
  const ort = join(f.basis, 'releases', erstes, 'var', 'cache')
  nachTest(() => {
    if (existsSync(ort)) chmodSync(ort, 0o755)
  })
  await f.commit({ 'index.html': 'v2\n' })
  const r2 = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-100002' })
  assert.equal(r2.code, 0, r2.stderr)
  const sha = await f.commit({ 'index.html': 'v3\n' })
  const r3 = await f.run(['deploy', 'production'], { DEPLOY_TS: '20261201-100003' })
  return { f, erstes, r3, sha }
}

for (const umschalten of /** @type {const} */ (['mv', 'symlink'])) {
  test(
    `Aufräumen scheitert an fremden Dateien: Warnung, Smoke-Test und Tag laufen (${umschalten})`,
    { skip: alsRoot && 'root löscht auch gesperrte Ordner' },
    async () => {
      const { f, erstes, r3, sha } = await dreiDeploysMitSperre({ umschalten })
      assert.equal(r3.code, 0, r3.stdout + r3.stderr)
      assert.match(
        r3.stdout + r3.stderr,
        new RegExp(`WARNUNG: Release ${erstes} .*nicht vollständig gelöscht`),
      )
      assert.match(r3.stdout + r3.stderr, /RELEASE_LOESCHEN_CMD/)
      assert.equal(readFileSync(join(f.live, 'index.html'), 'utf8'), 'v3\n')
      assert.equal(existsSync(join(f.basis, 'releases', erstes)), true)
      const id = manifest(f.live).release
      assert.equal(id, `20261201-100003-${sha.slice(0, 7)}`)
      assert.match(
        f.git(['ls-remote', '--tags', 'origin']),
        new RegExp(`refs/tags/deploy/production/${id}$`, 'm'),
      )
    },
  )
}

test(
  'RELEASE_LOESCHEN_CMD löscht, was rm -rf liegen lässt',
  { skip: alsRoot && 'root löscht auch gesperrte Ordner' },
  async () => {
    const { f, erstes, r3 } = await dreiDeploysMitSperre({
      umschalten: 'symlink',
      conf: {
        RELEASE_LOESCHEN_CMD:
          'test "$PWD" = "$DEPLOY_BASIS/releases" && chmod -R u+w -- "$DEPLOY_RELEASE" && rm -rf -- "$DEPLOY_RELEASE"',
      },
    })
    assert.equal(r3.code, 0, r3.stdout + r3.stderr)
    assert.match(r3.stdout, new RegExp(`RELEASE_LOESCHEN_CMD: `))
    assert.doesNotMatch(r3.stdout + r3.stderr, /nicht vollständig gelöscht/)
    assert.equal(existsSync(join(f.basis, 'releases', erstes)), false)
    assert.equal(readdirSync(join(f.basis, 'releases')).length, 2)
  },
)

test('RELEASE_LOESCHEN_CMD läuft nicht, wenn rm -rf reicht', async () => {
  const f = await neu({
    conf: { KEEP_RELEASES: '2', RELEASE_LOESCHEN_CMD: 'touch "$DEPLOY_BASIS/hook-lief"' },
  })
  for (let i = 1; i <= 3; i++) {
    await f.commit({ 'index.html': `v${i + 1}\n` })
    const r = await f.run(['deploy', 'staging'], { DEPLOY_TS: `20261201-10000${i}` })
    assert.equal(r.code, 0, r.stderr)
  }
  assert.equal(readdirSync(join(f.basis, 'releases')).length, 2)
  assert.equal(existsSync(join(f.basis, 'hook-lief')), false)
})
