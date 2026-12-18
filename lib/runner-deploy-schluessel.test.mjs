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
  readlinkSync,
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

/**
 * Erfundene Zuordnung Repo → Ziel. multi-app hat zwei Ziele, je mit
 * Knopf-Wert. doppelt-app nennt denselben Wert zweimal (Fehler in der Datei).
 * @param {string} dir
 */
function repoZiele(dir) {
  const f = join(dir, 'repo-ziele.conf')
  writeFileSync(
    f,
    [
      '# repo|ziel|wert',
      '',
      'web-app|web-a',
      '# alt|web-b',
      'box-app|box',
      'multi-app|web-a|eins',
      'multi-app|box|zwei',
      'doppelt-app|web-a|x',
      'doppelt-app|box|x',
      '',
    ].join('\n'),
  )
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

// Mehrere Ziele je Repo: Der Knopf-Wert (inputs.ziel) wählt die Zeile.
for (const [wert, ziel] of [
  ['eins', 'web-a'],
  ['zwei', 'box'],
]) {
  test(`repo_ziel wählt bei mehreren Zielen nach dem Wert: ${wert}`, () => {
    const f = repoZiele(temp())
    const r = lib(`repo_ziel '${f}' standout-ch/multi-app ${wert}`)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, `${ziel}\n`)
  })
}

for (const [name, args] of [
  ['ohne Wert', ''],
  ['leerer Wert', "''"],
  ['unbekannter Wert', 'drei'],
  ['Wert ist ein Zielname', 'box'],
]) {
  test(`repo_ziel endet mit 1 bei mehreren Zielen, ${name}`, () => {
    const f = repoZiele(temp())
    const r = lib(`repo_ziel '${f}' standout-ch/multi-app ${args}`)
    assert.equal(r.status, 1)
    assert.equal(r.stdout, '')
  })
}

test('repo_ziel endet mit 1, wenn zwei Zeilen denselben Wert nennen', () => {
  const f = repoZiele(temp())
  const r = lib(`repo_ziel '${f}' standout-ch/doppelt-app x`)
  assert.equal(r.status, 1)
  assert.equal(r.stdout, '')
})

test('repo_ziel nimmt bei einem Ziel ohne Wert das Ziel, egal welcher Wert kommt', () => {
  const f = repoZiele(temp())
  const r = lib(`repo_ziel '${f}' standout-ch/web-app klarplan`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'web-a\n')
})

for (const wert of ['eins', 'klarplan', 'a-1', 'x'.repeat(40)]) {
  test(`wert_gueltig lässt zu: ${wert}`, () => {
    assert.equal(lib(`wert_gueltig '${wert}'`).status, 0)
  })
}

for (const wert of ['', 'A', 'a b', 'a/b', 'a|b', '../x', 'x'.repeat(41), 'a\nb']) {
  test(`wert_gueltig weist ab: ${JSON.stringify(wert)}`, () => {
    const r = spawnSync('bash', ['-c', `source '${LIB}'\nwert_gueltig "$W"`], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', W: wert },
      encoding: 'utf8',
    })
    assert.equal(r.status, 1)
  })
}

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
    // known_hosts gehört im Job root. ssh soll nicht versuchen, sie zu
    // ändern (Warnung im calcup-Deploy, Run 46734306815).
    'UpdateHostKeys no',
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
  // pgrep meldet keinen Prozess mehr (PGREP_RC=0: Prozesse leben weiter).
  writeFileSync(join(bin, 'pkill'), `#!/bin/sh\necho "pkill $*" >>'${calls}'\nexit 0\n`)
  writeFileSync(join(bin, 'pgrep'), '#!/bin/sh\nexit "${PGREP_RC:-1}"\n')
  chmodSync(join(bin, 'pkill'), 0o755)
  chmodSync(join(bin, 'pgrep'), 0o755)
  return {
    dir,
    calls,
    lauf: join(dir, 'run'),
    cache: join(dir, 'cache'),
    runDir: join(dir, 'opt', 'run'),
    env: {
      PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      LAUF_DIR: join(dir, 'run'),
      ZIELE_DIR: ziele,
      ZIELE_CONF: zieleConf(dir),
      REPO_ZIELE: repoZiele(dir),
      POLL: '0.1',
      CACHE_DIR: join(dir, 'cache'),
      RUN_DIR: join(dir, 'opt', 'run'),
      SPUREN_WURZELN: join(dir, 'wurzel'),
    },
  }
}

