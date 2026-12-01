// Prüft die Schlüssel-Freigabe des Deploy-Runners:
// runner/deploy/schluessel-lib.sh (gemeinsame Funktionen) und die
// Freigabe-Funktionen in runner/deploy/runner-loop.sh.
// Ein Job bekommt nur den Schlüssel des Ziels, das zu seinem Repo gehört.
// Die echten Ziele und Repos stehen nicht hier, sondern in agent-desk.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'

const LIB = fileURLToPath(new URL('../runner/deploy/schluessel-lib.sh', import.meta.url))
const LOOP = fileURLToPath(new URL('../runner/deploy/runner-loop.sh', import.meta.url))
const UNITS = ['deploy-runner.service', 'deploy-runner-rollback.service'].map((u) =>
  fileURLToPath(new URL(`../runner/deploy/${u}`, import.meta.url)),
)

/** @type {string[]} */
const tempDirs = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'runner-deploy-schluessel-'))
  tempDirs.push(dir)
  return dir
}

/**
 * Lädt schluessel-lib.sh und führt `snippet` aus.
 * @param {string} snippet
 */
function lib(snippet) {
  return spawnSync('bash', ['-euo', 'pipefail', '-c', `source '${LIB}'\n${snippet}`], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    encoding: 'utf8',
  })
}

/** Erfundene Zuordnung Repo → Ziel. @param {string} dir */
function repoZiele(dir) {
  const f = join(dir, 'repo-ziele.conf')
  writeFileSync(f, '# repo|ziel\n\nweb-app|web-a\n# alt|web-b\nbox-app|box\n')
  return f
}

/** Erfundene ziele.conf. @param {string} dir */
function zieleConf(dir) {
  const f = join(dir, 'ziele.conf')
  writeFileSync(
    f,
    '# name|login|key|fp\n\nweb-a|alice@a.example.test|KEYA|FPA\nbox|ubuntu@box.example.test|KEYB|FPB\n',
  )
  return f
}

for (const repo of [
  'standout-ch/web-app',
  'standout-ch/mautic.example.test',
  'standout-ch/a_b-1',
]) {
  test(`repo_gueltig lässt zu: ${repo}`, () => {
    assert.equal(lib(`repo_gueltig '${repo}'`).status, 0)
  })
}

for (const repo of [
  'andere/web-app',
  'standout-ch/../web-app',
  'standout-ch/..',
  'standout-ch/a b',
  'standout-ch/',
  'standout-ch/a/b',
  'standout-ch/web-app\nstandout-ch/box-app',
  `standout-ch/${'x'.repeat(101)}`,
]) {
  test(`repo_gueltig weist ab: ${JSON.stringify(repo)}`, () => {
    const r = spawnSync('bash', ['-c', `source '${LIB}'\nrepo_gueltig "$R"`], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', R: repo },
      encoding: 'utf8',
    })
    assert.equal(r.status, 1)
  })
}

test('repo_ziel findet das Ziel des Repos', () => {
  const f = repoZiele(temp())
  const r = lib(`repo_ziel '${f}' standout-ch/web-app`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'web-a\n')
})

test('repo_ziel ignoriert auskommentierte Zeilen', () => {
  const f = repoZiele(temp())
  assert.equal(lib(`repo_ziel '${f}' standout-ch/alt`).status, 1)
})

test('repo_ziel endet mit 1 für ein Repo ohne Eintrag', () => {
  const f = repoZiele(temp())
  const r = lib(`repo_ziel '${f}' standout-ch/fremd`)
  assert.equal(r.status, 1)
  assert.equal(r.stdout, '')
})

test('repo_ziel endet mit 1 für ein ungültiges Repo', () => {
  const f = repoZiele(temp())
  assert.equal(lib(`repo_ziel '${f}' andere/web-app`).status, 1)
})

test('ziel_zeile gibt die Zeile des Ziels aus', () => {
  const f = zieleConf(temp())
  const r = lib(`ziel_zeile '${f}' box`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'box|ubuntu@box.example.test|KEYB|FPB\n')
})

