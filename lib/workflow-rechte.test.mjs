// Prüft die Warnung zu fehlenden Rechten des Tamper-Jobs.
// Anlass: Ab v0.2.48 fragt der Push-Lauf die GitHub-API nach grünen Läufen.
// Ohne `actions: read` wurde main in acht Connector-Repos rot (01.12.2026).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { pruefeWorkflowRechte } from './workflow-rechte.mjs'

const TAMPER_AUFRUF = /quality"? tamper --base/

/**
 * Legt die Workflows in einem Wegwerf-Repo an und prüft sie.
 * @param {Record<string, string>} dateien Dateiname → Inhalt
 */
function pruefe(dateien) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-rechte-'))
  try {
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
    for (const [name, text] of Object.entries(dateien)) {
      writeFileSync(join(root, '.github', 'workflows', name), text)
    }
    return pruefeWorkflowRechte(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * Ein Workflow mit Tamper-Schritt im Job `quality`.
 * @param {object} teile
 * @param {string} [teile.on] Trigger-Block
 * @param {string} [teile.oben] Zeilen auf oberster Ebene vor `jobs:`
 * @param {string} [teile.job] Zeilen am Job vor `steps:`
 * @param {string} [teile.env] env-Zeilen des Tamper-Schritts
 * @param {string} [teile.run] Aufruf im Tamper-Schritt
 */
function workflow({
  on = 'on:\n  pull_request:\n  push:\n    branches: [main]\n',
  oben = '',
  job = '    permissions:\n      contents: read\n      actions: read\n',
  env = '          GITHUB_TOKEN: ${{ github.token }}\n',
  run = '          node "$RUNNER_TEMP/quality-base/bin/quality" tamper --base "$BASE"\n',
} = {}) {
  return (
    `name: CI\n${on}${oben}jobs:\n  quality:\n    runs-on: ubuntu-latest\n${job}` +
    `    steps:\n      - uses: actions/checkout@v4\n      - name: Tamper-Check\n` +
    `        env:\n          BASE: x\n${env}        run: |\n${run}`
  )
}

test('Recht am Job: kein Hinweis', () => {
  assert.deepEqual(pruefe({ 'ci.yml': workflow() }), [])
})

test('Recht nur auf oberster Ebene: kein Hinweis', () => {
  const yml = workflow({ oben: 'permissions:\n  actions: read\n', job: '' })
  assert.deepEqual(pruefe({ 'ci.yml': yml }), [])
})

test('permissions: read-all: kein Hinweis', () => {
  assert.deepEqual(pruefe({ 'ci.yml': workflow({ job: '    permissions: read-all\n' }) }), [])
})

test('actions: write genügt auch', () => {
  const yml = workflow({ job: '    permissions:\n      actions: write\n' })
  assert.deepEqual(pruefe({ 'ci.yml': yml }), [])
})

test('permissions ohne actions: Hinweis mit Datei und Job', () => {
  const hinweise = pruefe({
    'ci.yml': workflow({ job: '    permissions:\n      contents: read\n' }),
  })
  assert.equal(hinweise.length, 1)
  assert.equal(hinweise[0]?.datei, '.github/workflows/ci.yml')
  assert.equal(hinweise[0]?.job, 'quality')
  assert.match(hinweise[0]?.text ?? '', /actions: read/)
})

test('Job-Rechte ersetzen die oberste Ebene', () => {
  // GitHub nimmt die Rechte am Job und ignoriert dann die oberste Ebene.
  const yml = workflow({
    oben: 'permissions:\n  actions: read\n',
    job: '    permissions:\n      contents: read\n',
  })
  assert.equal(pruefe({ 'ci.yml': yml }).length, 1)
})

test('ohne permissions: Hinweis nennt die Repo-Einstellung', () => {
  const hinweise = pruefe({ 'ci.yml': workflow({ job: '' }) })
  assert.equal(hinweise.length, 1)
  assert.match(hinweise[0]?.text ?? '', /Repo-Einstellung/)
})

test('nur pull_request als Trigger: kein Hinweis', () => {
  const yml = workflow({ on: 'on:\n  pull_request:\n', job: '' })
  assert.deepEqual(pruefe({ 'ci.yml': yml }), [])
})

test('Trigger in Kurzform werden erkannt', () => {
  assert.equal(pruefe({ 'ci.yml': workflow({ on: 'on: push\n', job: '' }) }).length, 1)
  assert.equal(
    pruefe({ 'ci.yml': workflow({ on: 'on: [pull_request, push]\n', job: '' }) }).length,
    1,
  )
})

test('Job ohne quality tamper: kein Hinweis', () => {
  const yml = workflow({ job: '', run: '          npm test\n' })
  assert.deepEqual(pruefe({ 'ci.yml': yml }), [])
})

test('quality gate statt tamper zählt nicht', () => {
  // Nur `quality tamper --base` fragt im Push-Lauf nach grünen Läufen.
  const yml = workflow({ job: '', run: '          node bin/quality full\n' })
  assert.deepEqual(pruefe({ 'ci.yml': yml }), [])
})

test('vendor/bin/quality tamper wird erkannt', () => {
  const yml = workflow({ job: '', run: '          vendor/bin/quality tamper --base "$BASE"\n' })
  assert.equal(pruefe({ 'ci.yml': yml }).length, 1)
})

test('GITHUB_TOKEN fehlt: eigener Hinweis', () => {
  const hinweise = pruefe({ 'ci.yml': workflow({ env: '' }) })
  assert.equal(hinweise.length, 1)
  assert.match(hinweise[0]?.text ?? '', /GITHUB_TOKEN/)
})

test('GITHUB_TOKEN am Job genügt', () => {
  const yml = workflow({
    env: '',
    job: '    permissions:\n      actions: read\n    env:\n      GITHUB_TOKEN: ${{ github.token }}\n',
  })
  assert.deepEqual(pruefe({ 'ci.yml': yml }), [])
})

test('GITHUB_TOKEN auf oberster Ebene genügt', () => {
  const yml = workflow({ env: '', oben: 'env:\n  GITHUB_TOKEN: ${{ github.token }}\n' })
  assert.deepEqual(pruefe({ 'ci.yml': yml }), [])
})

test('Kommentar mit «actions: read» zählt nicht als Recht', () => {
  const yml = workflow({ job: '    permissions:\n      contents: read\n      # actions: read\n' })
  assert.equal(pruefe({ 'ci.yml': yml }).length, 1)
})

test('ohne .github/workflows: leere Liste', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-rechte-'))
  try {
    assert.deepEqual(pruefeWorkflowRechte(root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('der eigene Workflow und die Vorlagen geben keinen Hinweis', () => {
  // Die Vorlagen kopieren Projekte. Ein Hinweis hier wäre einer in jedem Projekt.
  const repo = fileURLToPath(new URL('..', import.meta.url))
  assert.deepEqual(pruefeWorkflowRechte(repo), [])
  assert.deepEqual(pruefeWorkflowRechte(repo, 'examples'), [])
})

test('ohne actions: read meldet jede Vorlage einen Hinweis', () => {
  // Gegenprobe zum Test davor: Er wäre sonst auch grün, wenn die Prüfung
  // den Tamper-Schritt der Vorlagen gar nicht erkennt.
  const repo = fileURLToPath(new URL('..', import.meta.url))
  const vorlagen = readdirSync(join(repo, 'examples')).filter((d) => /^ci-.*\.yml$/.test(d))
  const dateien = Object.fromEntries(
    vorlagen.map((d) => [
      d,
      readFileSync(join(repo, 'examples', d), 'utf8').replace(/^ *actions: read\n/m, ''),
    ]),
  )
  const mitTamper = vorlagen.filter((d) => TAMPER_AUFRUF.test(dateien[d] ?? ''))
  assert.ok(mitTamper.length >= 3, `zu wenige Vorlagen mit Tamper-Schritt: ${mitTamper}`)
  const gemeldet = new Set(pruefe(dateien).map((h) => h.datei))
  assert.deepEqual([...gemeldet].sort(), mitTamper.map((d) => `.github/workflows/${d}`).sort())
})