/**
 * Lädt runner-loop.sh und führt `snippet` aus. besitz, gruppe und logger
 * sind Stubs: chown und chgrp brauchen root, logger schreibt nach stderr.
 * @param {Record<string, string>} env
 * @param {string} snippet
 */
function loop(env, snippet) {
  const script = [
    `source '${LOOP}'`,
    'besitz() { :; }',
    'gruppe() { :; }',
    'logger() { echo "LOG $*" >&2; }',
    snippet,
  ].join('\n')
  return spawnSync('bash', ['-euo', 'pipefail', '-c', script], { env, encoding: 'utf8' })
}

/** @param {string} lauf @param {string} user */
const sshDir = (lauf, user = 'deploy') => join(lauf, user, 'ssh')
/** @param {string} lauf @param {string} user */
const anfrageDatei = (lauf, user = 'deploy') => join(lauf, user, 'anfrage', 'repo')

test('laufzeit_vorbereiten legt ssh (0750) und anfrage (0700) leer an', () => {
  const { env, lauf } = vm()
  mkdirSync(sshDir(lauf), { recursive: true })
  writeFileSync(join(sshDir(lauf), 'ziel-alt'), 'alt')
  const r = loop(env, 'laufzeit_vorbereiten deploy')
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
  assert.equal(statSync(sshDir(lauf)).mode & 0o777, 0o750)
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
  assert.equal(statSync(join(ssh, 'config')).mode & 0o777, 0o640)
  assert.equal(statSync(join(ssh, 'known_hosts')).mode & 0o777, 0o640)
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

test('schluessel_freigeben gibt bei mehreren Zielen nur das gewählte frei', () => {
  const { env, lauf } = vm()
  const r = loop(
    env,
    'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/multi-app zwei',
  )
  assert.equal(r.status, 0, r.stderr)
  const ssh = sshDir(lauf)
  assert.deepEqual(readdirSync(ssh).sort(), ['config', 'known_hosts', 'ziel-box'])
  const config = readFileSync(join(ssh, 'config'), 'utf8')
  assert.deepEqual(config.match(/^Host .*$/gm), ['Host box'])
  assert.equal(
    readFileSync(join(ssh, 'known_hosts'), 'utf8'),
    'box.example.test ssh-ed25519 KEYB\n',
  )
})

test('schluessel_freigeben gibt bei mehreren Zielen für einen fremden Wert nichts frei', () => {
  const { env, lauf } = vm()
  const r = loop(
    env,
    'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/multi-app drei',
  )
  assert.equal(r.status, 1)
  assert.match(r.stderr, /LOG .*standout-ch\/multi-app.*drei/)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
  assert.equal(existsSync(join(env.CACHE_DIR, 'aktiv', 'deploy', 'npm')), false)
})

test('schluessel_freigeben gibt bei mehreren Zielen ohne Wert nichts frei', () => {
  const { env, lauf } = vm()
  const r = loop(
    env,
    'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/multi-app',
  )
  assert.equal(r.status, 1)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
})

test('wert_lesen gibt einen gültigen Wert aus', () => {
  const { env, dir } = vm()
  const f = join(dir, 'ziel')
  writeFileSync(f, 'klarplan\n')
  const r = loop(env, `wert_lesen '${f}'`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'klarplan\n')
})

test('wert_lesen gibt ohne Datei einen leeren Wert aus', () => {
  const { env, dir } = vm()
  const r = loop(env, `wert_lesen '${join(dir, 'ziel')}'`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, '')
})

/** @type {Array<[string, (f: string, dir: string) => void]>} */
const SCHLECHTE_WERTE = [
  [
    'Symlink',
    (f, dir) => {
      writeFileSync(join(dir, 'echt'), 'klarplan\n')
      symlinkSync(join(dir, 'echt'), f)
    },
  ],
  ['300 Byte', (f) => writeFileSync(f, `klarplan\n${'#'.repeat(290)}`)],
  ['zwei Zeilen', (f) => writeFileSync(f, 'eins\nzwei\n')],
  ['ungültige Zeichen', (f) => writeFileSync(f, 'a|b\n')],
  ['leer', (f) => writeFileSync(f, '')],
  ['Ordner', (f) => mkdirSync(f)],
]
for (const [name, anlegen] of SCHLECHTE_WERTE) {
  test(`wert_lesen weist ab: ${name}`, () => {
    const { env, dir } = vm()
    const f = join(dir, 'ziel')
    anlegen(f, dir)
    const r = loop(env, `wert_lesen '${f}'`)
    assert.equal(r.status, 1)
    assert.equal(r.stdout, '')
  })
}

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

test('anfrage_warten gibt das Ziel frei, das der Wert in anfrage/ziel wählt', () => {
  const { env, lauf } = vm()
  const zielDatei = join(lauf, 'deploy', 'anfrage', 'ziel')
  const r = loop(
    env,
    [
      'laufzeit_vorbereiten deploy',
      'sleep 30 & pid=$!',
      `echo zwei >'${zielDatei}'`,
      `echo standout-ch/multi-app >'${anfrageDatei(lauf)}'`,
      'anfrage_warten deploy "$pid"',
      'kill "$pid"',
    ].join('\n'),
  )
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(sshDir(lauf)).sort(), ['config', 'known_hosts', 'ziel-box'])
  assert.deepEqual(readdirSync(join(lauf, 'deploy', 'anfrage')), [])
})

test('anfrage_warten gibt nichts frei, wenn der Wert ungültig ist', () => {
  const { env, lauf } = vm()
  const zielDatei = join(lauf, 'deploy', 'anfrage', 'ziel')
  const r = loop(
    env,
    [
      'laufzeit_vorbereiten deploy',
      'sleep 30 & pid=$!',
      `echo 'a|b' >'${zielDatei}'`,
      `echo standout-ch/web-app >'${anfrageDatei(lauf)}'`,
      'anfrage_warten deploy "$pid"',
      'kill "$pid"',
    ].join('\n'),
  )
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /LOG .*Ungültig/)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
  assert.deepEqual(readdirSync(join(lauf, 'deploy', 'anfrage')), [])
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
  assert.equal(readFileSync(calls, 'utf8'), 'pkill -KILL -u deploy-rb\npkill -KILL -U deploy-rb\n')
})