test('ziel_zeile endet mit 1 für ein unbekanntes Ziel', () => {
  const f = zieleConf(temp())
  assert.equal(lib(`ziel_zeile '${f}' web-b`).status, 1)
})

test('host_block schreibt genau einen Host mit den übergebenen Pfaden', () => {
  const r = lib(`host_block web-a alice@a.example.test /k/ziel-web-a /k/known_hosts`)
  assert.equal(r.status, 0, r.stderr)
  const zeilen = r.stdout.split('\n').map((l) => l.trim())
  assert.deepEqual(
    zeilen.filter((l) => l.startsWith('Host ')),
    ['Host web-a'],
  )
  for (const z of [
    'HostName a.example.test',
    'User alice',
    'IdentityFile /k/ziel-web-a',
    'IdentitiesOnly yes',
    'IdentityAgent none',
    'StrictHostKeyChecking yes',
    'UserKnownHostsFile /k/known_hosts',
  ]) {
    assert.ok(zeilen.includes(z), `fehlt: ${z}`)
  }
})

test('schluessel-lib.sh führt mit source geladen nichts aus', () => {
  const r = lib('true')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, '')
})

// ---------- Freigabe in runner-loop.sh ----------

/**
 * Baut eine Umgebung wie auf der VM in einem Temp-Ordner:
 * ZIELE_DIR mit zwei Schlüsseln, ziele.conf, repo-ziele.conf, LAUF_DIR.
 */
function vm() {
  const dir = temp()
  const ziele = join(dir, 'ziele')
  mkdirSync(ziele)
  writeFileSync(join(ziele, 'ziel-web-a'), 'SCHLUESSEL-A\n')
  writeFileSync(join(ziele, 'ziel-box'), 'SCHLUESSEL-BOX\n')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const calls = join(dir, 'calls.log')
  // Ersatz für pkill und pgrep: pkill schreibt seine Argumente,
  // pgrep meldet keinen Prozess mehr.
  writeFileSync(join(bin, 'pkill'), `#!/bin/sh\necho "pkill $*" >>'${calls}'\nexit 0\n`)
  writeFileSync(join(bin, 'pgrep'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(bin, 'pkill'), 0o755)
  chmodSync(join(bin, 'pgrep'), 0o755)
  return {
    dir,
    calls,
    lauf: join(dir, 'run'),
    env: {
      PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      LAUF_DIR: join(dir, 'run'),
      ZIELE_DIR: ziele,
      ZIELE_CONF: zieleConf(dir),
      REPO_ZIELE: repoZiele(dir),
      POLL: '0.1',
    },
  }
}

/**
 * Lädt runner-loop.sh und führt `snippet` aus. besitz und logger sind Stubs:
 * chown braucht root, logger schreibt nach stderr.
 * @param {Record<string, string>} env
 * @param {string} snippet
 */
function loop(env, snippet) {
  const script = [
    `source '${LOOP}'`,
    'besitz() { :; }',
    'logger() { echo "LOG $*" >&2; }',
    snippet,
  ].join('\n')
  return spawnSync('bash', ['-euo', 'pipefail', '-c', script], { env, encoding: 'utf8' })
}

/** @param {string} lauf @param {string} user */
const sshDir = (lauf, user = 'deploy') => join(lauf, user, 'ssh')
/** @param {string} lauf @param {string} user */
const anfrageDatei = (lauf, user = 'deploy') => join(lauf, user, 'anfrage', 'repo')

test('laufzeit_vorbereiten legt ssh (0755) und anfrage (0700) leer an', () => {
  const { env, lauf } = vm()
  mkdirSync(sshDir(lauf), { recursive: true })
  writeFileSync(join(sshDir(lauf), 'ziel-alt'), 'alt')
  const r = loop(env, 'laufzeit_vorbereiten deploy')
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
  assert.equal(statSync(sshDir(lauf)).mode & 0o777, 0o755)
  assert.equal(statSync(join(lauf, 'deploy', 'anfrage')).mode & 0o777, 0o700)
})

test('schluessel_freigeben legt nur den Schlüssel des eigenen Ziels ab', () => {
  const { env, lauf } = vm()
  const r = loop(
    env,
    'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/web-app',
  )
  assert.equal(r.status, 0, r.stderr)
  const ssh = sshDir(lauf)
  assert.deepEqual(readdirSync(ssh).sort(), ['config', 'known_hosts', 'ziel-web-a'])
  assert.equal(readFileSync(join(ssh, 'ziel-web-a'), 'utf8'), 'SCHLUESSEL-A\n')
  assert.equal(statSync(join(ssh, 'ziel-web-a')).mode & 0o777, 0o600)
  assert.equal(statSync(join(ssh, 'config')).mode & 0o777, 0o644)
  const config = readFileSync(join(ssh, 'config'), 'utf8')
  assert.deepEqual(config.match(/^Host .*$/gm), ['Host web-a'])
  assert.match(config, /IdentityFile ~\/\.ssh\/ziel-web-a\n/)
  assert.match(config, /UserKnownHostsFile ~\/\.ssh\/known_hosts\n/)
  assert.equal(readFileSync(join(ssh, 'known_hosts'), 'utf8'), 'a.example.test ssh-ed25519 KEYA\n')
})

test('schluessel_freigeben gibt für ein Repo ohne Eintrag nichts frei', () => {
  const { env, lauf } = vm()
  const r = loop(env, 'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/fremd')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /LOG .*standout-ch\/fremd/)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
})

