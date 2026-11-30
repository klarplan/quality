import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'
import {
  JS_LOCKFILES,
  LINT_STRICT_FLAG,
  containerNodeModules,
  ddevStartHint,
  ddevTimeout,
  ddevUnresponsive,
  failingCommand,
  findBinary,
  findDdevRoot,
  hasOnPath,
  hostInstalled,
  jsCommand,
  lintStrictArgs,
  missingToolHint,
  packageManagerFor,
  readJson,
  scriptCommand,
} from '../lib/tools.mjs'
import { APPS_SCRIPT } from '../lib/files.mjs'

/** @import { Stack, StackContext, Step } from '../lib/types.mjs' */

/**
 * TypeScript-Stacks (react-ts, next-ts, node-ts).
 *
 * Der Linter des Projekts wird bewusst nicht ersetzt: adboard nutzt oxlint,
 * andere eslint-config-next. Existiert ein "lint"-Skript, wird es aufgerufen;
 * sonst greift oxlint, falls vorhanden. Beigesteuert wird nur, was fehlt —
 * Formatierung und tsconfig-Basis.
 */

/**
 * @param {string} dir
 * @returns {Record<string, string>}
 */
function packageScripts(dir) {
  return readJson(join(dir, 'package.json'))?.scripts ?? {}
}

/**
 * Wie man die Abhängigkeiten installiert. npm ci bricht ohne Lockfile ab;
 * dann bleibt npm install.
 *
 * @param {StackContext} ctx
 * @returns {string}
 */
function installCommand(ctx) {
  const pm = packageManagerFor(ctx.dir, ctx.root) ?? 'npm'
  if (pm === 'pnpm') return 'pnpm install'
  if (pm === 'yarn') return 'yarn install'
  const bases = [ctx.dir, ctx.root].filter(Boolean)
  const locked = bases.some((base) => JS_LOCKFILES.some((f) => existsSync(join(base, f))))
  return locked ? 'npm ci' : 'npm install'
}

/**
 * Ein Schritt, der scheitert, weil node_modules fehlt — sonst null.
 *
 * Ohne node_modules endete ein npm-Skript mit exit 127 und
 * "sh: eslint: command not found". prettier und tsc entfielen still, und ein
 * Projekt ohne Skripte bestand das Gate mit null Prüfungen. Das ist eine
 * kaputte Umgebung, keine Entscheidung des Projekts. Der Schritt scheitert
 * deshalb und sagt, wie man installiert.
 *
 * Installiert heisst: auf dem Host (siehe hostInstalled) oder im laufenden
 * ddev-Container. rankscan-website legt node_modules nur im Container an.
 * Ein npm ci auf dem Host störte dort die Linux-Bindings nicht, wäre aber
 * eine zweite, unnötige Installation. Die Schritte laufen dann im Container.
 *
 * Fehlt nur ein einzelnes Werkzeug, bleibt es beim Skip: dann nutzt das
 * Projekt es nicht.
 *
 * @param {StackContext} ctx
 * @param {string} name
 * @returns {Step | null}
 */
function uninstalledStep(ctx, name) {
  if (hostInstalled(ctx.dir, ctx.root)) return null
  if (containerNodeModules(ctx.dir, ctx.root)?.installed) return null
  const ddevRoot = findDdevRoot(ctx.dir)
  // Ein Timeout sagt nichts über node_modules. Siehe ddevUnresponsive.
  const silent = ddevRoot ? ddevUnresponsive(ddevRoot) : null
  if (silent) {
    return { name: `${name} (${ctx.component.path})`, ...failingCommand(silent), cwd: ctx.dir }
  }
  // In einem ddev-Projekt kommt der ddev-Hinweis zuerst. Dort gehört
  // node_modules oft nur in den Container, etwa in rankscan-website.
  const host = `Installieren mit:  ${installCommand(ctx)}\n`
  const how = ddevRoot
    ? `Liegt node_modules nur im ddev-Container: ${ddevStartHint(ddevRoot)}` +
      `Sonst auf dem Host. ${host}`
    : host
  return {
    name: `${name} (${ctx.component.path})`,
    ...failingCommand(`node_modules fehlt (${ctx.component.path}).\n${how}`, { setupGap: true }),
    cwd: ctx.dir,
  }
}

