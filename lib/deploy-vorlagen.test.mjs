// Prüft die Vorlagen für ein Repo (bin-deploy, deploy.conf, deploy.yml) und
// wacht darüber, dass deploy/ keine echten Ziele nennt. quality ist öffentlich.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const DEPLOY = fileURLToPath(new URL('../deploy/', import.meta.url))
const LIB = fileURLToPath(new URL('.', import.meta.url))
const VORLAGEN = join(DEPLOY, 'vorlagen')
const WORKFLOW = readFileSync(join(VORLAGEN, 'deploy.yml'), 'utf8')
const SHA = '117883c095373dd8e53bdab0c729cbc88cc2132c'

/** @type {string[]} */
const tempDirs = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function temp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-vorlagen-')))
  tempDirs.push(dir)
  return dir
}

// ---------- deploy.yml ----------

/**
 * Der run-Block eines Schritts, ohne Einrückung.
 * @param {string} name
 */
function runBlock(name) {
  const lines = WORKFLOW.split('\n')
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`)
  assert.notEqual(start, -1, `kein Schritt «${name}»`)
  const runAt = lines.findIndex((l, i) => i > start && /^\s*run: \|\s*$/.test(l))
  assert.notEqual(runAt, -1, `Schritt «${name}» ohne run-Block`)
  const lead = (/** @type {string} */ l) => l.length - l.trimStart().length
  const tiefe = lead(lines[runAt] ?? '')
  /** @type {string[]} */
  const block = []
  for (const l of lines.slice(runAt + 1)) {
    if (l.trim() !== '' && lead(l) <= tiefe) break
    block.push(l)
  }
  const indent = Math.min(...block.filter((l) => l.trim()).map(lead))
  return block.map((l) => l.slice(indent)).join('\n')
}

test('deploy.yml hat nur den Auslöser workflow_dispatch', () => {
  const on = WORKFLOW.split('\n').findIndex((l) => l === 'on:')
  assert.notEqual(on, -1)
  /** @type {string[]} */
  const ausloeser = []
  for (const l of WORKFLOW.split('\n').slice(on + 1)) {
    if (/^\S/.test(l)) break
    const m = l.match(/^ {2}([a-z_]+):/)
    if (m?.[1]) ausloeser.push(m[1])
  }
  assert.deepEqual(ausloeser, ['workflow_dispatch'])
})

// Nur deploy: Der Runner trägt seit dem 30.11.2026 kein self-hosted mehr.
// Rollbacks gehen seit dem 01.12.2026 an den eigenen Runner deploy-rollback.
// Er wartet nicht hinter Deploys anderer Repos.
test('deploy.yml: runs-on wählt deploy-rollback für rollback, sonst deploy', () => {
  const runsOn = WORKFLOW.split('\n').filter((l) => /^\s*runs-on:/.test(l))
  assert.ok(runsOn.length > 0)
  for (const l of runsOn) {
    assert.equal(
      l.trim(),
      "runs-on: ${{ inputs.aktion == 'rollback' && 'deploy-rollback' || 'deploy' }}",
    )
  }
})

test('deploy.yml hat die Eingaben umgebung, aktion und bestaetigung', () => {
  for (const name of ['umgebung', 'aktion', 'bestaetigung', 'release', 'mit_db']) {
    assert.match(WORKFLOW, new RegExp(`^ {6}${name}:$`, 'm'), name)
  }
})

test('deploy.yml nutzt kein ssh-keyscan und keine Secrets mit Schlüsseln', () => {
  assert.doesNotMatch(WORKFLOW, /ssh-keyscan/)
  assert.doesNotMatch(WORKFLOW, /secrets\./)
})

/**
 * @param {Record<string, string>} env
 */
function bestaetigung(env) {
  return spawnSync('bash', ['-c', runBlock('Bestätigung prüfen')], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    encoding: 'utf8',
  })
}

test('production ohne bestaetigung=production bricht ab', () => {
  const r = bestaetigung({
    UMGEBUNG: 'production',
    AKTION: 'deploy',
    BESTAETIGUNG: '',
    MIT_DB: 'false',
  })
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /production/)
})

test('production mit bestaetigung=production läuft', () => {
  const r = bestaetigung({
    UMGEBUNG: 'production',
    AKTION: 'deploy',
    BESTAETIGUNG: 'production',
    MIT_DB: 'false',
  })
  assert.equal(r.status, 0, r.stderr)
})

test('staging braucht keine Bestätigung', () => {
  const r = bestaetigung({
    UMGEBUNG: 'staging',
    AKTION: 'deploy',
    BESTAETIGUNG: '',
    MIT_DB: 'false',
  })
  assert.equal(r.status, 0, r.stderr)
})

test('mit_db verlangt bestaetigung=<umgebung>-mit-db', () => {
  const nein = bestaetigung({
    UMGEBUNG: 'production',
    AKTION: 'rollback',
    BESTAETIGUNG: 'production',
    MIT_DB: 'true',
  })
  assert.equal(nein.status, 1)
  assert.match(nein.stdout + nein.stderr, /Alle Daten seit dem Deploy gehen verloren/)
  const ja = bestaetigung({
    UMGEBUNG: 'production',
    AKTION: 'rollback',
    BESTAETIGUNG: 'production-mit-db',
    MIT_DB: 'true',
  })
  assert.equal(ja.status, 0, ja.stderr)
})

// Der Deploy baut mit der Node-Version des Repos. Mit fester 24 meldete npm in
// calcup (Node 26 in .nvmrc und engines) EBADENGINE (Befund 14.12.2026).

/**
 * Führt den Schritt «Node-Version» in einem Repo-Ordner aus.
 * @param {string | null} nvmrc Inhalt von .nvmrc, null = keine Datei
 */
function nodeVersion(nvmrc) {
  const dir = temp()
  if (nvmrc !== null) writeFileSync(join(dir, '.nvmrc'), nvmrc)
  const out = join(dir, 'github-output')
  writeFileSync(out, '')
  const r = spawnSync('bash', ['-c', runBlock('Node-Version')], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GITHUB_OUTPUT: out },
    encoding: 'utf8',
  })
  return { r, output: readFileSync(out, 'utf8') }
}

test('deploy.yml: Node-Version kommt aus .nvmrc', () => {
  const { r, output } = nodeVersion('26\n')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(output, 'version=26\n')
})

test('deploy.yml: Node-Version aus .nvmrc ohne führendes v', () => {
  const { r, output } = nodeVersion('v26.12.1\n')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(output, 'version=26.12.1\n')
})

test('deploy.yml: ohne .nvmrc bleibt Node 24', () => {
  const { r, output } = nodeVersion(null)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(output, 'version=24\n')
})

test('deploy.yml: leere .nvmrc ergibt Node 24', () => {
  const { r, output } = nodeVersion(' \n')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(output, 'version=24\n')
})

test('deploy.yml: setup-node nimmt die Version aus dem Schritt Node-Version', () => {
  assert.match(WORKFLOW, /^ {10}node-version: \$\{\{ steps\.node\.outputs\.version \}\}$/m)
  assert.doesNotMatch(WORKFLOW, /node-version: \d/)
})

// ---------- bin-deploy ----------

/**
 * Ein Repo mit Lockfile und ein Fake-curl, das ein GitHub-Archiv liefert.
 * `confPfad` legt `conf` an diesem Pfad statt unter deploy.conf ab.
 * `lockOrdner` legt Lockfile und vendor in diesem Unterordner des Repos ab.
 * @param {{ lock: 'composer' | 'npm' | 'pnpm' | 'keins', ref?: string, vendor?: boolean, conf?: string, confPfad?: string, ohneImage?: boolean, lockOrdner?: string }} opt
 */
function binDeployFixture(opt) {
  const dir = temp()
  const repo = join(dir, 'repo')
  const bin = join(dir, 'bin')
  const cache = join(dir, 'cache')
  mkdirSync(join(repo, 'bin'), { recursive: true })
  mkdirSync(bin)
  const ref = opt.ref ?? SHA
  const lockBasis = join(repo, opt.lockOrdner ?? '')
  mkdirSync(lockBasis, { recursive: true })
  if (opt.lock === 'composer') {
    writeFileSync(
      join(lockBasis, 'composer.lock'),
      JSON.stringify({
        packages: [],
        'packages-dev': [{ name: 'standout/quality', source: { reference: ref } }],
      }),
    )
  } else if (opt.lock === 'pnpm') {
    // Ausschnitt wie in resplan: pnpm hält die SHA in der codeload-URL des Schlüssels.
    const url = `https://codeload.github.com/klarplan/quality/tar.gz/${ref}`
    writeFileSync(
      join(lockBasis, 'pnpm-lock.yaml'),
      [
        "lockfileVersion: '9.0'",
        '',
        'importers:',
        '',
        '  .:',
        '    devDependencies:',
        "      '@standout/quality':",
        `        specifier: github:klarplan/quality#v0.2.46`,
        `        version: ${url}`,
        '',
        'packages:',
        '',
        `  '@standout/quality@${url}':`,
        `    resolution: {tarball: ${url}}`,
        '    version: 0.2.46',
        '',
      ].join('\n'),
    )
  } else if (opt.lock === 'npm') {
    writeFileSync(
      join(lockBasis, 'package-lock.json'),
      JSON.stringify({
        packages: {
          'node_modules/@standout/quality': {
            resolved: `git+ssh://git@github.com/klarplan/quality.git#${ref}`,
          },
        },
      }),
    )
  }
  const fakeDeploy = '#!/usr/bin/env bash\necho "fake deploy $*"\necho "conf=${DEPLOY_CONF:-}"\n'
  if (opt.vendor) {
    const v = join(lockBasis, 'vendor', 'standout', 'quality', 'deploy', 'verzeichnis')
    mkdirSync(v, { recursive: true })
    writeFileSync(join(v, 'deploy.sh'), fakeDeploy.replace('fake', 'vendor'))
  }
  // Archiv wie bei GitHub: oberstes Verzeichnis quality-<sha>/.
  const quelle = join(dir, 'archiv', `quality-${ref}`, 'deploy', 'verzeichnis')
  mkdirSync(quelle, { recursive: true })
  writeFileSync(join(quelle, 'deploy.sh'), fakeDeploy)
  if (!opt.ohneImage) {
    const image = join(dir, 'archiv', `quality-${ref}`, 'deploy', 'image')
    mkdirSync(image, { recursive: true })
    writeFileSync(join(image, 'deploy.sh'), fakeDeploy.replace('fake', 'fake image'))
  }
  if (opt.conf !== undefined) {
    const ziel = join(repo, opt.confPfad ?? 'deploy.conf')
    mkdirSync(dirname(ziel), { recursive: true })
    writeFileSync(ziel, opt.conf)
  }
  const tarball = join(dir, 'archiv.tar.gz')
  spawnSync('tar', ['-czf', tarball, '-C', join(dir, 'archiv'), `quality-${ref}`])
  const curlLog = join(dir, 'curl.log')
  writeFileSync(
    join(bin, 'curl'),
    [
      '#!/usr/bin/env bash',
      `echo "$@" >> '${curlLog}'`,
      'out=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; esac; shift; done',
      `cp '${tarball}' "$out"`,
      '',
    ].join('\n'),
  )
  chmodSync(join(bin, 'curl'), 0o755)
  writeFileSync(join(repo, 'bin', 'deploy'), readFileSync(join(VORLAGEN, 'bin-deploy')))
  chmodSync(join(repo, 'bin', 'deploy'), 0o755)
  /** @param {string[]} args @param {Record<string, string>} [env] */
  const run = (args, env = {}) =>
    spawnSync(join(repo, 'bin', 'deploy'), args, {
      cwd: repo,
      env: {
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: dir,
        XDG_CACHE_HOME: cache,
        ...env,
      },
      encoding: 'utf8',
    })
  return { run, curlLog, readCurl: () => readFileSync(curlLog, 'utf8') }
}

