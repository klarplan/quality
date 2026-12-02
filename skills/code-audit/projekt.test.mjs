import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { ladeProjekt } from './projekt.mjs'

/** @returns {string} */
function leeresRepo() {
  return mkdtempSync(path.join(os.tmpdir(), 'code-audit-projekt-'))
}

/**
 * @param {string} root
 * @param {string} text
 */
function schreibeKonfig(root, text) {
  mkdirSync(path.join(root, '.claude'), { recursive: true })
  writeFileSync(path.join(root, '.claude', 'code-audit.yml'), text)
}

test('ohne Datei gelten Standardwerte', () => {
  const root = leeresRepo()
  const p = ladeProjekt(root)
  assert.equal(p.quelle, 'standard')
  assert.equal(p.grenze_zeilen, 12000)
  assert.equal(p.tokens_je_agent, 230000)
  assert.equal(p.delta_querschnitt_ab, 3)
  assert.equal(p.ablage, path.join(root, 'docs', 'audits'))
  assert.deepEqual(p.regeln, [])
  assert.deepEqual(p.maschinell, [])
  assert.deepEqual(p.stellen, [])
  assert.deepEqual(p.blickwinkel, { aus: [], zusatz: [] })
  assert.ok(p.ausschluss.length > 0)
})

test('CLAUDE.md und AGENTS.md werden Regeln, wenn vorhanden', () => {
  const root = leeresRepo()
  writeFileSync(path.join(root, 'CLAUDE.md'), '# Regeln\n')
  assert.deepEqual(ladeProjekt(root).regeln, ['CLAUDE.md'])
})

test('Werte aus der Datei ersetzen die Standardwerte', () => {
  const root = leeresRepo()
  schreibeKonfig(
    root,
    [
      'regeln: [docs/regeln.md]',
      'grenze_zeilen: 5000',
      'maschinell:',
      '  - { name: waisen, befehl: "python3 waisen.py {bereich}" }',
      'stellen:',
      '  - { key: roh, titel: Rohabfragen, muster: "DB::table", auftrag: "Prüfe den Filter." }',
      '',
    ].join('\n'),
  )
  const p = ladeProjekt(root)
  assert.equal(p.quelle, 'datei')
  assert.deepEqual(p.regeln, ['docs/regeln.md'])
  assert.equal(p.grenze_zeilen, 5000)
  assert.deepEqual(p.maschinell, [{ name: 'waisen', befehl: 'python3 waisen.py {bereich}' }])
  assert.equal(p.stellen[0]?.je_leser, 200)
  assert.deepEqual(p.stellen[0]?.pfade, [])
})

test('unbekannter Schlüssel bricht ab und nennt ihn', () => {
  const root = leeresRepo()
  schreibeKonfig(root, 'grenze: 10\n')
  assert.throws(() => ladeProjekt(root), /grenze/)
})

test('~ in ablage wird zum Home-Ordner', () => {
  const root = leeresRepo()
  schreibeKonfig(root, 'ablage: ~/ablage/audits\n')
  assert.equal(ladeProjekt(root).ablage, path.join(os.homedir(), 'ablage', 'audits'))
})

test('bekannte_befunde: ~ wird zum Home-Ordner, relativ zur Repo-Wurzel', () => {
  const root = leeresRepo()
  schreibeKonfig(root, 'bekannte_befunde: [~/x.md, docs/y.md, /tmp/z.md]\n')
  assert.deepEqual(ladeProjekt(root).bekannte_befunde, [
    path.join(os.homedir(), 'x.md'),
    path.join(root, 'docs', 'y.md'),
    '/tmp/z.md',
  ])
})

test('absolute ablage bleibt unverändert', () => {
  const root = leeresRepo()
  schreibeKonfig(root, 'ablage: /tmp/audits\n')
  assert.equal(ladeProjekt(root).ablage, '/tmp/audits')
})

test('blickwinkel.aus und zusatz werden übernommen', () => {
  const root = leeresRepo()
  schreibeKonfig(
    root,
    [
      'blickwinkel:',
      '  aus: [kosten-kontingente]',
      '  zusatz:',
      '    - { key: mails, titel: Mails, auftrag: "Lies jede Vorlage." }',
      '',
    ].join('\n'),
  )
  const p = ladeProjekt(root)
  assert.deepEqual(p.blickwinkel.aus, ['kosten-kontingente'])
  assert.equal(p.blickwinkel.zusatz[0]?.key, 'mails')
})

test('Stellen-Eintrag ohne muster bricht ab', () => {
  const root = leeresRepo()
  schreibeKonfig(root, 'stellen:\n  - { key: roh, titel: Roh, auftrag: x }\n')
  assert.throws(() => ladeProjekt(root), /muster/)
})