/**
 * Findet ein JS-Werkzeug auf dem Host oder, wenn node_modules nur dort liegt,
 * im ddev-Container. Der Container wird nur befragt, wenn der Host nichts
 * installiert hat.
 *
 * @param {string} name
 * @param {StackContext} ctx
 * @returns {string | null}
 */
function jsBinary(name, ctx) {
  const host = findBinary(name, { dir: ctx.dir, root: ctx.root, kind: 'js' })
  if (host || hostInstalled(ctx.dir, ctx.root)) return host
  return containerNodeModules(ctx.dir, ctx.root)?.bin(name) ?? null
}

/**
 * Ruft ein Skript des Projekts auf — mit dem Paketmanager des Projekts.
 *
 * Fehlt dieser Paketmanager im PATH, läuft das Skript mit npm weiter und der
 * Schritt sagt es. Ein abgebrochener Schritt wäre hier der schlechtere
 * Tausch: das Skript selbst läuft auch unter npm, nur die Umgebung stimmt
 * nicht ganz.
 *
 * @param {string} script
 * @param {StackContext} ctx
 * @param {string} label
 * @param {string[]} [extraArgs]
 * @returns {Step}
 */
function runScript(script, ctx, label, extraArgs = []) {
  const wanted = packageManagerFor(ctx.dir, ctx.root) ?? 'npm'
  const pm = hasOnPath(wanted) ? wanted : 'npm'
  const { cmd, args } = scriptCommand(pm, script, extraArgs)
  return {
    name: `${label} (${ctx.component.path})`,
    ...jsCommand(cmd, args, ctx.dir, ctx.root),
    cwd: ctx.dir,
    note: pm === wanted ? undefined : `${wanted} fehlt im PATH — das Skript läuft mit npm`,
    // Was ein Skript des Projekts tut, weiss quality nicht. "eslint --fix"
    // oder ein Build schreiben Dateien. Siehe Step.writes.
    writes: true,
  }
}

/**
 * Das lint-Skript des Projekts, unter "strict" um die passende Option
 * ergänzt. Erkennt das Framework den Linter nicht, bleibt das Skript
 * unverändert und der Schritt meldet, dass strict hier nicht greift.
 *
 * @param {StackContext} ctx
 * @param {string} scriptText
 * @returns {Step}
 */
function lintScript(ctx, scriptText) {
  const strict = ctx.config?.level === 'strict'
  const extra = strict ? lintStrictArgs(scriptText) : null
  const step = runScript('lint', ctx, 'lint', extra ?? [])
  if (strict && !extra) {
    step.note = 'strict nicht erzwungen — Linter im lint-Skript nicht erkannt'
  }
  return step
}

/**
 * Ungetrackte Pfade, die nur .git/info/exclude ausschliesst, relativ zu dir.
 *
 * Das Board legt WORKER.md in jedem Worktree an und schliesst sie dort aus.
 * prettier liest nur .gitignore und .prettierignore und prüfte die Datei sonst
 * mit. --ignore-path hilft nicht: prettier löst die Muster relativ zu
 * .git/info auf. Ein Muster wie "/WORKER.md" griffe dann nie, und ein Muster,
 * das auf einen Elternordner des Worktrees passt, nähme alles aus der Prüfung.
 * Deshalb wertet git die Muster aus und liefert konkrete Pfade.
 *
 * --directory fasst einen ganz ausgeschlossenen Ordner zu einem Eintrag mit
 * Schrägstrich am Ende zusammen. Ohne die Option listete git in resplan jede
 * Datei unter node_modules einzeln: über 1 MB Ausgabe und zu viele Argumente
 * für den prettier-Aufruf. Trifft ein Dateimuster wie "*.log" jede Datei eines
 * ungetrackten Ordners, listet git den Ordner und dazu jede Datei. Die Dateien
 * unter einem gelisteten Ordner fallen deshalb weg, und der Puffer ist gross
 * genug für eine solche Ausgabe.
 *
 * Ohne git oder ausserhalb eines Repos ist die Liste leer. Jeder andere Fehler
 * von git nennt in `problem` den Grund, denn die ausgeschlossenen Dateien
 * landen dann wieder in der Prüfung.
 *
 * @param {string} dir
 * @returns {{ paths: string[], problem?: string }}
 */