test('bin-deploy lädt die Bibliothek zur SHA aus composer.lock', () => {
  const f = binDeployFixture({ lock: 'composer' })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^fake deploy status staging$/m)
  assert.match(
    f.readCurl(),
    new RegExp(`https://github.com/klarplan/quality/archive/${SHA}.tar.gz`),
  )
})

test('bin-deploy liest die SHA auch aus package-lock.json', () => {
  const f = binDeployFixture({ lock: 'npm' })
  const r = f.run(['check', 'production'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^fake deploy check production$/m)
})

test('bin-deploy liest die SHA auch aus pnpm-lock.yaml, ohne node_modules', () => {
  const f = binDeployFixture({ lock: 'pnpm' })
  const r = f.run(['check', 'production'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^fake deploy check production$/m)
  assert.match(
    f.readCurl(),
    new RegExp(`https://github.com/klarplan/quality/archive/${SHA}.tar.gz`),
  )
})

test('bin-deploy ohne Lockfile nennt alle drei Lockfiles', () => {
  const f = binDeployFixture({ lock: 'keins' })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /composer\.lock, package-lock\.json oder pnpm-lock\.yaml/)
  assert.throws(() => f.readCurl())
})

test('bin-deploy lehnt eine SHA mit falschem Format ab', () => {
  const f = binDeployFixture({ lock: 'composer', ref: 'main' })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /SHA/)
})