test('reste_beenden endet mit 1, wenn Prozesse überleben', () => {
  const { env } = vm()
  const r = loop({ ...env, PGREP_RC: '0', RESTE_VERSUCHE: '3' }, 'reste_beenden deploy')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /LOG .*deploy/)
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
  assert.equal(existsSync(join(env.CACHE_DIR, 'aktiv', 'deploy-rb', 'npm')), false)
  assert.ok(existsSync(join(env.CACHE_DIR, 'repos', 'deploy-rb', 'web-app')))
  // Sichtbar im Journal: Nach dem harten Abbruch (Run 46741120501) stand
  // dort zwischen SIGKILL und Neustart keine Zeile.
  assert.match(r.stderr, /LOG -t deploy-runner Aufräumen nach Dienst-Stopp \(deploy-rb\)/)
})

/** Skripttext ohne Kommentarzeilen. @param {string} file */
function code(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n')
}

test('runner-loop.sh räumt vor dem API-Aufruf auf und startet den Runner ohne exec', () => {
  const c = code(LOOP)
  const main = c.slice(c.indexOf('main() {'))
  const lauf = main.slice(main.indexOf('rolle_pruefen\n', main.indexOf('fi\n')))
  assert.doesNotMatch(lauf, /exec runuser/)
  /** @param {string} s */
  const pos = (s) => lauf.indexOf(s)
  const reihe = [
    'reste_beenden "$RUNNER_USER"',
    'cache_zurueck "$RUNNER_USER"',
    'spuren_loeschen "$RUNNER_USER"',
    'schluessel_entziehen "$RUNNER_USER"',
    'generate-jitconfig',
    'chown -R',
    'home_vorbereiten "$RUNNER_USER"',
    'laufzeit_vorbereiten "$RUNNER_USER"',
    'runuser -u',
    'anfrage_warten "$RUNNER_USER"',
    'wait "$pid"',
  ]
  for (let i = 1; i < reihe.length; i++) {
    const a = reihe[i - 1] ?? ''
    const b = reihe[i] ?? ''
    assert.ok(pos(a) >= 0, `${a} fehlt`)
    assert.ok(pos(b) > pos(a), `${b} steht nicht nach ${a}`)
  }
  const ende = lauf.slice(pos('wait "$pid"'))
  for (const f of ['reste_beenden', 'cache_zurueck', 'schluessel_entziehen', 'spuren_loeschen']) {
    assert.match(ende, new RegExp(`${f} "\\$RUNNER_USER"`), `${f} fehlt nach dem Job`)
  }
  assert.equal(lauf.match(/anfrage_warten "\$RUNNER_USER"/g)?.length, 1)
})