function excludedByGit(dir) {
  /** @param {string[]} args */
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 64 * 1024 * 1024,
      // Englische Meldungen: "not a git repository" ist sonst nicht erkennbar.
      env: { ...process.env, LC_ALL: 'C' },
    })
  try {
    // Im verknüpften Worktree liegt info/exclude im gemeinsamen git-Verzeichnis.
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()
    const exclude = join(common, 'info', 'exclude')
    if (!existsSync(exclude)) return { paths: [] }
    const out = git([
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--directory',
      `--exclude-from=${exclude}`,
    ])
    const paths = out.split('\0').filter(Boolean)
    const folders = paths.filter((p) => p.endsWith('/'))
    return { paths: paths.filter((p) => !folders.some((f) => p !== f && p.startsWith(f))) }
  } catch (error) {
    const reason = /** @type {NodeJS.ErrnoException & { stderr?: string }} */ (error)
    if (reason.code === 'ENOENT') return { paths: [] }
    const stderr = reason.stderr?.trim() ?? ''
    if (stderr.includes('not a git repository')) return { paths: [] }
    const detail = stderr.split('\n')[0] || reason.code || reason.message
    return { paths: [], problem: `.git/info/exclude nicht ausgewertet (${detail})` }
  }
}

/**
 * Version eines Pakets neben seinem Binary in node_modules/.bin.
 *
 * Liegt node_modules nur im ddev-Container, fehlt package.json auf dem Host.
 * Dann liest der Container die Version. Sonst fielen Optionen weg, die von
 * der Version abhängen (Review-Befund vom 16.11.2026).
 *
 * @param {string} bin Pfad zu node_modules/.bin/<name>
 * @param {string} name
 * @param {StackContext} ctx
 * @returns {number[] | null} [major, minor, patch] oder null, wenn unbekannt
 */
function packageVersion(bin, name, ctx) {
  const host = readJson(join(dirname(dirname(bin)), name, 'package.json'))?.version
  const version =
    host ??
    (hostInstalled(ctx.dir, ctx.root)
      ? null
      : containerNodeModules(ctx.dir, ctx.root)?.version(name))
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ''))
  return match ? match.slice(1).map(Number) : null
}

/**
 * Liegt eslint nur im ddev-Container?
 *
 * @param {StackContext} ctx
 */
function inContainer(ctx) {
  return !hostInstalled(ctx.dir, ctx.root) && Boolean(containerNodeModules(ctx.dir, ctx.root))
}

/**
 * @param {number[] | null} version
 * @param {number[]} minimum
 */
function atLeast(version, minimum) {
  if (!version) return false
  for (let i = 0; i < minimum.length; i++) {
    const have = version[i] ?? 0
    const need = minimum[i] ?? 0
    if (have !== need) return have > need
  }
  return true
}

/**
 * Nutzt eslint eine Flat Config? Nur dann kennt es --no-warn-ignored.
 * Mit .eslintrc bricht eslint bei der Option ab (geprüft mit 8.57.1 und 9.39.5).
 * Ist die Lage unklar, gilt nein: dann bleibt der Aufruf wie bisher.
 *
 * Liegt eslint nur im ddev-Container, liest packageVersion die Version dort.
 * Bleibt sie unbekannt, gilt ebenfalls nein. Ein eslint vor 8.57 bräche
 * sonst an der Option ab, auch mit eslint.config.*.
 *
 * @param {string} bin
 * @param {StackContext} ctx
 */
function eslintUsesFlatConfig(bin, ctx) {
  const env = process.env.ESLINT_USE_FLAT_CONFIG
  if (env === 'false') return false
  const version = packageVersion(bin, 'eslint', ctx)
  if (!version || !atLeast(version, [8, 57, 0])) return false
  if (atLeast(version, [9, 0, 0])) return true
  if (env === 'true') return true
  return [ctx.dir, ctx.root].some(
    (base) =>
      base &&
      ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs'].some((f) =>
        existsSync(join(base, f)),
      ),
  )
}

