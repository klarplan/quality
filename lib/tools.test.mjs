import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  LINT_STRICT_FLAG,
  ddevStartHint,
  failingCommand,
  findBinary,
  jsCommand,
  lintStrictArgs,
  missingToolHint,
  nodeModulesPlatform,
  packageManagerFrom,
  scriptCommand,
} from './tools.mjs'

test('Paketmanager: das Feld packageManager schlägt das Lockfile', () => {
  // Gemessen an resplan: package.json nennt "pnpm@9.12.0". Corepack liest
  // genau dieses Feld — es nennt die Absicht, das Lockfile nur die Folge.
  assert.equal(packageManagerFrom({ declared: 'pnpm@9.12.0' }), 'pnpm')
  assert.equal(
    packageManagerFrom({ declared: 'pnpm@9.12.0', lockfiles: ['package-lock.json'] }),
    'pnpm',
  )
  assert.equal(packageManagerFrom({ declared: 'yarn@4.1.0' }), 'yarn')
})

test('Paketmanager: unbekannte Angaben zählen nicht als Entscheidung', () => {
  assert.equal(packageManagerFrom({ declared: 'bun@1.1.0' }), null)
  assert.equal(packageManagerFrom({ declared: '' }), null)
  assert.equal(packageManagerFrom({ declared: null, lockfiles: ['pnpm-lock.yaml'] }), 'pnpm')
})

test('Paketmanager: ohne jedes Signal entscheidet nichts', () => {
  // null und nicht "npm": "nichts entschied" ist eine andere Aussage, und
  // jeder Aufrufer setzt seinen eigenen Standard. jsAuditCommand macht daraus
  // "kein Lockfile", der Stack-Adapter macht daraus npm.
  assert.equal(packageManagerFrom(), null)
  assert.equal(packageManagerFrom({}), null)
})

test('Paketmanager: npm gewinnt, wenn zwei Lockfiles nebeneinander liegen', () => {
  assert.equal(packageManagerFrom({ lockfiles: ['pnpm-lock.yaml', 'package-lock.json'] }), 'npm')
  assert.equal(packageManagerFrom({ lockfiles: ['package-lock.json', 'pnpm-lock.yaml'] }), 'npm')
  assert.equal(packageManagerFrom({ lockfiles: ['npm-shrinkwrap.json'] }), 'npm')
  assert.equal(packageManagerFrom({ lockfiles: ['yarn.lock'] }), 'yarn')
})

test('Skript-Aufruf: npm braucht das "--", pnpm darf es nicht bekommen', () => {
  // Gemessen am 20.08.2026, npm 11.12.1 und pnpm 9.12, an resplans lint-Skript:
  //   npm  run --silent lint --version     -> npm meldet 11.12.1 (SEINE Version)
  //   npm  run --silent lint -- --version  -> eslint meldet v9.39.4
  //   pnpm run --silent lint --version     -> eslint meldet v9.39.4
  //   pnpm run --silent lint -- --version  -> eslint bekommt "--" als Dateimuster
  assert.deepEqual(scriptCommand('npm', 'lint', ['--max-warnings=0']), {
    cmd: 'npm',
    args: ['run', '--silent', 'lint', '--', '--max-warnings=0'],
  })
  assert.deepEqual(scriptCommand('pnpm', 'lint', ['--max-warnings=0']), {
    cmd: 'pnpm',
    args: ['run', '--silent', 'lint', '--max-warnings=0'],
  })
})

test('Skript-Aufruf: ohne Zusatzargumente steht nirgends ein "--"', () => {
  assert.deepEqual(scriptCommand('npm', 'build'), {
    cmd: 'npm',
    args: ['run', '--silent', 'build'],
  })
  assert.deepEqual(scriptCommand('pnpm', 'build'), {
    cmd: 'pnpm',
    args: ['run', '--silent', 'build'],
  })
})