test('bin-deploy nimmt vendor/standout/quality, wenn es da ist', () => {
  const f = binDeployFixture({ lock: 'composer', vendor: true })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^vendor deploy status staging$/m)
  assert.throws(() => f.readCurl())
})

// Befund adboard 30.11.2026: composer.lock und vendor liegen in ads-cockpit/backend.
test('bin-deploy: QUALITY_LOCK_DIR liest composer.lock im Unterordner', () => {
  const f = binDeployFixture({
    lock: 'composer',
    lockOrdner: 'app/backend',
    conf: "QUALITY_LOCK_DIR='app/backend'\n",
  })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^fake deploy status staging$/m)
  assert.match(f.readCurl(), new RegExp(`archive/${SHA}.tar.gz`))
})

test('bin-deploy: QUALITY_LOCK_DIR nimmt vendor im Unterordner', () => {
  const f = binDeployFixture({
    lock: 'composer',
    lockOrdner: 'app/backend',
    vendor: true,
    conf: 'QUALITY_LOCK_DIR=app/backend\n',
  })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^vendor deploy status staging$/m)
  assert.throws(() => f.readCurl())
})

test('bin-deploy: QUALITY_LOCK_DIR aus DEPLOY_CONF', () => {
  const f = binDeployFixture({
    lock: 'pnpm',
    lockOrdner: 'web',
    conf: 'QUALITY_LOCK_DIR="web"\n',
    confPfad: 'deploy/web.conf',
  })
  const r = f.run(['status', 'staging'], { DEPLOY_CONF: 'deploy/web.conf' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^fake deploy status staging$/m)
})

test('bin-deploy: Lockfile im Unterordner ohne QUALITY_LOCK_DIR nennt den Schlüssel', () => {
  const f = binDeployFixture({ lock: 'composer', lockOrdner: 'app/backend' })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /QUALITY_LOCK_DIR/)
})