/**
 * Fragt eslint im .eslintrc-Modus, welche Dateien es nicht ignoriert.
 *
 * Mit .eslintrc kennt eslint keine Option gegen die Warnung bei ignorierten
 * Dateien. quality filtert deshalb vorab über isPathIgnored aus der API des
 * Projekt-eslint. So gelten .eslintignore und ignorePatterns genau wie bei
 * eslint selbst (geprüft mit 8.57.1 und 9.39.5).
 *
 * Liegt eslint nur im ddev-Container, läuft die Abfrage dort. Host-node
 * fände das Paket nicht und gäbe alle Dateien ungefiltert zurück. Dann warnt
 * eslint bei jeder ignorierten Datei, und unter strict ist der Schritt rot
 * (Review-Befund vom 16.11.2026).
 *
 * @param {string} bin
 * @param {StackContext} ctx
 * @param {string[]} files
 * @returns {string[]} die nicht ignorierten Dateien; bei einem Fehler alle
 */
function eslintrcKeeps(bin, ctx, files) {
  const script = `
    const { createRequire } = require('node:module')
    const { resolve } = require('node:path')
    const [pkg, ...files] = process.argv.slice(1)
    const api = createRequire(resolve(pkg))('eslint')
    ;(async () => {
      const ESLint = api.loadESLint ? await api.loadESLint({ useFlatConfig: false }) : api.ESLint
      const eslint = new ESLint({ cwd: process.cwd() })
      const keep = []
      for (const f of files) if (!(await eslint.isPathIgnored(f))) keep.push(f)
      process.stdout.write(JSON.stringify(keep))
    })().catch(() => process.exit(2))
  `
  const pkg = join(dirname(dirname(bin)), 'eslint', 'package.json')
  // Im Container gilt der Pfad relativ zur Komponente, wie bei ddevExec.
  const call = inContainer(ctx)
    ? jsCommand(
        'node',
        ['-e', script, relative(ctx.dir, pkg).split(sep).join(posix.sep), ...files],
        ctx.dir,
        ctx.root,
      )
    : { cmd: process.execPath, args: ['-e', script, pkg, ...files] }
  try {
    const out = execFileSync(call.cmd, call.args, {
      cwd: ctx.dir,
      encoding: 'utf8',
      stdio: 'pipe',
      // Im Container gilt das ddev-Budget, im Post-Edit-Hook also 2 s.
      timeout: call.cmd === 'ddev' ? ddevTimeout() : 15_000,
    })
    // Ein pre-exec-Hook von ddev schreibt mitunter Zeilen vor das Ergebnis.
    const keep = JSON.parse(out.trim().split('\n').at(-1) ?? '')
    if (Array.isArray(keep) && keep.every((f) => files.includes(f))) return keep
  } catch {
    // Unklare Lage: alle Dateien prüfen, das Gate bleibt so hart wie bisher.
  }
  return files
}

/**
 * Optionen und Dateien im Datei-Lauf. Beide Linter halten ihre Ignores auch
 * bei genannten Dateien ein. Ohne Zusatz würde der Lauf trotzdem rot:
 * - eslint warnt bei jeder ignorierten Datei. Unter strict (--max-warnings=0)
 *   macht die Warnung den Lauf rot. Mit Flat Config hilft --no-warn-ignored,
 *   mit .eslintrc filtert quality vorab (eslintrcKeeps).
 * - oxlint endet ab 1.60.0 mit Exit 1, wenn nach den Ignores keine Datei
 *   bleibt. Ältere Versionen enden dann mit 0 und kennen die Option nicht.
 * Dateien innerhalb der Prüffläche prüfen beide weiterhin voll.
 *
 * @type {Record<'oxlint' | 'eslint', (bin: string, ctx: StackContext, files: string[]) => { options: string[], files: string[] }>}
 */
const LINT_FILE_RUN = {
  oxlint: (bin, ctx, files) => ({
    options: atLeast(packageVersion(bin, 'oxlint', ctx), [1, 60, 0])
      ? ['--no-error-on-unmatched-pattern']
      : [],
    files,
  }),
  eslint: (bin, ctx, files) =>
    eslintUsesFlatConfig(bin, ctx)
      ? { options: ['--no-warn-ignored'], files }
      : { options: [], files: eslintrcKeeps(bin, ctx, files) },
}

