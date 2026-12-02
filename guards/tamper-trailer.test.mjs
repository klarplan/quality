/**
 * Der Ausnahme-Trailer nennt die Regel, die er entschuldigt.
 *
 * Befund 4 aus dem Audit vom 14.11.2026: `Quality-Exception: <Grund>` galt für
 * jeden Fund des Bereichs. Ein Trailer für eine Lockfile-Änderung entschuldigte
 * damit auch eine Suppression im selben Bereich.
 *
 * Befund aus rankscan vom 02.12.2026: Der Trailer ohne Regel liess weiter jeden
 * Treffer durch. Seither zählt er nicht mehr; der Check nennt die Form mit Regel.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runTamper } from './tamper-git.mjs'
import * as tamper from './tamper.mjs'

delete process.env.GITHUB_ACTOR
delete process.env.GITHUB_EVENT_PATH
delete process.env.GITHUB_TOKEN

test('ein Trailer mit Regel gilt nur für diese Regel', () => {
  assert.deepEqual(
    tamper.findExceptions(['feat: x\n\nQuality-Exception(dependency.changed): neues Paket']),
    [{ rules: ['dependency.changed'], reason: 'neues Paket' }],
  )
})

test('ein Trailer nennt mehrere Regeln mit Komma', () => {
  assert.deepEqual(
    tamper.findExceptions(['Quality-Exception(dependency.changed, test.skipped): Ticket #1']),
    [{ rules: ['dependency.changed', 'test.skipped'], reason: 'Ticket #1' }],
  )
})

test('ein Trailer ohne Regel ist keine Ausnahme', () => {
  assert.deepEqual(tamper.findExceptions(['Quality-Exception: Ticket #1']), [])
})

test('findUnboundTrailers nennt die Gründe der Trailer ohne Regel', () => {
  assert.deepEqual(
    tamper.findUnboundTrailers([
      'Quality-Exception: Ticket #1',
      'Quality-Exception(test.skipped): Ticket #2',
      'Quality-Exception:',
    ]),
    ['Ticket #1'],
  )
})

test('ein Trailer ohne Grund oder mit leerer Regelliste zählt nicht', () => {
  assert.deepEqual(tamper.findExceptions(['Quality-Exception(test.skipped):']), [])
  assert.deepEqual(tamper.findExceptions(['Quality-Exception(): Grund']), [])
  assert.deepEqual(tamper.findExceptions(['Quality-Exception:']), [])
})

test('exceptionFor: die Regel passt genau oder als Familie vor dem Punkt', () => {
  const exceptions = tamper.findExceptions([
    'Quality-Exception(suppression): Typen der Bibliothek fehlen',
    'Quality-Exception(test.skipped): Ticket #1',
  ])
  assert.equal(
    tamper.exceptionFor('suppression.typescript', exceptions),
    'Typen der Bibliothek fehlen',
  )
  assert.equal(tamper.exceptionFor('test.skipped', exceptions), 'Ticket #1')
  assert.equal(tamper.exceptionFor('test.deleted', exceptions), null)
  assert.equal(tamper.exceptionFor('dependency.changed', exceptions), null)
})

test('findException liefert den ersten Grund eines Trailers mit Regel', () => {
  assert.equal(tamper.findException(['Quality-Exception(test.skipped): Ticket #1']), 'Ticket #1')
  assert.equal(tamper.findException(['Quality-Exception: Ticket #2']), null)
  assert.equal(tamper.findException(['kein Trailer']), null)
})

/**
 * Ein Repository, dessen zweiter Commit ein Lockfile ändert und eine
 * Suppression einfügt. `trailer` steht in der Nachricht des zweiten Commits.
 *
 * @param {string} trailer
 */
function lockfileAndSuppression(trailer) {
  const root = mkdtempSync(join(tmpdir(), 'quality-trailer-'))
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync('git', args, { cwd: root, stdio: 'ignore' })
  git('init', '--quiet')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1\n')
  git('add', '.')
  git('commit', '--quiet', '-m', 'vorher')
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\npackages: {}\n')
  writeFileSync(join(root, 'src', 'a.ts'), '// @ts-ignore\nexport const a = 1\n')
  git('add', '.')
  git('commit', '--quiet', '-m', `nachher\n\n${trailer}`)
  return root
}

/** @param {string} trailer */
function exitWith(trailer) {
  const root = lockfileAndSuppression(trailer)
  try {
    return runTamper({ root, base: 'HEAD~1', quiet: true })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('echter Diff: ein Trailer für das Lockfile entschuldigt die Suppression nicht', () => {
  assert.equal(exitWith('Quality-Exception(dependency.changed): neues Paket'), 1)
})

test('echter Diff: ein Trailer für beide Regeln macht den Check grün', () => {
  assert.equal(exitWith('Quality-Exception(dependency.changed, suppression): Ticket #1'), 0)
})

test('echter Diff: ein Trailer ohne Regel macht den Check nicht grün', () => {
  assert.equal(exitWith('Quality-Exception: Ticket #1'), 1)
})

test('echter Diff: der Check nennt den Trailer ohne Regel und die Form mit Regel', () => {
  const root = lockfileAndSuppression('Quality-Exception: Ticket #1')
  /** @type {string[]} */
  const out = []
  const write = process.stdout.write
  process.stdout.write = /** @type {typeof write} */ (
    (/** @type {string} */ s) => (out.push(String(s)), true)
  )
  try {
    assert.equal(runTamper({ root, base: 'HEAD~1' }), 1)
  } finally {
    process.stdout.write = write
    rmSync(root, { recursive: true, force: true })
  }
  const text = out.join('')
  assert.match(text, /Trailer ohne Regel zählt nicht/)
  assert.match(text, /„Ticket #1"/)
  assert.match(text, /Quality-Exception\(dependency\.changed, suppression\.typescript\)/)
})
