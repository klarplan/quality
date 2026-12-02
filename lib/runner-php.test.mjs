// Prüft den PHP-Abschnitt von runner/provision.sh. Der Test schneidet den
// Abschnitt aus provision.sh aus und führt ihn mit bash aus. Die Pfade
// /etc/apt und /tmp biegt er auf ein Temp-Verzeichnis um. Ersatzbefehle
// für apt-get, add-apt-repository, curl, dpkg und update-alternatives
// schreiben ihre Argumente in eine Datei. Die calcup-CI verlinkt
// /usr/bin/php8.5. provision.sh muss PHP 8.5 deshalb installieren.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const PROVISION = new URL('../runner/provision.sh', import.meta.url)
const START = 'echo "==> PHP '
const EXTENSIONS = [
  'cli',
  'pgsql',
  'redis',
  'intl',
  'mbstring',
  'bcmath',
  'zip',
  'gd',
  'xml',
  'curl',
  'sqlite3',
]

/** Schneidet den PHP-Abschnitt bis zum nächsten «echo "» aus. */
function section() {
  const text = readFileSync(PROVISION, 'utf8')
  const start = text.indexOf(START)
  assert.notEqual(start, -1, 'provision.sh hat keinen PHP-Abschnitt')
  const rest = text.slice(text.indexOf('\n', start) + 1)
  return {
    heading: text.slice(start, text.indexOf('\n', start)),
    body: rest.slice(0, rest.indexOf('\necho "') + 1),
  }
}