test('Skript-Aufruf: yarn bekommt kein --silent', () => {
  // yarn berry kennt die Option nicht. Kein Standout-Projekt nutzt yarn —
  // dieser Zweig ist ungetestet in der Praxis und deshalb bewusst schmal.
  assert.deepEqual(scriptCommand('yarn', 'lint', ['--max-warnings=0']), {
    cmd: 'yarn',
    args: ['run', 'lint', '--max-warnings=0'],
  })
})

test('Skript-Aufruf: ein unbekannter Paketmanager fällt auf npm zurück', () => {
  assert.equal(scriptCommand(null, 'lint').cmd, 'npm')
  assert.equal(scriptCommand('bun', 'lint').cmd, 'npm')
})

test('Linter-Schärfe: die bekannten Linter werden erkannt', () => {
  assert.deepEqual(lintStrictArgs('eslint .'), [LINT_STRICT_FLAG.eslint])
  assert.deepEqual(lintStrictArgs('oxlint'), [LINT_STRICT_FLAG.oxlint])
  assert.deepEqual(lintStrictArgs('oxlint --type-aware src'), [LINT_STRICT_FLAG.oxlint])
  // "next lint" reicht eslint-Optionen durch, enthält aber nicht "eslint".
  assert.deepEqual(lintStrictArgs('next lint'), [LINT_STRICT_FLAG.eslint])
  assert.deepEqual(lintStrictArgs('./node_modules/.bin/eslint src'), [LINT_STRICT_FLAG.eslint])
})

test('Linter-Schärfe: "expo lint" bekommt die eslint-Option', () => {
  // "expo lint" reicht eslint-Optionen durch, enthält aber nicht "eslint".
  assert.deepEqual(lintStrictArgs('expo lint'), [LINT_STRICT_FLAG.eslint])
  assert.deepEqual(lintStrictArgs('npx expo lint src'), [LINT_STRICT_FLAG.eslint])
})

test('Linter-Schärfe: "expo lint" mit gesetzter Grenze bekommt keine zweite', () => {
  // expo liest --max-warnings selbst. Bei doppelter Angabe wird der Wert NaN,
  // und expo lässt die Option ganz weg: eslint liefe ohne Grenze.
  assert.deepEqual(lintStrictArgs('expo lint --max-warnings 0'), [])
  assert.deepEqual(lintStrictArgs('expo lint --max-warnings=0'), [])
  assert.equal(lintStrictArgs('expo lint --max-warnings 5'), null)
})

test('Linter-Schärfe: eslint mit gesetzter Grenze bekommt trotzdem die Option', () => {
  // eslint nimmt bei doppelter Angabe den letzten Wert, und quality hängt
  // hinten an (gemessen am 10.12.2026 mit eslint 9.39.4). Das Skript läuft
  // also scharf, auch mit eigener Grenze 5. Anders als bei "expo lint".
  assert.deepEqual(lintStrictArgs('eslint . --max-warnings 0'), [LINT_STRICT_FLAG.eslint])
  assert.deepEqual(lintStrictArgs('eslint . --max-warnings 5'), [LINT_STRICT_FLAG.eslint])
})

test('Linter-Schärfe: verkettete Skripte bleiben unangetastet', () => {
  // Ein weitergereichtes Argument landet nur beim LETZTEN Befehl der Kette.
  // Halb scharf ist schlechter als offen nicht scharf: es erzeugt dasselbe
  // gruene Haekchen, sagt aber weniger.
  assert.equal(lintStrictArgs('eslint . && stylelint "**/*.css"'), null)
  assert.equal(lintStrictArgs('eslint .; prettier --check .'), null)
  assert.equal(lintStrictArgs('eslint --format json . | tee lint.json'), null)
})

test('Linter-Schärfe: unbekannte Skripte melden null statt zu raten', () => {
  assert.equal(lintStrictArgs('biome check .'), null)
  assert.equal(lintStrictArgs('tsc --noEmit'), null)
  assert.equal(lintStrictArgs(''), null)
  assert.equal(lintStrictArgs(undefined), null)
})