/**
 * Ein Pfad aus excludedByGit als prettier-Negation. Ein Ordner braucht "/**":
 * prettier wertet "!ordner/" nicht aus und prüfte den Inhalt weiter.
 *
 * @param {string} path
 * @returns {string}
 */
function negation(path) {
  return path.endsWith('/') ? `!${escapeGlob(path)}**` : `!${escapeGlob(path)}`
}

/**
 * Maskiert die Zeichen, die prettier in einem Argument als Glob liest.
 *
 * @param {string} path
 * @returns {string}
 */
function escapeGlob(path) {
  return path.replace(/[\\*?[\]{}()!+@]/g, '\\$&')
}

/** @satisfies {Stack} */
export default {
  name: 'react-ts',
  kind: 'js',

  /** @param {StackContext} ctx */
  fmt(ctx) {
    const uninstalled = uninstalledStep(ctx, 'prettier')
    if (uninstalled) return uninstalled
    const tool = jsBinary('prettier', ctx)
    if (!tool) return { name: 'prettier', skip: missingToolHint('prettier', 'js') }
    const { paths: excluded, problem } = excludedByGit(ctx.dir)
    // Ein Eintrag mit "/" am Ende steht für den ganzen Ordner.
    /** @param {string} f */
    const isExcluded = (f) => excluded.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p))
    const targets = ctx.files?.length
      ? ctx.files.filter((f) => !isExcluded(f))
      : ['.', ...excluded.map(negation)]
    if (targets.length === 0)
      return { name: 'prettier', skip: 'nur Dateien aus .git/info/exclude', nothingToDo: true }
    return {
      name: `prettier${ctx.check ? ' (prüfend)' : ''} (${ctx.component.path})`,
      ...jsCommand(
        tool,
        [ctx.check ? '--check' : '--write', '--ignore-unknown', ...targets],
        ctx.dir,
        ctx.root,
      ),
      cwd: ctx.dir,
      note: problem,
      writes: !ctx.check,
    }
  },

  /** @param {StackContext} ctx */
  lint(ctx) {
    const uninstalled = uninstalledStep(ctx, 'lint')
    if (uninstalled) return uninstalled
    // Sind einzelne Dateien gemeint (Editor-Hook), muss der Linter direkt
    // aufgerufen werden: ein npm-Skript nimmt keine Dateiargumente entgegen
    // und würde jedes Mal das ganze Projekt prüfen — im Hook-Betrieb wäre das
    // um Grössenordnungen zu teuer und dazu das falsche Ergebnis.
    const wantsFiles = Boolean(ctx.files?.length)
    const scripts = packageScripts(ctx.dir)

    if (!wantsFiles && scripts.lint) return lintScript(ctx, scripts.lint)

    // Beide Linter melden Regelverstösse standardmässig als Warnung und
    // beenden mit 0 — ein Gate, das darauf hört, meldet nie etwas. Unter
    // "strict" zählen Warnungen deshalb als Fehler.
    const strict = ctx.config?.level === 'strict'
    // oxlint liest keine .gs-Dateien (geprüft mit 1.87.0, keine Option für
    // weitere Endungen). Mit --no-error-on-unmatched-pattern endete der Lauf
    // dann ohne Ausgabe grün. Mit .gs im Datei-Lauf zählt deshalb nur eslint.
    const needsEslint = wantsFiles && Boolean(ctx.files?.some((f) => f.endsWith(APPS_SCRIPT)))
    /** @type {Array<['oxlint' | 'eslint', string[]]>} */
    const linters = [
      ['oxlint', []],
      ['eslint', ['.']],
    ]
    for (const [tool, fallbackArgs] of linters) {
      if (needsEslint && tool === 'oxlint') continue
      const bin = jsBinary(tool, ctx)
      if (bin) {
        const name = `${tool} (${ctx.component.path})`
        const run = wantsFiles && ctx.files ? LINT_FILE_RUN[tool](bin, ctx, ctx.files) : null
        // Kein Rückfall auf das ganze Projekt, wenn eslint alle Dateien ignoriert.
        if (run && run.files.length === 0)
          return { name, skip: `nur Dateien, die ${tool} ignoriert`, nothingToDo: true }
        return {
          name,
          ...jsCommand(
            bin,
            [
              ...(strict ? [LINT_STRICT_FLAG[tool]] : []),
              ...(run ? [...run.options, ...run.files] : fallbackArgs),
            ],
            ctx.dir,
            ctx.root,
          ),
          cwd: ctx.dir,
        }
      }
    }

    if (needsEslint && jsBinary('oxlint', ctx)) {
      return {
        name: `oxlint (${ctx.component.path})`,
        ...failingCommand(
          `oxlint liest keine .gs-Dateien (${ctx.component.path}).\n` +
            'Installiere eslint mit einer Config für **/*.gs, dann prüft quality die Datei damit.\n',
        ),
        cwd: ctx.dir,
      }
    }

    // Kein eigenes Binary auffindbar: dann ist das Projekt-Skript besser als nichts.
    if (scripts.lint) return lintScript(ctx, scripts.lint)
    return { name: 'lint', skip: 'kein lint-Skript, oxlint oder eslint gefunden' }
  },

  /** @param {StackContext} ctx */
  types(ctx) {
    const uninstalled = uninstalledStep(ctx, 'tsc')
    if (uninstalled) return uninstalled
    const tool = jsBinary('tsc', ctx)
    if (!tool) return { name: 'tsc', skip: missingToolHint('tsc', 'js') }
    // Projektreferenzen (tsconfig.app.json / tsconfig.node.json) brauchen den
    // Build-Modus; ohne sie genügt --noEmit auf der Wurzelkonfiguration.
    const hasReferences = (() => {
      const file = join(ctx.dir, 'tsconfig.json')
      if (!existsSync(file)) return false
      return /"references"\s*:/.test(readFileSync(file, 'utf8'))
    })()
    return {
      name: `tsc (${ctx.component.path})`,
      ...jsCommand(tool, hasReferences ? ['-b', '--noEmit'] : ['--noEmit'], ctx.dir, ctx.root),
      cwd: ctx.dir,
    }
  },

  /** @param {StackContext} ctx */
  test(ctx) {
    if (ctx.component.testCommand) {
      // split liefert immer mindestens ein Element.
      const [cmd, ...args] = /** @type {[string, ...string[]]} */ (
        ctx.component.testCommand.split(' ')
      )
      return {
        name: `tests (${ctx.component.path})`,
        ...jsCommand(cmd, args, ctx.dir, ctx.root),
        cwd: ctx.dir,
        // Ein eigener Testbefehl kann schreiben, etwa Snapshots.
        writes: true,
      }
    }
    const uninstalled = uninstalledStep(ctx, 'tests')
    if (uninstalled) return uninstalled
    const vitest = jsBinary('vitest', ctx)
    if (vitest) {
      // Im Datei-Lauf fährt vitest nur die Tests, die von den Dateien abhängen.
      // Dafür gibt es den Befehl related, --run schaltet den Watch-Modus ab.
      // Eine Option `run --related` kennt vitest nicht: der Aufruf endet mit
      // CACError (gemessen mit 0.34.6 bis 5.0.5). Findet related keinen
      // Test, endet vitest mit 0.
      const args = ctx.files?.length ? ['related', '--run', ...ctx.files] : ['run']
      return {
        name: `vitest (${ctx.component.path})`,
        ...jsCommand(vitest, args, ctx.dir, ctx.root),
        cwd: ctx.dir,
      }
    }
    const scripts = packageScripts(ctx.dir)
    if (scripts.test) return runScript('test', ctx, 'tests')
    return { name: 'tests', skip: 'weder vitest noch ein test-Skript gefunden' }
  },

  /** @param {StackContext} ctx */
  build(ctx) {
    const scripts = packageScripts(ctx.dir)
    if (!scripts.build) return { name: 'build', skip: 'kein build-Skript' }
    const uninstalled = uninstalledStep(ctx, 'build')
    if (uninstalled) return uninstalled
    return runScript('build', ctx, 'build')
  },
}