for (const [name, wert] of [
  ['mit ..', '../anderes'],
  ['absolut', '/etc'],
  ['fehlt', 'gibt/es/nicht'],
]) {
  test(`bin-deploy: QUALITY_LOCK_DIR ${name} → Exit 2`, () => {
    const f = binDeployFixture({ lock: 'composer', conf: `QUALITY_LOCK_DIR=${wert}\n` })
    const r = f.run(['status', 'staging'])
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /QUALITY_LOCK_DIR/)
  })
}

test('bin-deploy wählt deploy/image bei PROFIL=image', () => {
  const f = binDeployFixture({ lock: 'composer', conf: "PROFIL='image'\nIMAGE=x\n" })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^fake image deploy status staging$/m)
})

test('bin-deploy ohne PROFIL in deploy.conf nimmt verzeichnis', () => {
  const f = binDeployFixture({ lock: 'composer', conf: 'UMSCHALTEN=symlink\n' })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^fake deploy status staging$/m)
})

test('bin-deploy: altes quality ohne Profil image bricht mit klarer Meldung ab', () => {
  const f = binDeployFixture({ lock: 'composer', conf: 'PROFIL=image\n', ohneImage: true })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /kennt das Profil image nicht/)
})

test('bin-deploy: unbekanntes PROFIL → Exit 2', () => {
  const f = binDeployFixture({ lock: 'composer', conf: 'PROFIL=kiste\n' })
  const r = f.run(['status', 'staging'])
  assert.equal(r.status, 2)
  assert.match(r.stderr, /PROFIL/)
})