test('schluessel_freigeben gibt nichts frei, wenn der Schlüssel des Ziels fehlt', () => {
  const { env, lauf } = vm()
  rmSync(join(env.ZIELE_DIR, 'ziel-box'))
  const r = loop(
    env,
    'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/box-app',
  )
  assert.equal(r.status, 1)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
})

test('anfrage_lesen gibt ein gültiges Repo aus', () => {
  const { env, dir } = vm()
  const f = join(dir, 'repo')
  writeFileSync(f, 'standout-ch/web-app\n')
  const r = loop(env, `anfrage_lesen '${f}'`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'standout-ch/web-app\n')
})

/** @type {Array<[string, (f: string, dir: string) => void]>} */
const SCHLECHTE_ANFRAGEN = [
  ['fehlt', () => {}],
  [
    'Symlink',
    (f, dir) => {
      writeFileSync(join(dir, 'echt'), 'standout-ch/web-app\n')
      symlinkSync(join(dir, 'echt'), f)
    },
  ],
  ['300 Byte', (f) => writeFileSync(f, `standout-ch/web-app\n${'#'.repeat(280)}`)],
  ['zwei Zeilen', (f) => writeFileSync(f, 'standout-ch/web-app\nstandout-ch/box-app\n')],
  ['fremde Org', (f) => writeFileSync(f, 'andere/web-app\n')],
  ['Ordner', (f) => mkdirSync(f)],
]
for (const [name, anlegen] of SCHLECHTE_ANFRAGEN) {
  test(`anfrage_lesen weist ab: ${name}`, () => {
    const { env, dir } = vm()
    const f = join(dir, 'repo')
    anlegen(f, dir)
    const r = loop(env, `anfrage_lesen '${f}'`)
    assert.equal(r.status, 1)
    assert.equal(r.stdout, '')
  })
}

test('anfrage_warten gibt auf die erste Anfrage frei und kehrt zurück, solange der Runner läuft', () => {
  const { env, lauf } = vm()
  const r = loop(
    env,
    [
      'laufzeit_vorbereiten deploy',
      'sleep 30 & pid=$!',
      `( sleep 0.3; echo standout-ch/web-app >'${anfrageDatei(lauf)}' ) &`,
      'anfrage_warten deploy "$pid"',
      'kill -0 "$pid" && echo LEBT',
      'kill "$pid"',
    ].join('\n'),
  )
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /LEBT/)
  assert.deepEqual(readdirSync(sshDir(lauf)).sort(), ['config', 'known_hosts', 'ziel-web-a'])
  assert.equal(existsSync(anfrageDatei(lauf)), false, 'Anfrage bleibt liegen')
})

