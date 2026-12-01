/**
 * Wie die Zusammenfassung einen weichen Schritt wertet.
 *
 * Ein weicher Schritt ist ein Hinweis, keine Prüfung: er darf das Gate nicht
 * färben und nicht in der Summe auftauchen. Der fmt-Schritt in `task` und
 * `full` erzeugt mit `--base` genau so einen — er meldet Formatierung
 * ausserhalb des Diffs, für die dieser Zweig nicht einsteht.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runStep, summarize } from './run.mjs'
import { failingCommand } from './tools.mjs'

/** @import { StepResult } from './types.mjs' */

/**
 * Fängt auf, was summarize schreibt, und gibt Text und Rückgabewert zurück.
 *
 * @param {Array<Omit<StepResult, 'output'>>} results
 */
function lauf(results, { allowSetupGaps = false } = {}) {
  const original = process.stdout.write
  let text = ''
  process.stdout.write = (chunk) => {
    text += chunk
    return true
  }
  try {
    const code = summarize(results, { label: 'quality task', allowSetupGaps })
    return { text, code }
  } finally {
    process.stdout.write = original
  }
}

const hart = (code = 0) => ({ name: 'prettier (prüfend) (.)', code })
const weich = (code = 0, extra = {}) => ({
  name: 'prettier — ganze Fläche',
  code,
  soft: true,
  ...extra,
})

test('Ein weicher Fund färbt das Gate nicht', () => {
  const { text, code } = lauf([hart(0), weich(1, { note: 'blockiert nicht' })])

  assert.equal(code, 0)
  assert.match(text, /prettier — ganze Fläche/)
  assert.doesNotMatch(text, /fehlgeschlagen/)
})

test('Ein weicher Schritt zählt nicht als Prüfung', () => {
  const { text } = lauf([hart(0), weich(1)])

  assert.match(text, /1 Prüfung bestanden/)
})

test('Ein weicher Schritt ohne Fund bekommt keine Zeile', () => {
  const { text, code } = lauf([hart(0), weich(0)])

  assert.equal(code, 0)
  assert.doesNotMatch(text, /ganze Fläche/)
})

test('Ein übersprungener weicher Schritt wiederholt den harten nicht', () => {
  // Fehlt das Werkzeug, sagt das schon der harte Lauf. Zweimal dieselbe
  // Zeile ist keine zweite Auskunft.
  const uebersprungen = {
    name: 'prettier',
    code: 0,
    skipped: true,
    reason: 'Werkzeug nicht gefunden',
  }
  const { text } = lauf([
    uebersprungen,
    { ...uebersprungen, name: 'prettier — ganze Fläche', soft: true },
  ])

  assert.doesNotMatch(text, /ganze Fläche/)
  assert.match(text, /Werkzeug nicht gefunden/)
})

test('Ein harter Fehler bleibt ein Fehler', () => {
  const { text, code } = lauf([hart(1), weich(1)])

  assert.equal(code, 1)
  assert.match(text, /1 von 1 Prüfungen fehlgeschlagen/)
})

/* ── Pflichtschritte und «0 Prüfungen» ───────────────────────────────── */

const pflicht = { name: 'lint (.)', code: 1, skipped: true, required: true, reason: 'kein Linter' }

test('runStep: ein übersprungener Pflichtschritt endet mit Code 1', async () => {
  const result = await runStep({ name: 'lint (.)', skip: 'kein Linter', required: true })

  assert.equal(result.code, 1)
  assert.equal(result.skipped, true)
  assert.equal(result.reason, 'kein Linter')
})

test('runStep: ein Pflichtschritt ohne Arbeit bleibt grün', async () => {
  // Ein Datei-Lauf nur mit ignorierten Dateien hat nichts zu prüfen. Das ist
  // keine fehlende Prüfung.
  const result = await runStep({
    name: 'prettier',
    skip: 'nur Dateien, die prettier ignoriert',
    nothingToDo: true,
    required: true,
  })

  assert.equal(result.code, 0)
})

