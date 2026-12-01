/**
 * Was `--base` in einer vollflächigen Stufe bedeutet.
 *
 * Der Anlass: ein cc-Worktree zweigt von main ab, danach landet auf main ein
 * Format-Fix. Der Zweig trägt die alte, unformatierte Fassung weiter, ohne sie
 * angefasst zu haben. `quality full` prüfte den ganzen Komponenten-Pfad und
 * machte daraus ein rotes Gate — für fremde Arbeit, die beim Merge von selbst
 * verschwindet. Gemessen am 20.09.2026 im rankscan-Worktree
 * `rankscan-filter-matrix-gegenprobe-controller-nach` an
 * `resources/js/pages/Settings/components/PlanSelector.test.tsx`.
 *
 * Geprüft wird über den echten Prozess, nicht über eine importierte Funktion:
 * die Frage ist gerade, welche Dateien am Ende beim Werkzeug ankommen, und das
 * entscheidet sich erst im Zusammenspiel von Stufe, Diff und Stack-Adapter.
 *
 * Das Formatierwerkzeug ist eine Attrappe. Sie hält fest, womit sie aufgerufen
 * wurde, und nennt jede Datei mit dem Wort UNFORMATTED unformatiert. Mit
 * --write entfernt sie das Wort, wie prettier eine Datei umschreibt. Ob
 * prettier richtig formatiert, ist hier nicht die Frage — die Frage ist, was
 * quality ihm übergibt und wie es sein Urteil wertet.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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

const QUALITY = join(dirname(fileURLToPath(import.meta.url)), 'quality')

/** Attrappe statt prettier: nennt ihre Ziele und urteilt nach einem Marker. */
const FAKE_PRETTIER = `#!/usr/bin/env node
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const targets = process.argv.slice(2).filter((a) => !a.startsWith('--'))
process.stdout.write('targets: ' + targets.join(' ') + '\\n')

const walk = (dir) =>
  readdirSync(dir).flatMap((entry) => {
    if (entry === 'node_modules' || entry === '.git') return []
    const path = join(dir, entry)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })

const files = targets.flatMap((t) => (t === '.' ? walk('.').map((f) => f.replace(/^\\.\\//, '')) : [t]))
const bad = files.filter((f) => readFileSync(f, 'utf8').includes('UNFORMATTED'))
if (process.argv.includes('--write')) {
  for (const f of bad) writeFileSync(f, readFileSync(f, 'utf8').replace('UNFORMATTED', 'formatted'))
  process.exit(0)
}
for (const f of bad) process.stdout.write('[warn] ' + f + '\\n')
process.exit(bad.length > 0 ? 1 : 0)
`

const git = (/** @type {string[]} */ args, /** @type {string} */ cwd) =>
  execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] })

/**
 * Baut die Lage nach: Basis-Commit mit unformatierter Altlast, davon ein Zweig
 * mit eigener Arbeit, danach der Format-Fix auf main.
 *
 * @param {object} [args]
 * @param {boolean} [args.eigeneDateiUnformatiert]  ist die Arbeit des Zweigs selbst unformatiert?
 */
