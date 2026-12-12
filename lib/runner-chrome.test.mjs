// Prüft den Chrome-Abschnitt von runner/provision.sh. Die Sichtprüfung
// (skills/sichtpruefung) braucht einen Chrome auf dem Runner. Der Test
// schneidet den Abschnitt aus provision.sh aus und führt ihn mit bash aus.
// /etc/apt biegt er auf ein Temp-Verzeichnis um. Ersatzbefehle für apt-get
// und curl schreiben ihre Argumente in eine Datei. PATH enthält nur das
// Ersatzverzeichnis: ubuntu-latest hat google-chrome-stable vorinstalliert,
// und «command -v» fände ihn sonst dort.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const PROVISION = new URL('../runner/provision.sh', import.meta.url)
const START = 'echo "==> Google Chrome'

/** Schneidet den Chrome-Abschnitt bis zum nächsten «echo "» aus. */
function section() {
  const text = readFileSync(PROVISION, 'utf8')
  const start = text.indexOf(START)
  assert.notEqual(start, -1, 'provision.sh hat keinen Abschnitt Google Chrome')
  const rest = text.slice(text.indexOf('\n', start) + 1)
  return rest.slice(0, rest.indexOf('\necho "') + 1)
}

/** @type {string[]} */
const tempDirs = []
after(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/**
 * Führt den Abschnitt aus.
 * @param {{ chromeDa: boolean, paketErsetztQuelle?: boolean, sourcesList?: string }} opts
 *   chromeDa: google-chrome-stable liegt schon im PATH.
 *   paketErsetztQuelle: Das Ersatz-«apt-get install» macht, was das Paket
 *   von Google tut. Es löscht google-chrome.list und legt
 *   google-chrome.sources mit eigenem Keyring an.
 *   sourcesList: Inhalt von /etc/apt/sources.list.
 * @returns {{ calls: string[], root: string }}
 */
function run({ chromeDa, paketErsetztQuelle = false, sourcesList = '' }) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-chrome-'))
  tempDirs.push(dir)
  const bin = join(dir, 'bin')
  const root = join(dir, 'root')
  const log = join(dir, 'calls.log')
  mkdirSync(bin)
  mkdirSync(join(root, 'etc/apt/sources.list.d'), { recursive: true })
  writeFileSync(join(root, 'etc/apt/sources.list'), sourcesList)
  writeFileSync(log, '')
  const quellen = join(root, 'etc/apt/sources.list.d')
  const ersetzen = paketErsetztQuelle
    ? `if [ "$1" = install ]; then rm -f '${quellen}/google-chrome.list'; ` +
      `printf 'Types: deb\\nSigned-By: /usr/share/keyrings/google-chrome.gpg\\n' ` +
      `>'${quellen}/google-chrome.sources'; fi\n`
    : ''
  writeFileSync(join(bin, 'apt-get'), `#!/bin/sh\necho "apt-get $*" >>'${log}'\n${ersetzen}`)
  chmodSync(join(bin, 'apt-get'), 0o755)
  // curl legt die Datei hinter -o an, damit chmod sie findet.
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh\necho "curl $*" >>'${log}'\n` +
      `while [ $# -gt 0 ]; do [ "$1" = -o ] && : >"$2"; shift; done\n`,
  )
  chmodSync(join(bin, 'curl'), 0o755)
  if (chromeDa) {
    writeFileSync(join(bin, 'google-chrome-stable'), '#!/bin/sh\n')
    chmodSync(join(bin, 'google-chrome-stable'), 0o755)
  }
  for (const tool of ['install', 'chmod', 'grep', 'rm']) {
    const pfad = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim()
    assert.ok(pfad, `${tool} fehlt auf diesem Rechner`)
    symlinkSync(pfad, join(bin, tool))
  }
  const body = section().replace(/\/etc\/apt\//g, `${root}/etc/apt/`)
  // bash mit festem Pfad: Der PATH unten kennt nur die Ersatzbefehle.
  const r = spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', body], {
    env: { PATH: bin },
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr || String(r.error))
  return { calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean), root }
}

test('provision.sh installiert google-chrome-stable', () => {
  const { calls } = run({ chromeDa: false })
  assert.ok(
    calls.some(
      (c) => c.startsWith('apt-get install') && c.split(' ').includes('google-chrome-stable'),
    ),
    calls.join('\n'),
  )
})

test('provision.sh legt die Quelle von Google mit signed-by an, vor apt-get install', () => {
  const { calls, root } = run({ chromeDa: false })
  const liste = join(root, 'etc/apt/sources.list.d/google-chrome.list')
  assert.ok(existsSync(liste), 'google-chrome.list fehlt')
  assert.match(
    readFileSync(liste, 'utf8'),
    /^deb \[arch=amd64 signed-by=.*\/etc\/apt\/keyrings\/google-chrome\.asc\] https:\/\/dl\.google\.com\/linux\/chrome\/deb\/ stable main$/m,
  )
  assert.ok(existsSync(join(root, 'etc/apt/keyrings/google-chrome.asc')), 'Schlüssel fehlt')
  const schluessel = calls.findIndex(
    (c) => c.startsWith('curl') && c.includes('https://dl.google.com/linux/linux_signing_key.pub'),
  )
  const update = calls.findIndex((c) => c.startsWith('apt-get update'))
  const install = calls.findIndex((c) => c.startsWith('apt-get install'))
  assert.ok(schluessel !== -1 && update > schluessel && install > update, calls.join('\n'))
})

test('provision.sh lässt Quelle und Schlüssel in Ruhe, wenn Chrome schon da ist', () => {
  const { calls, root } = run({ chromeDa: true })
  assert.deepEqual(
    calls.filter((c) => c.startsWith('curl')),
    [],
  )
  assert.ok(!existsSync(join(root, 'etc/apt/sources.list.d/google-chrome.list')))
})

test('provision.sh entfernt den eigenen Schlüssel, wenn das Paket die Quelle ersetzt', () => {
  const { root } = run({ chromeDa: false, paketErsetztQuelle: true })
  assert.ok(existsSync(join(root, 'etc/apt/sources.list.d/google-chrome.sources')))
  assert.ok(
    !existsSync(join(root, 'etc/apt/keyrings/google-chrome.asc')),
    'google-chrome.asc liegt verwaist da',
  )
})

test('provision.sh behält den Schlüssel, wenn sources.list ihn nennt', () => {
  const { root } = run({
    chromeDa: false,
    paketErsetztQuelle: true,
    sourcesList:
      'deb [signed-by=/etc/apt/keyrings/google-chrome.asc] https://dl.google.com/linux/chrome/deb/ stable main\n',
  })
  assert.ok(existsSync(join(root, 'etc/apt/keyrings/google-chrome.asc')), 'Schlüssel fehlt')
})

test('provision.sh behält den Schlüssel, solange eine Quelle ihn nutzt', () => {
  const { root } = run({ chromeDa: false })
  assert.ok(existsSync(join(root, 'etc/apt/keyrings/google-chrome.asc')), 'Schlüssel fehlt')
})

test('unattended-upgrades aktualisiert Google Chrome', () => {
  const text = readFileSync(PROVISION, 'utf8')
  const start = text.indexOf('Unattended-Upgrade::Allowed-Origins {')
  assert.notEqual(start, -1, 'Allowed-Origins fehlt')
  const block = text.slice(start, text.indexOf('};', start))
  assert.match(block, /"Google LLC:stable";/)
})
