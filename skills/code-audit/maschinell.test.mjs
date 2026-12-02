import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fuehreAus } from './maschinell.mjs'

/** @param {string} name */
function ordner(name) {
  return mkdtempSync(path.join(os.tmpdir(), `code-audit-${name}-`))
}

test('Platzhalter werden ersetzt', () => {
  const repo = ordner('repo')
  const aus = ordner('aus')
  const index = fuehreAus({
    repo,
    aus,
    bereich: 'a1..b2',
    befehle: [{ name: 'echo', befehl: 'printf "%s %s" {bereich} {aus}' }],
  })
  assert.equal(index[0]?.exit, 0)
  assert.equal(readFileSync(path.join(aus, 'm', 'echo.txt'), 'utf8'), `a1..b2 ${aus}`)
})

test('roter Befehl steht mit exit im Index, der nächste läuft', () => {
  const repo = ordner('repo')
  const aus = ordner('aus')
  const index = fuehreAus({
    repo,
    aus,
    bereich: '',
    befehle: [
      { name: 'rot', befehl: 'echo kaputt >&2; exit 3' },
      { name: 'gruen', befehl: 'pwd' },
    ],
  })
  assert.deepEqual(
    index.map((e) => [e.name, e.exit]),
    [
      ['rot', 3],
      ['gruen', 0],
    ],
  )
  assert.match(readFileSync(path.join(aus, 'm', 'rot.txt'), 'utf8'), /kaputt/)
  assert.equal(readFileSync(path.join(aus, 'm', 'gruen.txt'), 'utf8').trim(), realpathSync(repo))
  const gespeichert = JSON.parse(readFileSync(path.join(aus, 'm', 'index.json'), 'utf8'))
  assert.equal(gespeichert.length, 2)
})

test('ohne Befehle entsteht ein leerer Index', () => {
  const aus = ordner('aus')
  assert.deepEqual(fuehreAus({ repo: ordner('repo'), aus, bereich: '', befehle: [] }), [])
  assert.equal(readFileSync(path.join(aus, 'm', 'index.json'), 'utf8'), '[]\n')
})
