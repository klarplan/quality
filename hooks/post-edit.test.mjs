/**
 * Der Post-Edit-Hook in einem ddev-Projekt mit Mutagen.
 *
 * Der Hook hat 8 s für `quality fix`, danach lässt er still durch. Ein
 * hängender Mutagen-Sync darf dieses Budget nicht aufbrauchen. Sonst sieht
 * der Agent den Hinweis auf `ddev mutagen reset` nie, und die Datei bleibt
 * unformatiert. Befund aus dem Review vom 16.11.2026.
 *
 * Geprüft wird über den echten Prozess mit einem falschen "ddev". Dessen
 * Sync hängt 60 s.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const HOOK = join(dirname(fileURLToPath(import.meta.url)), 'post-edit.mjs')

/**
 * Ein react-ts-Projekt, dessen node_modules nur im Container liegt, und ein
 * falsches "ddev" mit Mutagen. Der Aufruf `haengt` hängt 60 s.
 *
 * @param {import('node:test').TestContext} t
 * @param {'mutagen' | 'describe' | 'ls'} haengt
 */
function projekt(t, haengt) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quality-post-edit-')))
  const bin = mkdtempSync(join(tmpdir(), 'quality-fake-ddev-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(bin, { recursive: true, force: true })
  })
  writeFileSync(
    join(dir, 'quality.yml'),
    'version: 1\nlevel: standard\nbaseline: false\ncomponents:\n  - { path: ".", stack: react-ts }\n',
  )
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'app', devDependencies: { prettier: '^3.0.0', oxlint: '^1.0.0' } }),
  )
  writeFileSync(join(dir, 'app.ts'), 'export const a = 1\n')
  mkdirSync(join(dir, '.ddev'))
  writeFileSync(join(dir, '.ddev', 'config.yaml'), 'name: demo\n')
  // Vor dem Hängen schreibt das falsche ddev seine PID. exec behält sie,
  // also ist es die PID von sleep. So prüft der Test, ob der Hook den
  // hängenden Aufruf beendet hat.
  const pidFile = join(bin, 'haengt.pid')
  const haengen = `echo $$ > '${pidFile}'; exec sleep 60`
  writeFileSync(
    join(bin, 'ddev'),
    `#!/bin/sh
case "$1" in
  ${haengt}) ${haengen} ;;
esac
case "$1" in
  describe)
    printf '{"raw":{"status":"running","approot":"%s","mutagen_enabled":true}}\\n' "$(pwd -P)" ;;
  exec)
    case "$*" in
      *" -- ls "*)
        ${haengt === 'ls' ? haengen : ':'}
        echo "/var/www/html/node_modules:"
        echo "oxlint"
        echo "prettier"
        echo ""
        echo "/var/www/html/node_modules/.bin:"
        echo "oxlint"
        echo "prettier" ;;
    esac ;;
esac
`,
  )
  chmodSync(join(bin, 'ddev'), 0o755)
  return { dir, path: `${bin}:${process.env.PATH}`, pidFile }
}

/**
 * Startet den Hook für app.ts.
 *
 * @param {{ dir: string, path: string }} where
 */
function hook({ dir, path }) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd: dir, tool_input: { file_path: join(dir, 'app.ts') } }),
    encoding: 'utf8',
    env: { ...process.env, PATH: path },
    timeout: 30_000,
  })
}

/**
 * Läuft der Prozess mit dieser PID noch?
 *
 * @param {number} pid
 */
function laeuft(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH'
  }
}