test('bin-deploy: DEPLOY_CONF mit PROFIL=image wählt deploy/image, auch ohne deploy.conf', () => {
  const f = binDeployFixture({
    lock: 'composer',
    conf: 'PROFIL=image\n',
    confPfad: 'deploy/b.conf',
  })
  const r = f.run(['status', 'staging'], { DEPLOY_CONF: 'deploy/b.conf' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^fake image deploy status staging$/m)
  assert.match(r.stdout, /^conf=deploy\/b.conf$/m)
})

test('bin-deploy: gesetzte, aber fehlende DEPLOY_CONF → Exit 2', () => {
  const f = binDeployFixture({ lock: 'composer', conf: 'PROFIL=image\n' })
  const r = f.run(['status', 'staging'], { DEPLOY_CONF: 'deploy/fehlt.conf' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /DEPLOY_CONF deploy\/fehlt.conf fehlt/)
})

for (const wert of ['../x.conf', 'deploy/../../x.conf', '/tmp/x.conf']) {
  test(`bin-deploy: DEPLOY_CONF=${wert} → Exit 2`, () => {
    const f = binDeployFixture({ lock: 'composer', conf: 'PROFIL=image\n' })
    const r = f.run(['status', 'staging'], { DEPLOY_CONF: wert })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /DEPLOY_CONF muss ein Pfad relativ zum Repo sein/)
  })
}

// ---------- deploy.conf ----------

test('deploy.conf-Vorlage lädt für beide Umgebungen ohne Fehler', () => {
  for (const umgebung of ['staging', 'production']) {
    const r = spawnSync(
      'bash',
      [
        '-c',
        `. "$1"; . "$2"; umgebung_setzen ${umgebung}; echo "$BASIS|$LIVE|$KEEP_RELEASES"`,
        'x',
        join(DEPLOY, 'verzeichnis', 'remote.sh'),
        join(VORLAGEN, 'deploy.conf'),
      ],
      { encoding: 'utf8' },
    )
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /\|5$/m)
  }
})

test('deploy-image.conf-Vorlage lädt für beide Umgebungen ohne Fehler', () => {
  for (const umgebung of ['staging', 'production']) {
    const r = spawnSync(
      'bash',
      [
        '-c',
        `. "$1"; . "$2"; umgebung_setzen ${umgebung}; echo "$PROFIL|$STACK|$NAME|$KEEP_RELEASES|$HEALTH_TIMEOUT"`,
        'x',
        join(DEPLOY, 'image', 'remote.sh'),
        join(VORLAGEN, 'deploy-image.conf'),
      ],
      { encoding: 'utf8' },
    )
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^image\|\/.+\|[a-z0-9-]+\|5\|120$/m)
  }
})

test('I4: MIGRATIONS_CMD der Vorlage scheitert, wenn docker run scheitert', () => {
  const dir = temp()
  const conf = join(VORLAGEN, 'deploy-image.conf')
  const lauf = (/** @type {string} */ docker) => {
    writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash\n${docker}\n`)
    chmodSync(join(dir, 'docker'), 0o755)
    return spawnSync('bash', ['-c', '. "$1"; bash -euo pipefail -c "$MIGRATIONS_CMD"', 'x', conf], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH ?? ''}`, DEPLOY_REF: 'ghcr.io/example/app@sha256:x' },
    })
  }
  const kaputt = lauf('exit 1')
  assert.notEqual(kaputt.status, 0, kaputt.stdout)
  const zwei = lauf('printf "a Pending\\nb Ran\\nc Pending\\n"')
  assert.equal(zwei.status, 0, zwei.stderr)
  assert.equal(zwei.stdout.trim().split('\\n').at(-1), '2')
  const keine = lauf('echo "a Ran"')
  assert.equal(keine.status, 0, keine.stderr)
  assert.equal(keine.stdout.trim(), '0')
})