test('runner-loop.sh startet den Runner mit HOME und TMPDIR im frischen RUN_DIR', () => {
  const c = code(LOOP)
  assert.match(c, /HOME="\$RUN_DIR\/home"/)
  assert.match(c, /TMPDIR="\$RUN_DIR\/tmp"/)
  assert.doesNotMatch(c, /HOME="\/home\//)
})

test('runner-loop.sh aufraeumen räumt Cache, Schlüssel und Spuren', () => {
  const c = code(LOOP)
  const zweig = c.slice(
    c.indexOf('if [[ ${1:-} == "aufraeumen" ]]'),
    c.indexOf('return 0', c.indexOf('if [[ ${1:-} == "aufraeumen" ]]')),
  )
  for (const f of ['reste_beenden', 'cache_zurueck', 'schluessel_entziehen', 'spuren_loeschen']) {
    assert.match(zweig, new RegExp(f), `${f} fehlt in aufraeumen`)
  }
})

// ---------- Cache je Repo ----------

test('schluessel_freigeben holt den Cache des Repos in den Slot und merkt sich das Repo', () => {
  const { env, lauf, cache } = vm()
  const r = loop(
    env,
    'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/web-app',
  )
  assert.equal(r.status, 0, r.stderr)
  assert.ok(statSync(join(cache, 'aktiv', 'deploy', 'npm')).isDirectory())
  assert.equal(readFileSync(join(lauf, 'deploy', 'repo'), 'utf8'), 'standout-ch/web-app\n')
  assert.equal(statSync(join(cache, 'repos')).mode & 0o777, 0o700)
  assert.equal(statSync(join(cache, 'repos', 'deploy')).mode & 0o777, 0o700)
})

test('Cache von Repo A landet nie bei Repo B, Repo A sieht ihn beim nächsten Job wieder', () => {
  const { env, cache } = vm()
  const slot = join(cache, 'aktiv', 'deploy', 'npm')
  const r1 = loop(
    env,
    'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/web-app',
  )
  assert.equal(r1.status, 0, r1.stderr)
  writeFileSync(join(slot, 'von-a'), 'a')
  const r2 = loop(
    env,
    [
      'cache_zurueck deploy',
      'laufzeit_vorbereiten deploy',
      'schluessel_freigeben deploy standout-ch/box-app',
    ].join('\n'),
  )
  assert.equal(r2.status, 0, r2.stderr)
  assert.deepEqual(readdirSync(slot), [], 'Repo B sieht den Cache von A')
  const r3 = loop(
    env,
    [
      'cache_zurueck deploy',
      'laufzeit_vorbereiten deploy',
      'schluessel_freigeben deploy standout-ch/web-app',
    ].join('\n'),
  )
  assert.equal(r3.status, 0, r3.stderr)
  assert.deepEqual(readdirSync(slot), ['von-a'])
})

test('cache_zurueck ohne Merkdatei löscht den Slot', () => {
  const { env, cache } = vm()
  const slot = join(cache, 'aktiv', 'deploy', 'npm')
  mkdirSync(slot, { recursive: true })
  writeFileSync(join(slot, 'rest'), 'x')
  const r = loop(env, 'cache_zurueck deploy')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(slot), false)
  assert.deepEqual(readdirSync(join(cache, 'aktiv', 'deploy')), [])
})