function lage({ eigeneDateiUnformatiert = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quality-base-')))
  const schreibe = (/** @type {string} */ name, /** @type {string} */ text) =>
    writeFileSync(join(dir, name), text)

  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', '.bin', 'prettier'), FAKE_PRETTIER)
  chmodSync(join(dir, 'node_modules', '.bin', 'prettier'), 0o755)

  git(['init', '-q', '-b', 'main'], dir)
  git(['config', 'user.email', 'test@example.com'], dir)
  git(['config', 'user.name', 'Test'], dir)

  schreibe(
    'quality.yml',
    'version: 1\nlevel: standard\nbaseline: false\ncomponents:\n  - { path: ".", stack: react-ts }\n',
  )
  schreibe('.gitignore', 'node_modules/\n')
  schreibe('legacy.ts', 'export const legacy = 1 // UNFORMATTED\n')
  schreibe('mine.ts', 'export const mine = 1\n')
  git(['add', '-A'], dir)
  git(['commit', '-qm', 'Basis mit unformatierter Altlast'], dir)

  git(['checkout', '-q', '-b', 'task'], dir)
  schreibe('mine.ts', `export const mine = 2${eigeneDateiUnformatiert ? ' // UNFORMATTED' : ''}\n`)
  git(['commit', '-qam', 'Arbeit des Zweigs'], dir)

  git(['checkout', '-q', 'main'], dir)
  schreibe('legacy.ts', 'export const legacy = 1\n')
  git(['commit', '-qam', 'Format-Fix auf main'], dir)
  git(['checkout', '-q', 'task'], dir)

  return dir
}

/**
 * Führt quality aus und gibt Ausgabe und Exit-Code zurück, ohne zu werfen.
 *
 * @param {string} dir
 * @param {string[]} args
 */
function quality(dir, args) {
  try {
    const output = execFileSync(process.execPath, [QUALITY, ...args], {
      cwd: dir,
      encoding: 'utf8',
      // Ein Push-Lauf der eigenen CI soll hier nicht die GitHub-API fragen.
      env: { ...process.env, NO_COLOR: '1', GITHUB_EVENT_NAME: '' },
    })
    return { output, code: 0 }
  } catch (thrown) {
    // execFileSync wirft bei Exit-Code ungleich 0 einen Fehler mit stdout, stderr und status.
    const err = /** @type {{ stdout?: string, stderr?: string, status?: number | null }} */ (thrown)
    return { output: `${err.stdout ?? ''}${err.stderr ?? ''}`, code: err.status ?? 1 }
  }
}

test('--base: eine Altlast ausserhalb des Zweigs blockiert nicht mehr', () => {
  const dir = lage()
  try {
    const { output, code } = quality(dir, ['task', '--only', 'fmt', '--base', 'main'])

    assert.equal(code, 0, `Gate müsste grün sein, war aber ${code}:\n${output}`)
    // Sichtbar bleibt die Altlast trotzdem — das ist der ganze Zweck.
    assert.match(output, /legacy\.ts/)
    assert.match(output, /Hinweis/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--base: der harte Lauf bekommt genau die Dateien des Zweigs', () => {
  const dir = lage()
  try {
    const { output } = quality(dir, ['task', '--only', 'fmt', '--base', 'main'])

    assert.match(output, /targets: mine\.ts$/m)
    // Und der weiche Lauf sieht weiterhin die ganze Fläche.
    assert.match(output, /targets: \.$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--base: unformatierte eigene Arbeit blockiert weiterhin', () => {
  const dir = lage({ eigeneDateiUnformatiert: true })
  try {
    const { output, code } = quality(dir, ['task', '--only', 'fmt', '--base', 'main'])

    assert.equal(code, 1, `Gate müsste rot sein, war aber ${code}:\n${output}`)
    assert.match(output, /fehlgeschlagen/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ohne --base bleibt die ganze Fläche hart', () => {
  // Ohne Basis weiss quality nicht, was der Anteil dieses Zweigs ist. Dann ist
  // alles sein Anteil — nur so bleibt eine CI ohne --base so streng wie bisher.
  const dir = lage()
  try {
    const { output, code } = quality(dir, ['task', '--only', 'fmt'])

    assert.equal(code, 1, `Gate müsste rot sein, war aber ${code}:\n${output}`)
    assert.match(output, /legacy\.ts/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/*
 * --check: die Stufen während der Arbeit (fix, fast) formatieren sonst
 * schreibend. Der Stop-Hook darf das nicht: lief gerade ein Gate von
 * `cc --integrieren`, wertete agent-desk die geänderte Datei als rotes Gate,
 * oder die Formatierung landete unbemerkt im Merge-Commit.
 */
test('fast ohne --check formatiert schreibend', () => {
  const dir = lage()
  try {
    writeFileSync(join(dir, 'mine.ts'), 'export const mine = 3 // UNFORMATTED\n')
    const { output, code } = quality(dir, ['fast', '--only', 'fmt'])

    assert.equal(code, 0, output)
    assert.doesNotMatch(readFileSync(join(dir, 'mine.ts'), 'utf8'), /UNFORMATTED/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fast --check meldet unformatierte Dateien, statt sie zu ändern', () => {
  const dir = lage()
  try {
    writeFileSync(join(dir, 'mine.ts'), 'export const mine = 3 // UNFORMATTED\n')
    const { output, code } = quality(dir, ['fast', '--only', 'fmt', '--check'])

    assert.equal(code, 1, `Gate müsste rot sein, war aber ${code}:\n${output}`)
    assert.match(output, /mine\.ts/)
    assert.match(readFileSync(join(dir, 'mine.ts'), 'utf8'), /UNFORMATTED/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Gefunden von tsc am 12.10.2026: `STAGES[name]` fand auch geerbte
// Eigenschaften. `quality constructor` lief dann mit einer Funktion als Stufe
// weiter und brach mit einem TypeError ab, statt die Stufe abzulehnen.
test('eine Stufe namens constructor ist unbekannt und kein Absturz', () => {
  const dir = lage()
  try {
    for (const name of ['constructor', 'toString']) {
      const { output, code } = quality(dir, [name])
      assert.equal(code, 2, `"${name}" müsste mit 2 enden, war aber ${code}:\n${output}`)
      assert.match(output, new RegExp(`Unbekannt: "${name}"`))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Gemeldet am 18.10.2026: Agents leiten die Ausgabe um und sehen das Ende
// nicht. Ein Exit direkt nach dem letzten Write verwarf auf macOS, was noch in
// der Pipe-Warteschlange lag — ausgerechnet die Zusammenfassung. Der Leser
// beginnt hier absichtlich spät, sonst leert er die Pipe rechtzeitig.
test('die Zusammenfassung kommt auch beim langsamen Leser an', () => {
  const dir = lage({ eigeneDateiUnformatiert: true })
  try {
    // Ein Werkzeug mit viel Ausgabe, wie eine grosse Testsuite.
    writeFileSync(
      join(dir, 'node_modules', '.bin', 'prettier'),
      "#!/usr/bin/env node\nprocess.stdout.write(('[warn] x'.repeat(12) + '\\n').repeat(20000))\nprocess.exitCode = 1\n",
    )
    const skript = `set -o pipefail; NO_COLOR=1 node "${QUALITY}" task --only fmt | (sleep 1; cat)`
    let output = ''
    let code = 0
    try {
      output = execFileSync('bash', ['-c', skript], {
        cwd: dir,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
    } catch (thrown) {
      const err = /** @type {{ stdout?: string, status?: number | null }} */ (thrown)
      output = err.stdout ?? ''
      code = err.status ?? 1
    }

    assert.equal(code, 1)
    assert.match(output, /── quality task --only fmt/)
    assert.match(output, /Prüfungen fehlgeschlagen: prettier/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gate startet nie init, auch bevor es umgesetzt ist', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quality-gate-init-')))
  git(['init', '-q', '-b', 'main'], dir)
  const { output } = quality(dir, ['gate'])
  assert.doesNotMatch(output, /init misst selbst/)
  rmSync(dir, { recursive: true, force: true })
})

/*
 * Ab v0.2.48 braucht der Tamper-Job im Push-Lauf `permissions: actions: read`.
 * Ein Update von quality ändert beim Konsumenten nur das Lockfile. Das lokale
 * Gate warnt darum vor dem Push, ohne den Exit-Code zu ändern (01.12.2026).
 */
test('tamper warnt vor einem Workflow ohne actions: read und bleibt grün', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quality-rechte-')))
  try {
    git(['init', '-q', '-b', 'main'], dir)
    git(['config', 'user.email', 'test@example.com'], dir)
    git(['config', 'user.name', 'Test'], dir)
    writeFileSync(
      join(dir, 'quality.yml'),
      'version: 1\nlevel: standard\nbaseline: false\ncomponents:\n  - { path: ".", stack: react-ts }\n',
    )
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
    writeFileSync(
      join(dir, '.github', 'workflows', 'ci.yml'),
      'on:\n  push:\njobs:\n  quality:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n' +
        '    steps:\n      - name: Tamper-Check\n        env:\n          GITHUB_TOKEN: x\n' +
        '        run: vendor/bin/quality tamper --base "$BASE"\n',
    )
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'Basis'], dir)

    const { output, code } = quality(dir, ['tamper'])

    assert.equal(code, 0, output)
    assert.match(output, /\.github\/workflows\/ci\.yml, Job quality/)
    assert.match(output, /actions: read/)
    assert.match(output, /Quality-Exception/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