// Mit BACKUP_NUR_BEI_MIGRATION hiesse eine falsche 0: kein Backup vor der Migration.
test('MIGRATIONS_CMD der Vorlage deploy.conf scheitert, wenn php scheitert', () => {
  const dir = temp()
  const conf = join(VORLAGEN, 'deploy.conf')
  const lauf = (/** @type {string} */ php) => {
    writeFileSync(join(dir, 'php'), `#!/usr/bin/env bash\n${php}\n`)
    chmodSync(join(dir, 'php'), 0o755)
    return spawnSync('bash', ['-c', '. "$1"; bash -euo pipefail -c "$MIGRATIONS_CMD"', 'x', conf], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH ?? ''}` },
    })
  }
  const kaputt = lauf('echo "Migration table not found." >&2; exit 1')
  assert.notEqual(kaputt.status, 0, kaputt.stdout)
  const zwei = lauf('printf "a Pending\\nc Pending\\n"')
  assert.equal(zwei.status, 0, zwei.stderr)
  assert.equal(zwei.stdout.trim(), '2')
  const keine = lauf('echo "INFO  No pending migrations."')
  assert.equal(keine.status, 0, keine.stderr)
  assert.equal(keine.stdout.trim(), '0')
})

// ---------- build-image.yml ----------

test('build-image.yml: Tag nur :<sha>, Label revision, ohne provenance', () => {
  const yml = readFileSync(join(VORLAGEN, 'build-image.yml'), 'utf8')
  assert.match(yml, /provenance: false/)
  assert.match(yml, /:\$\{\{ github\.sha \}\}/)
  assert.doesNotMatch(yml, /:latest/)
  assert.match(yml, /org\.opencontainers\.image\.revision=\$\{\{ github\.sha \}\}/)
  assert.match(yml, /packages: write/)
  assert.match(yml, /push:\s*\n\s*branches: \[main\]/)
})

// Befund adboard 30.11.2026 (Security-Audit N4): deploy.yml nutzte Tags wie @v4.
for (const { datei, mindestens } of [
  { datei: 'build-image.yml', mindestens: 4 },
  { datei: 'deploy.yml', mindestens: 2 },
]) {
  test(`${datei}: jede Action per Commit-SHA`, () => {
    const yml = readFileSync(join(VORLAGEN, datei), 'utf8')
    const uses = [...yml.matchAll(/^\s*-?\s*uses: (\S+)/gm)].map((m) => m[1] ?? '')
    assert.ok(uses.length >= mindestens, uses.join(' '))
    for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u)
  })
}

test('deploy.yml gilt für beide Profile', () => {
  assert.match(WORKFLOW, /Profil «Image»/)
  assert.match(WORKFLOW, /Profil «Verzeichnis»/)
})

// ---------- Wächter ----------

/** @param {string} dir @returns {string[]} */
function dateien(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? dateien(p) : [p]
  })
}

test('deploy/ enthält keine IPv4-Adresse und keinen Login eines Ziels', () => {
  const erlaubt = /@(example\.test|standout\.invalid|github\.com)\b/
  // Die Tests der Bibliothek liegen in lib/ und fallen unter dieselbe Regel.
  const tests = readdirSync(LIB)
    .filter((n) => n.startsWith('deploy-') && /\.(mjs|sh)$/.test(n))
    .map((n) => join(LIB, n))
  for (const f of [...dateien(DEPLOY), ...tests]) {
    const text = readFileSync(f, 'utf8')
    const name = relative(join(DEPLOY, '..'), f)
    assert.doesNotMatch(text, /\b\d{1,3}(\.\d{1,3}){3}\b/, `${name} enthält eine IPv4-Adresse`)
    for (const m of text.matchAll(/\b[a-z0-9_-]+@[a-z0-9-]+\.[a-z0-9.-]+\b/gi)) {
      assert.match(m[0], erlaubt, `${name} enthält einen Login: ${m[0]}`)
    }
  }
})

test('die Wächter sehen beide Profile und die gemeinsamen Teile', () => {
  const alle = dateien(DEPLOY).map((p) => relative(DEPLOY, p))
  for (const f of ['image/remote.sh', 'image/lib.sh', 'gemeinsam/ziel.sh', 'gemeinsam/lokal.sh']) {
    assert.ok(alle.includes(f), f)
  }
})

test('die Bibliothek nutzt kein ssh -t, kein ssh-keyscan und keine Host-Key-Optionen', () => {
  // Tests und Doku nennen die verbotenen Befehle beim Namen. Geprüft wird der Code.
  for (const f of dateien(DEPLOY).filter((p) => !/\.(test\.mjs|md)$/.test(p))) {
    const text = readFileSync(f, 'utf8')
    const name = relative(DEPLOY, f)
    assert.doesNotMatch(text, /ssh-keyscan/, name)
    assert.doesNotMatch(text, /ssh\s+(-\S+\s+)*-t\b/, name)
    assert.doesNotMatch(text, /StrictHostKeyChecking|UserKnownHostsFile/, name)
    assert.doesNotMatch(text, /read\s+-r?p/, `${name}: keine interaktive Rückfrage`)
  }
})

// ---------- Doku ----------

test('README beschreibt jeden Schlüssel der deploy.conf-Vorlage', () => {
  const readme = readFileSync(join(DEPLOY, 'README.md'), 'utf8')
  const schluessel = [
    ...readFileSync(join(VORLAGEN, 'deploy.conf'), 'utf8').matchAll(/^([A-Z_]+)=/gm),
  ].map((m) => m[1] ?? '')
  assert.ok(schluessel.length >= 20, `nur ${schluessel.length} Schlüssel gefunden`)
  for (const k of schluessel) assert.ok(readme.includes(`\`${k}\``), `README nennt \`${k}\` nicht`)
})