test('Werkzeugsuche: jeder Stack hat sein eigenes Installationsverzeichnis', () => {
  const root = mkdtempSync(join(tmpdir(), 'quality-bin-'))
  try {
    /** @type {Array<[string, string]>} */
    const installs = [
      ['vendor/bin', 'pint'],
      ['node_modules/.bin', 'prettier'],
      ['.venv/bin', 'ruff'],
    ]
    for (const [rel, name] of installs) {
      mkdirSync(join(root, rel), { recursive: true })
      writeFileSync(join(root, rel, name), '')
    }
    assert.equal(findBinary('pint', { dir: root, kind: 'php' }), join(root, 'vendor/bin/pint'))
    assert.equal(
      findBinary('prettier', { dir: root, kind: 'js' }),
      join(root, 'node_modules/.bin/prettier'),
    )
    assert.equal(findBinary('ruff', { dir: root, kind: 'py' }), join(root, '.venv/bin/ruff'))
    // Kein Stack sieht die Werkzeuge eines anderen.
    assert.equal(findBinary('pint', { dir: root, kind: 'py' }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Werkzeugsuche: die Komponente schlaegt die Repo-Wurzel', () => {
  const root = mkdtempSync(join(tmpdir(), 'quality-bin-order-'))
  try {
    const dir = join(root, 'tools', 'analyse')
    for (const base of [root, dir]) {
      mkdirSync(join(base, '.venv', 'bin'), { recursive: true })
      writeFileSync(join(base, '.venv', 'bin', 'mypy'), '')
    }
    assert.equal(findBinary('mypy', { dir, root, kind: 'py' }), join(dir, '.venv/bin/mypy'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Werkzeugsuche: nur Python weicht auf den PATH aus', () => {
  // ruff und mypy werden regelmaessig global installiert (pipx, Homebrew).
  // Bei PHP und JS waere ein globales Werkzeug die falsche Version — dort
  // bleibt es beim Projektpfad und der Schritt meldet, was fehlt.
  const root = mkdtempSync(join(tmpdir(), 'quality-bin-path-'))
  try {
    assert.equal(findBinary('node', { dir: root, kind: 'py' }), 'node')
    assert.equal(findBinary('node', { dir: root, kind: 'js' }), null)
    assert.equal(findBinary('node', { dir: root, kind: 'php' }), null)
    assert.equal(findBinary('gibt-es-nicht-4711', { dir: root, kind: 'py' }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Der Installationshinweis nennt den Paketmanager des Stacks', () => {
  assert.match(missingToolHint('pint', 'php'), /composer require --dev laravel\/pint/)
  assert.match(missingToolHint('prettier', 'js'), /npm install -D prettier/)
  assert.match(missingToolHint('ruff', 'py'), /pip install ruff/)
})

/**
 * Ein Ordner mit node_modules/.package-lock.json, die diese Pakete listet.
 *
 * @param {Record<string, object>} [packages]
 * @returns {string}
 */
function installed(packages) {
  const dir = mkdtempSync(join(tmpdir(), 'quality-nm-'))
  mkdirSync(join(dir, 'node_modules'))
  if (packages) {
    writeFileSync(
      join(dir, 'node_modules', '.package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages }),
    )
  }
  return dir
}

test('node_modules: ein Binding für einen anderen Prozessor zählt als fremd', (t) => {
  // Linux auf arm64 im Container, Linux auf x64 im CI: os allein reicht nicht.
  const other = process.arch === 'arm64' ? 'x64' : 'arm64'
  const dir = installed({ 'node_modules/@x/binding': { os: [process.platform], cpu: [other] } })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(nodeModulesPlatform(dir, dir), other)
})

test('node_modules: "!plattform" schliesst den Host aus, andere Ausschlüsse nicht', (t) => {
  // fsevents und Co. nennen os als Positivliste, manche Pakete als Ausschluss.
  const other = process.platform === 'linux' ? 'darwin' : 'linux'
  const own = installed({ 'node_modules/a': { os: [`!${other}`] } })
  const foreign = installed({ 'node_modules/b': { os: [`!${process.platform}`] } })
  t.after(() => {
    rmSync(own, { recursive: true, force: true })
    rmSync(foreign, { recursive: true, force: true })
  })
  assert.equal(nodeModulesPlatform(own, own), null)
  assert.notEqual(nodeModulesPlatform(foreign, foreign), null)
})

test('node_modules: ohne .package-lock.json gilt es als passend', (t) => {
  // pnpm und yarn schreiben die Datei nicht. Dann bleibt alles wie bisher.
  const dir = installed()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(nodeModulesPlatform(dir, dir), null)
})

/* ── Worktree vor dem Bootstrap ───────────────────────────────────────── */

/*
 * Befund aus rankscan-website vom 29.11.2026: Im Worktree fehlt node_modules
 * auf dem Host ganz. .ddev/config.yaml trägt noch den Namen des
 * Haupt-Checkouts, und dessen Projekt läuft. ddev meldet darum einen fremden
 * approot.
 */

/**
 * Ersetzt den PATH durch einen Ordner mit einem falschen "ddev". Es meldet
 * ein laufendes Projekt mit diesem approot im Format von "ddev describe -j".
 *
 * @param {import('node:test').TestContext} t
 * @param {string} approot
 */
function fakeDdev(t, approot) {
  const bin = mkdtempSync(join(tmpdir(), 'quality-tools-ddev-'))
  writeFileSync(
    join(bin, 'ddev'),
    `#!/bin/sh
case "$1" in
  describe) printf '{"raw":{"status":"running","approot":"%s"}}\\n' "${approot}" ;;
esac
`,
  )
  chmodSync(join(bin, 'ddev'), 0o755)
  const path = process.env.PATH
  process.env.PATH = bin
  t.after(() => {
    process.env.PATH = path
    rmSync(bin, { recursive: true, force: true })
  })
}

/**
 * Ein Worktree vor dem Bootstrap: package.json mit Abhängigkeiten, kein
 * node_modules, .ddev/config.yaml.
 *
 * @param {import('node:test').TestContext} t
 * @returns {string}
 */
function worktreeBeforeSetup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'quality-tools-worktree-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'app', devDependencies: { prettier: '^3.0.0' } }),
  )
  mkdirSync(join(dir, '.ddev'))
  writeFileSync(join(dir, '.ddev', 'config.yaml'), 'name: haupt\n')
  return dir
}

test('jsCommand: kein node_modules, ddev läuft für einen anderen Checkout — kein Aufruf auf dem Host', (t) => {
  // Auf dem Host fehlt prettier. Ein Aufruf dort scheiterte mit einer
  // Meldung, die den Grund nicht nennt.
  fakeDdev(t, '/anderer/checkout')
  const dir = worktreeBeforeSetup(t)

  const step = jsCommand(join(dir, 'node_modules/.bin/prettier'), ['--write', 'a.md'], dir, dir)
  assert.equal(step.unavailable, true)
  assert.equal(step.setupGap, true)
  assert.match(step.args.at(-1) ?? '', /anderen Checkout \(approot \/anderer\/checkout\)/)
})

test('ddevStartHint: liegt worktree-setup.sh im Checkout, nennt der Hinweis das Skript', (t) => {
  fakeDdev(t, '/anderer/checkout')
  const dir = worktreeBeforeSetup(t)
  writeFileSync(join(dir, 'worktree-setup.sh'), '')

  assert.match(ddevStartHint(dir), /\.\/worktree-setup\.sh/)
})

test('ddevStartHint: ohne worktree-setup.sh bleibt es beim eigenen Projektnamen', (t) => {
  fakeDdev(t, '/anderer/checkout')
  const dir = worktreeBeforeSetup(t)

  const hint = ddevStartHint(dir)
  assert.match(hint, /eigenen Projektnamen/)
  assert.doesNotMatch(hint, /worktree-setup/)
})

test('failingCommand: nur eine benannte Setup-Lücke trägt setupGap', () => {
  // «ddev antwortet nicht» ist eine Störung, keine Lücke im Setup. post-edit
  // meldet sie weiter. Siehe --allow-setup-gaps.
  assert.equal(failingCommand('ddev antwortet nicht').setupGap, undefined)
  assert.equal(failingCommand('node_modules fehlt', { setupGap: true }).setupGap, true)
})
