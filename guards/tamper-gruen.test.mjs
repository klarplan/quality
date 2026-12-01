/**
 * Der Push-Lauf vergleicht gegen den letzten grünen Stand, nicht gegen den
 * Stand vor dem Push.
 *
 * Befund vom 30.11.2026 (mcp-servers): Commit B änderte geschützte Workflows
 * ohne Trailer, der Push-Lauf war rot. Der nächste Push C hatte als Basis
 * `github.event.before` = B. Der Diff B..C war leer, der Check grün. Ein
 * leerer Folge-Commit ohne Trailer machte `main` so wieder grün.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runTamper } from './tamper-git.mjs'

delete process.env.GITHUB_ACTOR
delete process.env.GITHUB_EVENT_PATH
delete process.env.GITHUB_TOKEN

/**
 * Ein Repository mit drei Commits auf main:
 * A (Ausgangsstand), B (geschützter Workflow geändert, ohne Trailer),
 * C (leer, Nachricht `followUp`).
 *
 * @param {string} followUp
 */
function redThenEmpty(followUp) {
  const root = mkdtempSync(join(tmpdir(), 'quality-gruen-'))
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  git('init', '--quiet', '--initial-branch=main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
  writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'on: push\n')
  // `quality tamper` braucht eine Konfiguration; der Check selbst nicht.
  writeFileSync(
    join(root, 'quality.yml'),
    'version: 1\nlevel: standard\nbaseline: false\ncomponents:\n  - { path: ".", stack: react-ts }\n',
  )
  git('add', '.')
  git('commit', '--quiet', '-m', 'A')
  const a = git('rev-parse', 'HEAD').trim()
  writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'on: push\n# gelockert\n')
  git('add', '.')
  git('commit', '--quiet', '-m', 'B: Workflow geändert')
  const b = git('rev-parse', 'HEAD').trim()
  git('commit', '--quiet', '--allow-empty', '-m', followUp)
  return { root, a, b }
}

/**
 * @param {string} followUp
 * @param {(fixture: { a: string, b: string }) => string[]} green
 *   die SHAs mit grünem Lauf, oder wirft
 */
function pushRun(followUp, green) {
  const { root, a, b } = redThenEmpty(followUp)
  try {
    return runTamper({
      root,
      base: b,
      worktree: false,
      quiet: true,
      push: true,
      greenShasOf: () => green({ a, b }),
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('Push-Lauf: ein leerer Folge-Commit ohne Trailer macht eine rote Änderung nicht grün', () => {
  assert.equal(
    pushRun('C: leer', ({ a }) => [a]),
    1,
  )
})

test('Push-Lauf: ein leerer Folge-Commit mit Trailer begründet die Änderung', () => {
  assert.equal(
    pushRun('C: leer\n\nQuality-Exception(protected.changed): René OK', ({ a }) => [a]),
    0,
  )
})

test('Push-Lauf: ist der Stand vor dem Push grün, bleibt er die Basis', () => {
  // B gilt als grün: dann zählt nur C, und C ist leer.
  assert.equal(
    pushRun('C: leer', ({ a, b }) => [a, b]),
    0,
  )
})

test('Push-Lauf: ohne Auskunft über grüne Läufe wird der Check rot', () => {
  assert.equal(
    pushRun('C: leer', () => {
      throw new Error('HTTP 403')
    }),
    1,
  )
})

test('Push-Lauf: ohne grünen Stand in der Vorgeschichte wird der Check rot', () => {
  assert.equal(
    pushRun('C: leer', () => []),
    1,
  )
})

test('ohne Push-Lauf fragt der Check nicht nach grünen Läufen', () => {
  const { root, b } = redThenEmpty('C: leer')
  try {
    let asked = false
    const code = runTamper({
      root,
      base: b,
      worktree: false,
      quiet: true,
      greenShasOf: () => {
        asked = true
        return []
      },
    })
    assert.equal(asked, false)
    assert.equal(code, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('quality tamper erkennt den Push-Lauf an GITHUB_EVENT_NAME', () => {
  const { root, b } = redThenEmpty('C: leer')
  const cli = join(import.meta.dirname, '..', 'bin', 'quality.mjs')
  /** @param {Record<string, string>} extra */
  const run = (extra) => {
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, NO_COLOR: '1', CI: 'true', ...extra }
    // Ohne Token kann der Check keine grünen Läufe erfragen.
    delete env.GITHUB_TOKEN
    try {
      execFileSync(process.execPath, [cli, 'tamper', '--base', b], {
        cwd: root,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return { code: 0, out: '' }
    } catch (thrown) {
      const e = /** @type {{ status: number, stdout: string }} */ (thrown)
      return { code: e.status, out: e.stdout }
    }
  }
  try {
    assert.equal(run({ GITHUB_EVENT_NAME: 'pull_request' }).code, 0)
    const push = run({ GITHUB_EVENT_NAME: 'push' })
    assert.equal(push.code, 1)
    assert.match(push.out, /GITHUB_TOKEN fehlt/)
    assert.match(push.out, /actions: read/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