test('anfrage_warten wertet nur die erste Anfrage aus, auch wenn sie ungültig ist', () => {
  const { env, lauf } = vm()
  const r = loop(
    env,
    [
      'laufzeit_vorbereiten deploy',
      'sleep 30 & pid=$!',
      `echo standout-ch/fremd >'${anfrageDatei(lauf)}'`,
      'anfrage_warten deploy "$pid" || true',
      `echo standout-ch/web-app >'${anfrageDatei(lauf)}'`,
      'sleep 0.3',
      'kill "$pid"',
    ].join('\n'),
  )
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
})

test('anfrage_warten kehrt ohne Freigabe zurück, wenn der Runner endet', () => {
  const { env, lauf } = vm()
  const r = loop(
    env,
    ['laufzeit_vorbereiten deploy', 'sleep 0.2 & pid=$!', 'anfrage_warten deploy "$pid"'].join(
      '\n',
    ),
  )
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
})

test('schluessel_entziehen leert ssh und anfrage', () => {
  const { env, lauf } = vm()
  const r = loop(
    env,
    [
      'laufzeit_vorbereiten deploy',
      'schluessel_freigeben deploy standout-ch/web-app',
      `echo standout-ch/box-app >'${anfrageDatei(lauf)}'`,
      'schluessel_entziehen deploy',
    ].join('\n'),
  )
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
  assert.deepEqual(readdirSync(join(lauf, 'deploy', 'anfrage')), [])
})

test('schluessel_entziehen endet ohne Fehler, wenn nichts da ist', () => {
  const { env } = vm()
  const r = loop(env, 'schluessel_entziehen deploy')
  assert.equal(r.status, 0, r.stderr)
})

test('reste_beenden beendet alle Prozesse des Users', () => {
  const { env, calls } = vm()
  const r = loop(env, 'reste_beenden deploy-rb')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(calls, 'utf8'), 'pkill -KILL -u deploy-rb\n')
})

test('runner-loop.sh aufraeumen beendet Reste und entzieht den Schlüssel des RUNNER_USER', () => {
  const { env, lauf, calls } = vm()
  const r = loop(
    { ...env, RUNNER_USER: 'deploy-rb', RUNNER_LABEL: 'deploy-rollback' },
    [
      'laufzeit_vorbereiten deploy-rb',
      'schluessel_freigeben deploy-rb standout-ch/web-app',
      'main aufraeumen',
    ].join('\n'),
  )
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(sshDir(lauf, 'deploy-rb')), [])
  assert.match(readFileSync(calls, 'utf8'), /pkill -KILL -u deploy-rb/)
})

/** Skripttext ohne Kommentarzeilen. @param {string} file */
function code(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n')
}

test('runner-loop.sh startet den Runner ohne exec und räumt danach ab', () => {
  const c = code(LOOP)
  const main = c.slice(c.indexOf('main() {'))
  assert.doesNotMatch(main, /exec runuser/)
  const reste = main.indexOf('reste_beenden "$RUNNER_USER"')
  const vorbereiten = main.indexOf('laufzeit_vorbereiten "$RUNNER_USER"')
  const start = main.indexOf('runuser -u')
  const warten = main.indexOf('anfrage_warten "$RUNNER_USER"')
  const entziehen = main.lastIndexOf('schluessel_entziehen "$RUNNER_USER"')
  assert.ok(reste >= 0 && vorbereiten > reste, 'reste_beenden vor laufzeit_vorbereiten')
  assert.ok(start > vorbereiten, 'laufzeit_vorbereiten vor runuser')
  assert.ok(warten > start, 'anfrage_warten nach runuser')
  assert.ok(entziehen > warten, 'schluessel_entziehen nach anfrage_warten')
  assert.equal(main.match(/anfrage_warten "\$RUNNER_USER"/g)?.length, 1)
})

for (const unit of UNITS) {
  test(`${unit.split('/').pop()} räumt nach jedem Stopp ab`, () => {
    assert.match(
      readFileSync(unit, 'utf8'),
      /^ExecStopPost=\/opt\/deploy-runner\/runner-loop\.sh aufraeumen$/m,
    )
  })
}