/** @type {string[]} */
const tempDirs = []
after(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** @type {{ calls: string[], root: string } | undefined} */
let cached

/** Alte PPA-Quelle, wie add-apt-repository sie auf noble anlegt. */
const PPA_FILE = 'etc/apt/sources.list.d/ondrej-ubuntu-php-noble.sources'

/**
 * Führt den Abschnitt einmal aus und gibt die protokollierten Aufrufe zurück.
 * Jeder weitere Aufruf liefert dasselbe Ergebnis aus dem Zwischenspeicher.
 */
function runAll() {
  if (cached) return cached
  const dir = mkdtempSync(join(tmpdir(), 'runner-php-'))
  tempDirs.push(dir)
  const bin = join(dir, 'bin')
  const root = join(dir, 'root')
  const log = join(dir, 'calls.log')
  mkdirSync(bin)
  mkdirSync(join(root, 'etc/apt/sources.list.d'), { recursive: true })
  mkdirSync(join(root, 'tmp'))
  writeFileSync(join(root, PPA_FILE), 'Types: deb\n')
  for (const cmd of ['apt-get', 'add-apt-repository', 'dpkg', 'update-alternatives']) {
    writeFileSync(join(bin, cmd), `#!/bin/sh\necho "${cmd} $*" >>'${log}'\n`)
    chmodSync(join(bin, cmd), 0o755)
  }
  // curl legt die Datei hinter -o an, damit ein folgendes rm sie findet.
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh\necho "curl $*" >>'${log}'\n` +
      `while [ $# -gt 0 ]; do [ "$1" = -o ] && : >"$2"; shift; done\n`,
  )
  chmodSync(join(bin, 'curl'), 0o755)
  // Ein Durchgang für beide Präfixe: root liegt unter Linux selbst in /tmp/.
  // Ein zweiter replaceAll träfe das schon eingesetzte root erneut.
  const body = section().body.replace(/\/(etc\/apt|tmp)\//g, `${root}/$1/`)
  const r = spawnSync('bash', ['-euo', 'pipefail', '-c', body], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODENAME: 'noble' },
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  cached = { calls: readFileSync(log, 'utf8').trim().split('\n'), root }
  return cached
}

/** Die protokollierten Aufrufe des Abschnitts. */
function run() {
  return runAll().calls
}

/**
 * Liefert die Pakete aller «apt-get install»-Aufrufe.
 * @param {string[]} calls
 * @returns {string[]}
 */
function installed(calls) {
  return calls
    .filter((c) => c.startsWith('apt-get install'))
    .flatMap((c) => c.split(' '))
    .filter((w) => w.startsWith('php'))
}

for (const v of ['8.3', '8.4', '8.5']) {
  test(`provision.sh installiert PHP ${v} mit allen Extensions`, () => {
    const pkgs = installed(run())
    for (const ext of EXTENSIONS) assert.ok(pkgs.includes(`php${v}-${ext}`), `php${v}-${ext} fehlt`)
  })
}

test('provision.sh lässt den Standard-php auf 8.4', () => {
  const calls = run().filter((c) => c.startsWith('update-alternatives'))
  assert.deepEqual(calls, ['update-alternatives --set php /usr/bin/php8.4'])
})

test('die Überschrift des PHP-Abschnitts nennt 8.5', () => {
  assert.match(section().heading, /8\.5/)
})

test('provision.sh bindet die PPA ondrej/php nicht mehr ein', () => {
  assert.deepEqual(
    run().filter((c) => c.startsWith('add-apt-repository')),
    [],
  )
})

test('provision.sh legt die Quelle packages.sury.org für den Codename an', () => {
  const file = join(runAll().root, 'etc/apt/sources.list.d/php.sources')
  assert.ok(existsSync(file), 'php.sources fehlt')
  const text = readFileSync(file, 'utf8')
  assert.match(text, /^URIs: https:\/\/packages\.sury\.org\/php\/$/m)
  assert.match(text, /^Suites: noble$/m)
  assert.match(text, /^Signed-By: \/usr\/share\/keyrings\/debsuryorg-archive-keyring\.gpg$/m)
})

test('provision.sh installiert den Keyring von packages.sury.org vor apt-get update', () => {
  const calls = run()
  const curl = calls.findIndex(
    (c) =>
      c.startsWith('curl') &&
      c.includes('https://packages.sury.org/debsuryorg-archive-keyring.deb'),
  )
  const dpkg = calls.findIndex(
    (c) => c.startsWith('dpkg -i') && c.includes('debsuryorg-archive-keyring.deb'),
  )
  const update = calls.findIndex((c) => c.startsWith('apt-get update'))
  assert.ok(curl !== -1 && dpkg > curl && update > dpkg, calls.join('\n'))
})

test('provision.sh entfernt die alte PPA-Quelle vor dem ersten apt-get update', () => {
  // Der Schritt «Basispakete» ruft apt-get update als Erstes auf. Führt die
  // VM dann noch die eingefrorene PPA, endet das Skript dort mit 100.
  const text = readFileSync(PROVISION, 'utf8')
  const start = text.indexOf('echo "==> Basispakete"\n')
  assert.notEqual(start, -1, 'provision.sh hat keinen Abschnitt Basispakete')
  const rest = text.slice(text.indexOf('\n', start) + 1)
  const dir = mkdtempSync(join(tmpdir(), 'runner-basis-'))
  tempDirs.push(dir)
  const bin = join(dir, 'bin')
  const root = join(dir, 'root')
  const log = join(dir, 'calls.log')
  mkdirSync(bin)
  mkdirSync(join(root, 'etc/apt/sources.list.d'), { recursive: true })
  writeFileSync(join(root, PPA_FILE), 'Types: deb\n')
  // apt-get hält fest, ob die PPA-Quelle beim Aufruf noch da ist.
  writeFileSync(
    join(bin, 'apt-get'),
    `#!/bin/sh\nif [ -e '${join(root, PPA_FILE)}' ]; then p=ppa; else p=ohne; fi\n` +
      `echo "apt-get $p $*" >>'${log}'\n`,
  )
  chmodSync(join(bin, 'apt-get'), 0o755)
  const body = rest
    .slice(0, rest.indexOf('\necho "') + 1)
    .replaceAll('/etc/apt/', `${root}/etc/apt/`)
  const r = spawnSync('bash', ['-euo', 'pipefail', '-c', body], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  const calls = readFileSync(log, 'utf8').trim().split('\n')
  assert.ok(calls.length > 0)
  for (const c of calls) assert.match(c, /^apt-get ohne /)
})