test('Ein übersprungener Pflichtschritt ist rot und nennt den Grund', () => {
  const { text, code } = lauf([hart(0), pflicht])

  assert.equal(code, 1)
  assert.match(text, /✗ lint \(\.\) — Pflichtschritt übersprungen: kein Linter/)
  assert.match(text, /1 von 2 Prüfungen fehlgeschlagen: lint \(\.\)/)
})

test('Sind alle Schritte übersprungen, ist das Gate rot', () => {
  const { text, code } = lauf([
    { name: 'prettier', code: 0, skipped: true, reason: 'Werkzeug nicht gefunden' },
    { name: 'lint', code: 0, skipped: true, reason: 'kein Linter' },
  ])

  assert.equal(code, 1)
  assert.match(text, /Keine Prüfung ist gelaufen\. Übersprungen: prettier, lint/)
  assert.doesNotMatch(text, /bestanden/)
})

test('Ohne Arbeit übersprungene Schritte machen das Gate nicht rot', () => {
  const { code } = lauf([
    {
      name: 'prettier',
      code: 0,
      skipped: true,
      nothingToDo: true,
      reason: 'nur ignorierte Dateien',
    },
  ])

  assert.equal(code, 0)
})

test('Nur weiche Schritte machen das Gate nicht rot', () => {
  const { code } = lauf([weich(0)])

  assert.equal(code, 0)
})

/* ── Lücken im Setup ─────────────────────────────────────────────────── */

/*
 * Befund aus rankscan-website vom 29.11.2026: Vor worktree-setup.sh meldete
 * post-edit nach jeder Datei «node_modules fehlt». Die Meldung betrifft nicht
 * die Datei. Mit allowSetupGaps zählt eine Setup-Lücke nicht als Fehler.
 * Renés Entscheid vom 30.11.2026.
 */

const luecke = { name: 'prettier (.)', code: 1, setupGap: true }

test('Setup-Lücke: ohne allowSetupGaps bleibt sie ein Fehler', () => {
  const { code } = lauf([luecke])

  assert.equal(code, 1)
})

test('Setup-Lücke: mit allowSetupGaps färbt sie nicht rot, steht aber da', () => {
  const { text, code } = lauf([luecke], { allowSetupGaps: true })

  assert.equal(code, 0)
  assert.match(text, /prettier \(\.\)/)
  assert.match(text, /Setup unvollständig/)
})

test('Setup-Lücke: ein echter Fehler daneben bleibt rot', () => {
  const { code } = lauf([luecke, { name: 'oxlint (.)', code: 1 }], { allowSetupGaps: true })

  assert.equal(code, 1)
})

test('runStep: ein Schritt mit setupGap trägt es ins Ergebnis', async () => {
  const result = await runStep(
    {
      name: 'prettier (.)',
      cmd: process.execPath,
      args: ['-e', 'process.exit(1)'],
      setupGap: true,
    },
    { quiet: true },
  )

  assert.equal(result.code, 1)
  assert.equal(result.setupGap, true)
})

/*
 * Befund vom 01.12.2026: Hängt ddev, melden fmt und lint je «ddev antwortet
 * nicht». Jede Meldung startete einen eigenen Node-Prozess, nur um eine
 * Zeile auszugeben. Unter Last (Load 20 bis 60) kostete jeder Start 1,4 bis
 * 2,5 s. Mit dem ddev-Timeout riss der Post-Edit-Hook so seine 8 s und liess
 * still durch.
 */

test('runStep: ein Meldeschritt aus failingCommand startet keinen Prozess', async () => {
  // Ein cmd, das es nicht gibt, zeigt den Start: spawn scheitert mit 127.
  const step = { name: 'prettier (.)', ...failingCommand('ddev antwortet nicht\n') }
  const result = await runStep({ ...step, cmd: '/gibt/es/nicht' }, { quiet: true })

  assert.equal(result.code, 1)
  assert.equal(result.output, 'ddev antwortet nicht\n')
  assert.equal(result.spawnError, undefined)
})

test('runStep: ein Meldeschritt behält setupGap', async () => {
  const step = {
    name: 'prettier (.)',
    ...failingCommand('node_modules fehlt\n', { setupGap: true }),
  }
  const result = await runStep(step, { quiet: true })

  assert.equal(result.code, 1)
  assert.equal(result.setupGap, true)
})