for (const haengt of /** @type {const} */ (['describe', 'ls'])) {
  test(`post-edit: hängt ddev bei "${haengt}", meldet der Hook «ddev antwortet nicht»`, (t) => {
    // Review vom 16.11.2026: describe und ls hatten je 10 s. Der Hook liess
    // nach 8 s still durch. Ein Timeout ist auch kein gestopptes ddev und
    // kein fehlendes node_modules.
    //
    // Lässt der Hook still durch, endet er mit Exit 0. Darum wird die
    // Prüfung auf Exit 2 rot. Die Prüfung der Wanduhrzeit (< 8 s) entfiel
    // am 01.12.2026: Unter Last mass sie den Prozessstart mit und war rot,
    // obwohl der Hook korrekt meldete. Geprüft wird stattdessen, dass die
    // ddev-Grenze des Hooks auslöst und den hängenden Aufruf beendet.
    //
    // Befund vom 01.12.2026: Bei "ls" war der Test unter Last rot (Exit 0
    // nach 10 s). fmt und lint starteten für die Meldung je einen eigenen
    // Node-Prozess, jeder 1,4 bis 2,5 s. Seither gibt der Runner die Meldung
    // direkt aus. Siehe failingCommand in lib/tools.mjs.
    const where = projekt(t, haengt)
    const run = hook(where)

    assert.equal(run.status, 2, `exit ${run.status}\n${run.stderr}`)
    assert.match(run.stderr, /ddev antwortet nicht/)
    assert.match(run.stderr, /kam nach [\d.]+ s nicht zurück/)
    assert.doesNotMatch(run.stderr, /ddev start/)
    assert.doesNotMatch(run.stderr, /node_modules fehlt/)
    const pid = Number(readFileSync(where.pidFile, 'utf8'))
    assert.ok(pid > 0, `PID ${pid}`)
    assert.ok(!laeuft(pid), `ddev-Aufruf ${pid} läuft nach dem Hook weiter`)
  })
}

test('post-edit: hängt der Mutagen-Sync, meldet der Hook das vor seinem Zeitlimit', (t) => {
  // Erreicht der Lauf das Zeitlimit des Hooks (8 s), lässt der Hook still
  // durch und endet mit Exit 0. Darum wird die Prüfung auf Exit 2 rot. Die
  // Prüfung der Wanduhrzeit (< 12 s) entfiel am 01.12.2026, aus demselben
  // Grund wie beim ddev-Test oben: Unter Last mass sie den Prozessstart mit.
  const where = projekt(t, 'mutagen')
  const run = hook(where)

  assert.equal(run.status, 2, `exit ${run.status}\n${run.stderr}`)
  assert.match(run.stderr, /Mutagen-Sync vor dem Schritt ist gescheitert/)
  assert.match(run.stderr, /ddev mutagen sync hat nach [\d.]+ s nicht geantwortet/)
  assert.match(run.stderr, /ddev mutagen reset/)
  const pid = Number(readFileSync(where.pidFile, 'utf8'))
  assert.ok(pid > 0, `PID ${pid}`)
  assert.ok(!laeuft(pid), `Mutagen-Sync ${pid} läuft nach dem Hook weiter`)
})

test('post-edit: Worktree vor worktree-setup.sh — der Hook lässt still durch', (t) => {
  // Befund aus rankscan-website vom 29.11.2026: node_modules fehlt auf dem
  // Host, ddev läuft für den Haupt-Checkout. Jede neue Datei meldete
  // «node_modules fehlt». Die Meldung betrifft nicht die Datei. Renés
  // Entscheid vom 30.11.2026: post-edit schweigt, das Stop-Gate meldet.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quality-post-edit-setup-')))
  const bin = mkdtempSync(join(tmpdir(), 'quality-fake-ddev-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(bin, { recursive: true, force: true })
  })
  writeFileSync(
    join(dir, 'quality.yml'),
    'version: 1\nlevel: standard\nbaseline: false\ncomponents:\n  - { path: ".", stack: react-ts }\n',
  )
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'app', devDependencies: { prettier: '^3.0.0', oxlint: '^1.0.0' } }),
  )
  writeFileSync(join(dir, 'app.ts'), 'export const a = 1\n')
  writeFileSync(join(dir, 'worktree-setup.sh'), '')
  mkdirSync(join(dir, '.ddev'))
  writeFileSync(join(dir, '.ddev', 'config.yaml'), 'name: haupt\n')
  writeFileSync(
    join(bin, 'ddev'),
    `#!/bin/sh\ncase "$1" in describe) printf '{"raw":{"status":"running","approot":"/anderer/checkout"}}\\n' ;; esac\n`,
  )
  chmodSync(join(bin, 'ddev'), 0o755)

  const run = hook({ dir, path: `${bin}:${process.env.PATH}` })

  assert.equal(run.status, 0, `exit ${run.status}\n${run.stderr}`)
  assert.equal(run.stderr, '')
})
