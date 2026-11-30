import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { failingCommand, findBinary, missingToolHint } from '../lib/tools.mjs'

/** @import { Stack, StackContext, Step } from '../lib/types.mjs' */

/**
 * Python-Stack.
 *
 * ruff übernimmt Formatierung und Linting in einem Werkzeug — es ersetzt
 * black, isort und flake8 und ist schnell genug für den Editor-Hook. Die
 * Typprüfung macht mypy.
 *
 * Anders als bei den JS-Stacks wird hier kein Projekt-Skript aufgerufen:
 * Python kennt keine allgemein übliche Skript-Tabelle wie package.json, und
 * ein Makefile-Ziel zu raten misst still das Falsche.
 */

/** Dateien, in denen eine Werkzeugkonfiguration stehen kann. */
const RUFF_FILES = ['ruff.toml', '.ruff.toml']
const MYPY_FILES = ['mypy.ini', '.mypy.ini']

/**
 * Findet die Konfiguration eines Werkzeugs — als eigene Datei, in setup.cfg
 * oder als `[tool.<name>]`-Abschnitt der pyproject.toml.
 *
 * Die Prüfung ist wichtiger, als sie aussieht: ohne Konfiguration läuft ruff
 * mit einem Minimalregelsatz (E4, E7, E9, F) und mypy ohne jede Strenge. Das
 * Gate wäre grün und prüfte fast nichts — dieselbe Falle, die bei
 * rankscan/application vier Wochen lang eine fremde phpstan.neon aktiv liess.
 *
 * @param {string} dir
 * @param {{ files: string[], section: string }} where
 * @returns {string | null}
 */
function findConfig(dir, { files, section }) {
  const own = files.find((f) => existsSync(join(dir, f)))
  if (own) return own
  /** @type {Array<[string, string]>} */
  const candidates = [
    ['pyproject.toml', `[tool.${section}`],
    ['setup.cfg', `[${section}`],
  ]
  for (const [file, marker] of candidates) {
    const full = join(dir, file)
    if (!existsSync(full)) continue
    try {
      if (readFileSync(full, 'utf8').includes(marker)) return file
    } catch {
      // Unlesbare Datei zählt wie keine — der Schritt sagt es dann.
    }
  }
  return null
}

/**
 * Stellen in pyproject.toml, die Abhängigkeiten deklarieren: eine nicht leere
 * Liste `dependencies`, die Abschnitte für Gruppen und Extras und die
 * Abhängigkeiten von Poetry.
 */