test('cache_zurueck endet ohne Fehler, wenn kein Slot da ist', () => {
  const { env } = vm()
  assert.equal(loop(env, 'cache_zurueck deploy').status, 0)
})

test('schluessel_freigeben gibt nichts frei, wenn der Slot schon belegt ist', () => {
  const { env, lauf, cache } = vm()
  mkdirSync(join(cache, 'aktiv', 'deploy', 'npm'), { recursive: true })
  const r = loop(
    env,
    'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/web-app',
  )
  assert.equal(r.status, 1)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
})

test('schluessel_freigeben hinterlässt bei einem Fehler kein ssh und keinen Slot', () => {
  const { env, lauf, cache } = vm()
  const r = loop(
    env,
    [
      'laufzeit_vorbereiten deploy',
      'besitz() { [[ $2 != *ziel-* ]]; }',
      'schluessel_freigeben deploy standout-ch/web-app',
    ].join('\n'),
  )
  assert.equal(r.status, 1)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
  assert.equal(existsSync(join(cache, 'aktiv', 'deploy', 'npm')), false)
})

test('home_vorbereiten legt home und tmp an und verlinkt .npm auf den Slot', () => {
  const { env, runDir, cache } = vm()
  mkdirSync(runDir, { recursive: true })
  const r = loop(env, 'home_vorbereiten deploy')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(statSync(join(runDir, 'home')).mode & 0o777, 0o700)
  assert.equal(statSync(join(runDir, 'tmp')).mode & 0o777, 0o700)
  assert.equal(readlinkSync(join(runDir, 'home', '.npm')), join(cache, 'aktiv', 'deploy', 'npm'))
})

test('home_vorbereiten legt eine .npmrc mit ignore-scripts=true an, die root behält', () => {
  const { env, runDir } = vm()
  mkdirSync(runDir, { recursive: true })
  const r = loop(env, 'besitz() { echo "BESITZ $2" >&2; }\nhome_vorbereiten deploy')
  assert.equal(r.status, 0, r.stderr)
  const f = join(runDir, 'home', '.npmrc')
  assert.equal(readFileSync(f, 'utf8'), 'ignore-scripts=true\n')
  assert.equal(statSync(f).mode & 0o777, 0o644)
  assert.match(r.stderr, /BESITZ .*\/home\n/)
  assert.doesNotMatch(r.stderr, /BESITZ .*\.npmrc/)
})

// ---------- Spuren ----------

test('spuren_loeschen löscht Dateien des Users, verschont RUN_DIR und Cache', () => {
  const { env, dir } = vm()
  const ich = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim()
  const wurzel = join(dir, 'wurzel')
  const runDir = join(wurzel, 'opt', 'run')
  const cache = join(wurzel, 'cache')
  for (const d of [join(wurzel, 'var', 'tmp'), join(wurzel, 'dev', 'shm'), runDir, cache]) {
    mkdirSync(d, { recursive: true })
  }
  writeFileSync(join(wurzel, 'var', 'tmp', 'koeder'), 'x')
  writeFileSync(join(wurzel, 'dev', 'shm', 'koeder'), 'x')
  writeFileSync(join(runDir, 'bleibt'), 'x')
  writeFileSync(join(cache, 'bleibt'), 'x')
  const r = loop(
    { ...env, SPUREN_WURZELN: wurzel, RUN_DIR: runDir, CACHE_DIR: cache },
    `spuren_loeschen '${ich}'`,
  )
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(join(wurzel, 'var')), false)
  assert.equal(existsSync(join(wurzel, 'dev')), false)
  assert.ok(existsSync(join(runDir, 'bleibt')))
  assert.ok(existsSync(join(cache, 'bleibt')))
  assert.ok(existsSync(wurzel))
})