test('README Image beschreibt jeden Schlüssel der deploy-image.conf-Vorlage', () => {
  const readme = readFileSync(join(DEPLOY, 'image', 'README.md'), 'utf8')
  const schluessel = [
    ...readFileSync(join(VORLAGEN, 'deploy-image.conf'), 'utf8').matchAll(/^([A-Z_]+)=/gm),
  ].map((m) => m[1] ?? '')
  assert.ok(schluessel.length >= 20, `nur ${schluessel.length} Schlüssel gefunden`)
  for (const k of schluessel) assert.ok(readme.includes(`\`${k}\``), `README nennt \`${k}\` nicht`)
})

test('README Image nennt die Umgebungsvariablen und Befehle', () => {
  const readme = readFileSync(join(DEPLOY, 'image', 'README.md'), 'utf8')
  for (const v of [
    'DEPLOY_NOTFALL',
    'DEPLOY_ZUSTAND_FREIGEBEN',
    'DEPLOY_SPERRE_BRECHEN',
    'QUALITY_DEPLOY_OVERRIDE',
    'DEPLOY_REF',
    'DEPLOY_MEMINFO',
    'PROFIL',
  ]) {
    assert.ok(readme.includes(`\`${v}\``), v)
  }
  const haupt = readFileSync(join(DEPLOY, 'README.md'), 'utf8')
  assert.match(haupt, /image\/README\.md/)
})

test('README nennt die Umgebungsvariablen der Bibliothek', () => {
  const readme = readFileSync(join(DEPLOY, 'README.md'), 'utf8')
  for (const v of [
    'DEPLOY_NOTFALL',
    'DEPLOY_ZUSTAND_FREIGEBEN',
    'QUALITY_DEPLOY_OVERRIDE',
    'DEPLOY_BASIS',
  ]) {
    assert.ok(readme.includes(`\`${v}\``), v)
  }
})