const DECLARES_DEPENDENCIES = [
  /^\s*dependencies\s*=\s*\[\s*["']/m,
  /^\[dependency-groups\]/m,
  /^\[project\.optional-dependencies\]/m,
  /^\[tool\.poetry\.(group\.[^\]]+\.)?(dev-)?dependencies\]/m,
]

/**
 * Die requirements-Dateien mit mindestens einer Anforderung.
 *
 * @param {string} dir
 * @returns {string[]}
 */
function requirementFiles(dir) {
  let names
  try {
    names = readdirSync(dir).filter((f) => /^requirements.*\.txt$/.test(f))
  } catch {
    return []
  }
  return names.filter((name) => {
    try {
      return readFileSync(join(dir, name), 'utf8')
        .split('\n')
        .some((line) => line.trim() && !line.trim().startsWith('#'))
    } catch {
      return false
    }
  })
}

/**
 * Wie man die Abhängigkeiten installiert. uv.lock zeigt uv an. Sonst nimmt
 * der Hinweis die requirements-Datei oder installiert das Projekt selbst.
 *
 * @param {string} dir
 * @param {string[]} requirements
 * @returns {string}
 */
function installCommand(dir, requirements) {
  if (existsSync(join(dir, 'uv.lock'))) return 'uv sync'
  const pip = 'python3 -m venv .venv && .venv/bin/pip install'
  const [first] = requirements
  return first ? `${pip} -r ${first}` : `${pip} -e .`
}

/**
 * Ein Schritt, der scheitert, weil .venv fehlt — sonst null.
 *
 * Ohne .venv entfielen ruff, mypy und pytest still, und ein Projekt bestand
 * das Gate mit "0 Prüfungen bestanden". Das ist eine kaputte Umgebung, keine
 * Entscheidung des Projekts. Der Schritt scheitert deshalb und sagt, wie man
 * installiert.
 *
 * Installiert heisst: es gibt ein .venv in der Komponente oder der
 * Repo-Wurzel, oder ein venv ist aktiviert (VIRTUAL_ENV). Nur in .venv sucht
 * findBinary die Werkzeuge; ein Ordner mit anderem Namen hülfe ihm nicht.
 * Deklariert das Projekt keine Abhängigkeiten, braucht es kein venv. Dann
 * genügen Werkzeuge im PATH, etwa aus pipx oder Homebrew. Fehlt nur ein
 * einzelnes Werkzeug, bleibt es beim Skip.
 *
 * @param {StackContext} ctx
 * @param {string} name
 * @returns {Step | null}
 */
function uninstalledStep(ctx, name) {
  const requirements = requirementFiles(ctx.dir)
  let pyproject = ''
  try {
    pyproject = readFileSync(join(ctx.dir, 'pyproject.toml'), 'utf8')
  } catch {
    // Ohne pyproject.toml zählen nur die requirements-Dateien.
  }
  const declares = requirements.length > 0 || DECLARES_DEPENDENCIES.some((re) => re.test(pyproject))
  if (!declares) return null
  if (process.env.VIRTUAL_ENV) return null
  const bases = [ctx.dir, ctx.root].filter(Boolean)
  if (bases.some((base) => existsSync(join(base, '.venv')))) return null
  return {
    name: `${name} (${ctx.component.path})`,
    ...failingCommand(
      `.venv fehlt (${ctx.component.path}).\nInstallieren mit:  ${installCommand(ctx.dir, requirements)}\n`,
      { setupGap: true },
    ),
    cwd: ctx.dir,
  }
}

const TEST_NAME = /^(test_.*|.*_test)\.py$/

/**
 * Hat die Komponente überhaupt Tests?
 *
 * pytest beendet mit Exit 5, wenn es nichts sammelt — für den Runner ein
 * Fehlschlag. Ein Projekt ohne Tests soll das Gate aber nicht blockieren,
 * sondern den Schritt sichtbar überspringen.
 *
 * @param {string} dir
 * @returns {boolean}
 */
function hasTests(dir) {
  for (const name of ['tests', 'test']) {
    if (existsSync(join(dir, name))) return true
  }
  try {
    return readdirSync(dir).some((f) => TEST_NAME.test(f))
  } catch {
    return false
  }
}

const isTestFile = (/** @type {string} */ f) => TEST_NAME.test(f.split('/').pop() ?? '')

/**
 * Ziel eines Werkzeugs: die geänderten Dateien, sonst das ganze Verzeichnis.
 *
 * ruff prüft genannte Dateien auch dann, wenn exclude sie ausschliesst
 * (geprüft mit ruff 0.17.5). --force-exclude hält exclude auch dort ein.
 * Bleibt keine Datei übrig, endet ruff mit Exit 0 und prüft nicht das
 * ganze Verzeichnis.
 */
const targets = (/** @type {StackContext} */ ctx) =>
  ctx.files?.length ? ['--force-exclude', ...ctx.files] : ['.']

/** @satisfies {Stack} */
export default {
  name: 'python',
  kind: 'py',

  /** @param {StackContext} ctx */
  fmt(ctx) {
    const uninstalled = uninstalledStep(ctx, 'ruff format')
    if (uninstalled) return uninstalled
    const tool = findBinary('ruff', { dir: ctx.dir, root: ctx.root, kind: 'py' })
    if (!tool) return { name: 'ruff format', skip: missingToolHint('ruff', 'py') }
    return {
      name: `ruff format${ctx.check ? ' (prüfend)' : ''} (${ctx.component.path})`,
      cmd: tool,
      args: ['format', ...(ctx.check ? ['--check'] : []), ...targets(ctx)],
      cwd: ctx.dir,
      writes: !ctx.check,
    }
  },

  /** @param {StackContext} ctx */
  lint(ctx) {
    const uninstalled = uninstalledStep(ctx, 'ruff check')
    if (uninstalled) return uninstalled
    const tool = findBinary('ruff', { dir: ctx.dir, root: ctx.root, kind: 'py' })
    if (!tool) return { name: 'ruff check', skip: missingToolHint('ruff', 'py') }
    const config = findConfig(ctx.dir, { files: RUFF_FILES, section: 'ruff' })
    return {
      name: `ruff check (${ctx.component.path})`,
      cmd: tool,
      // --no-fix ist ab `task` ohnehin gesetzt, hier aber immer: der Linter
      // schreibt in keiner Stufe am Code, das tut allein `ruff format`.
      args: ['check', '--no-fix', ...targets(ctx)],
      cwd: ctx.dir,
      note: config
        ? undefined
        : 'keine ruff-Konfiguration gefunden — es gilt der Minimalregelsatz (E4, E7, E9, F)',
    }
  },

  /** @param {StackContext} ctx */
  types(ctx) {
    const uninstalled = uninstalledStep(ctx, 'mypy')
    if (uninstalled) return uninstalled
    const tool = findBinary('mypy', { dir: ctx.dir, root: ctx.root, kind: 'py' })
    if (!tool) return { name: 'mypy', skip: missingToolHint('mypy', 'py') }
    const config = findConfig(ctx.dir, { files: MYPY_FILES, section: 'mypy' })
    if (!config) {
      return {
        name: `mypy (${ctx.component.path})`,
        // Nicht "quality init legt sie an": init schreibt heute nur phpstan.neon.
        // Eine Zusage, die das Werkzeug nicht einloest, ist schlimmer als der
        // Verweis auf die Vorlage.
        skip: 'keine mypy-Konfiguration in der Komponente — Vorlage: configs/mypy.ini des Pakets kopieren',
      }
    }
    // strict ist bei mypy eine Sammeloption. Sie gehoert auf die Befehlszeile
    // und nicht in die Konfiguration, damit dasselbe Projekt unter beiden
    // Profilen laufen kann, ohne dass jemand die Datei tauscht.
    const strict = ctx.config?.level === 'strict' ? ['--strict'] : []
    return {
      name: `mypy${strict.length ? ' (strict)' : ''} (${ctx.component.path})`,
      cmd: tool,
      args: [...strict, '--no-error-summary', ...targets(ctx)],
      cwd: ctx.dir,
    }
  },

  /** @param {StackContext} ctx */
  test(ctx) {
    if (ctx.component.testCommand) {
      const [cmd, ...args] = ctx.component.testCommand.split(' ')
      // Ein eigener Testbefehl kann schreiben, etwa Snapshots.
      return { name: `tests (${ctx.component.path})`, cmd, args, cwd: ctx.dir, writes: true }
    }
    const uninstalled = uninstalledStep(ctx, 'pytest')
    if (uninstalled) return uninstalled
    const tool = findBinary('pytest', { dir: ctx.dir, root: ctx.root, kind: 'py' })
    if (!tool) return { name: 'pytest', skip: missingToolHint('pytest', 'py') }
    if (!hasTests(ctx.dir))
      return { name: 'pytest', skip: 'keine Tests in der Komponente gefunden' }
    // Geaenderte Quelldateien an pytest zu reichen, sammelt keine Tests und
    // endet mit Exit 5. Nur Testdateien zaehlen; ist keine dabei, laeuft die
    // ganze Suite — `test` gibt es ohnehin erst ab der Stufe `task`.
    const changed = ctx.files?.filter(isTestFile) ?? []
    return {
      name: `pytest (${ctx.component.path})`,
      cmd: tool,
      args: ['-q', ...changed],
      cwd: ctx.dir,
    }
  },

  build() {
    return null
  },
}