test('spuren_loeschen bricht bei einer fehlenden Wurzel nicht ab', () => {
  const { env, dir } = vm()
  const r = loop({ ...env, SPUREN_WURZELN: join(dir, 'gibt-es-nicht') }, 'spuren_loeschen deploy')
  assert.equal(r.status, 0, r.stderr)
})

/** @type {Array<[string, RegExp]>} */
const SANDBOX = [
  ['ProtectProc=invisible', /^ProtectProc=invisible$/m],
  ['PrivateTmp=yes', /^PrivateTmp=yes$/m],
  ['PrivateIPC=yes', /^PrivateIPC=yes$/m],
  ['NoNewPrivileges=yes', /^NoNewPrivileges=yes$/m],
]
for (const unit of UNITS) {
  for (const [name, re] of SANDBOX) {
    test(`${unit.split('/').pop()} setzt ${name}`, () => {
      assert.match(readFileSync(unit, 'utf8'), re)
    })
  }
}

for (const unit of UNITS) {
  test(`${unit.split('/').pop()} räumt nach jedem Stopp ab`, () => {
    assert.match(
      readFileSync(unit, 'utf8'),
      /^ExecStopPost=\/opt\/deploy-runner\/runner-loop\.sh aufraeumen$/m,
    )
  })
}

// ---------- Nachbesserung nach dem zweiten Review ----------

test('main endet mit 1 vor dem API-Aufruf, wenn Prozesse des Users überleben', () => {
  const { env } = vm()
  const r = loop(
    { ...env, PGREP_RC: '0', RESTE_VERSUCHE: '2' },
    [
      'jwt() { echo JWT >&2; }',
      'api() { echo API >&2; }',
      'cache_zurueck() { echo CACHE >&2; }',
      'main',
    ].join('\n'),
  )
  assert.equal(r.status, 1)
  // Den Exit 1 liefert auch das source der fehlenden app.env. Erst die Meldung
  // von reste_beenden und der fehlende Aufruf von cache_zurueck zeigen den Abbruch.
  assert.match(r.stderr, /LOG -t deploy-runner Prozesse von deploy laufen nach pkill weiter/)
  assert.doesNotMatch(r.stderr, /JWT|API|CACHE/)
})

test('aufraeumen entzieht den Schlüssel auch, wenn cache_zurueck scheitert', () => {
  const { env, lauf } = vm()
  const r = loop(
    env,
    [
      'laufzeit_vorbereiten deploy',
      'schluessel_freigeben deploy standout-ch/web-app',
      'cache_zurueck() { return 1; }',
      'main aufraeumen',
    ].join('\n'),
  )
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(sshDir(lauf)), [])
})

test('schluessel_freigeben setzt den Slot auf 0700, egal was ein Job daraus machte', () => {
  const { env, cache } = vm()
  const ablage = join(cache, 'repos', 'deploy', 'web-app')
  mkdirSync(ablage, { recursive: true })
  chmodSync(ablage, 0o777)
  const r = loop(
    env,
    'laufzeit_vorbereiten deploy\nschluessel_freigeben deploy standout-ch/web-app',
  )
  assert.equal(r.status, 0, r.stderr)
  assert.equal(statSync(join(cache, 'aktiv', 'deploy', 'npm')).mode & 0o777, 0o700)
})

test('runner-loop.sh löscht RUN_DIR nach dem Job vor dem Spuren-Löschen', () => {
  const c = code(LOOP)
  const ende = c.slice(c.indexOf('wait "$pid"'))
  const rm = ende.indexOf('rm -rf "$RUN_DIR"')
  assert.ok(rm >= 0, 'rm -rf "$RUN_DIR" fehlt nach dem Job')
  assert.ok(ende.indexOf('spuren_loeschen "$RUNNER_USER"') > rm)
})

for (const unit of UNITS) {
  test(`${unit.split('/').pop()} sperrt den System-Bus`, () => {
    // «-» vor dem Pfad: Fehlt der Socket beim Start, startet die Unit trotzdem.
    assert.match(readFileSync(unit, 'utf8'), /^InaccessiblePaths=-\/run\/dbus\/system_bus_socket$/m)
  })
}
