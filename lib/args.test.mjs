import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COMMANDS, ONLY_NAMES, STAGES, parseArgs, planFor } from './args.mjs'

test('parseArgs: --only nimmt eine Liste, beide Schreibweisen', () => {
  assert.deepEqual(parseArgs(['task', '--only', 'fmt,lint,types']).only, ['fmt', 'lint', 'types'])
  assert.deepEqual(parseArgs(['task', '--only=fmt,lint']).only, ['fmt', 'lint'])
})

test('parseArgs: --only toleriert Leerzeichen nach dem Komma', () => {
  assert.deepEqual(parseArgs(['task', '--only=fmt, lint']).only, ['fmt', 'lint'])
})

test('parseArgs: ohne --only bleibt only null', () => {
  assert.equal(parseArgs(['full']).only, null)
})

test('parseArgs: unbekannter Schritt nennt die erlaubten', () => {
  assert.throws(
    () => parseArgs(['task', '--only=fmt,pruefen']),
    (/** @type {Error} */ err) => {
      assert.match(err.message, /"pruefen"/)
      assert.match(err.message, /fmt, lint, types, test, build, tamper/)
      return true
    },
  )
})

test('parseArgs: --only ohne Wert ist ein Fehler, kein leerer Lauf', () => {
  assert.throws(() => parseArgs(['task', '--only', '']), /mindestens einen Schritt/)
})

test('parseArgs: --base nimmt beide Schreibweisen und trimmt', () => {
  assert.equal(parseArgs(['tamper', '--base', 'origin/main']).base, 'origin/main')
  assert.equal(parseArgs(['tamper', '--base=origin/main']).base, 'origin/main')
  assert.equal(parseArgs(['tamper', '--base', ' origin/main ']).base, 'origin/main')
})

// Ein leeres --base entsteht in CI leicht: ein Workflow-Ausdruck, der für
// dieses Ereignis nichts liefert. Fiele der Wert still auf null, prüfte der
// Tamper-Check den uncommitteten Stand und meldete grün, ohne einen Commit
// gesehen zu haben — ein Gate, das behauptet zu prüfen.
test('parseArgs: --base ohne Wert ist ein Fehler, kein stiller lokaler Lauf', () => {
  assert.throws(() => parseArgs(['tamper', '--base', '']), /erwartet eine Referenz/)
  assert.throws(() => parseArgs(['tamper', '--base=']), /erwartet eine Referenz/)
  assert.throws(() => parseArgs(['tamper', '--base']), /erwartet eine Referenz/)
})

test('parseArgs: --check schaltet auf prüfendes Formatieren, Standard ist aus', () => {
  assert.equal(parseArgs(['fast', '--check']).check, true)
  assert.equal(parseArgs(['fast']).check, false)
})

test('planFor: ohne --only bleibt die Stufe unverändert', () => {
  const plan = planFor(STAGES.full, null)
  assert.deepEqual(plan.verbs, ['fmt', 'lint', 'types', 'test', 'build'])
  assert.equal(plan.tamper, true)
})

test('planFor: --only behält die Reihenfolge der Stufe, nicht die der Eingabe', () => {
  const plan = planFor(STAGES.full, ['types', 'fmt'])
  assert.deepEqual(plan.verbs, ['fmt', 'types'])
})

// Der Fall, für den --only gebaut wurde: der statische Teil als eigener
// CI-Job. Der Tamper-Check darf dabei nicht mitlaufen — er kommt im Workflow
// als eigener Schritt, weil nur dort ein --base zur Verfügung steht.
test('planFor: --only ohne "tamper" schaltet den Tamper-Nachlauf ab', () => {
  assert.equal(planFor(STAGES.task, ['fmt', 'lint', 'types']).tamper, false)
  assert.equal(planFor(STAGES.task, ['fmt', 'tamper']).tamper, true)
})

test('planFor: --only kann einer Stufe keinen Schritt hinzufügen', () => {
  const plan = planFor(STAGES.fix, ['fmt', 'test', 'tamper'])
  assert.deepEqual(plan.verbs, ['fmt'])
  assert.equal(plan.tamper, false, 'fix kennt keinen Tamper-Check')
})

test('planFor: eine Auswahl, die nichts übrig lässt, ist erkennbar leer', () => {
  const plan = planFor(STAGES.fix, ['build'])
  assert.deepEqual(plan.verbs, [])
  assert.equal(plan.tamper, false)
})

test('ONLY_NAMES deckt jeden Schritt ab, den eine Stufe kennt', () => {
  for (const [name, stage] of Object.entries(STAGES)) {
    for (const verb of stage.verbs) {
      assert.ok(ONLY_NAMES.includes(verb), `${name}: "${verb}" fehlt in ONLY_NAMES`)
    }
  }
})

test('prune ist ein Kommando, keine Prüfstufe', () => {
  // Es ändert eine Datei und läuft darum nicht in einer Stufe mit, die nur prüft.
  assert.ok(COMMANDS.includes('prune'))
  assert.ok(!Object.keys(STAGES).includes('prune'))
})

test('prune nimmt --dry-run', () => {
  assert.equal(parseArgs(['prune', '--dry-run']).stage, 'prune')
  assert.equal(parseArgs(['prune', '--dry-run']).dryRun, true)
  assert.equal(parseArgs(['prune']).dryRun, false)
})

test('deploy-check ist ein Kommando und nimmt einen Ref', () => {
  assert.ok(COMMANDS.includes('deploy-check'))
  assert.equal(parseArgs(['deploy-check']).ref, null)
  assert.equal(parseArgs(['deploy-check', 'origin/main']).ref, 'origin/main')
})

test('deploy-check: --wait nimmt Sekunden, beide Schreibweisen', () => {
  assert.equal(parseArgs(['deploy-check', '--wait', '900']).wait, 900)
  assert.equal(parseArgs(['deploy-check', '--wait=60']).wait, 60)
  assert.equal(parseArgs(['deploy-check']).wait, 0)
})

test('deploy-check: --wait ohne ganze Zahl ist ein Fehler', () => {
  assert.throws(() => parseArgs(['deploy-check', '--wait']), /--wait erwartet/)
  assert.throws(() => parseArgs(['deploy-check', '--wait', 'lange']), /--wait erwartet/)
  assert.throws(() => parseArgs(['deploy-check', '--wait=-5']), /--wait erwartet/)
})

// Ein zweites Positionsargument gibt es nur für deploy-check. Bei einer
// Prüfstufe wäre es ein Tippfehler, der still verschwände.
test('parseArgs: ein zweites Argument bleibt ausserhalb von deploy-check ein Fehler', () => {
  assert.throws(() => parseArgs(['task', 'origin/main']), /Unerwartetes Argument/)
  assert.throws(() => parseArgs(['deploy-check', 'a', 'b']), /Unerwartetes Argument/)
})

// Review-Befund: --wait bei einer Prüfstufe wäre wirkungslos und fiele nicht auf.
test('parseArgs: --wait gibt es nur für deploy-check', () => {
  assert.throws(() => parseArgs(['task', '--wait', '60']), /nur für deploy-check/)
})

test('parseArgs: gate kennt --build und --secrets', () => {
  const o = parseArgs(['gate', '--build', '--secrets', '--base', 'abc123'])
  assert.equal(o.stage, 'gate')
  assert.equal(o.build, true)
  assert.equal(o.gateSecrets, true)
  assert.equal(o.base, 'abc123')
})

test('parseArgs: gate ohne Schalter baut nicht und scannt nicht', () => {
  const o = parseArgs(['gate'])
  assert.equal(o.build, false)
  assert.equal(o.gateSecrets, false)
})

test('parseArgs: --build und --secrets gibt es nur für gate', () => {
  assert.throws(() => parseArgs(['task', '--build']), /--build gibt es nur für gate/)
  assert.throws(() => parseArgs(['task', '--secrets']), /--secrets gibt es nur für gate/)
})

test('COMMANDS enthält gate', () => {
  assert.ok(COMMANDS.includes('gate'))
})

test('parseArgs: --no-secrets gilt für audit und heisst auditSecrets', () => {
  assert.equal(parseArgs(['audit']).auditSecrets, true)
  assert.equal(parseArgs(['audit', '--no-secrets']).auditSecrets, false)
})

test('parseArgs: gate lehnt Optionen ab, die es abschwächen', () => {
  assert.throws(() => parseArgs(['gate', '--only', 'lint']), /--only gibt es nicht für gate/)
  assert.throws(() => parseArgs(['gate', '--files', 'a.ts']), /--files gibt es nicht für gate/)
  assert.throws(() => parseArgs(['gate', '--all']), /--all gibt es nicht für gate/)
})

test('parseArgs: --allow-setup-gaps gibt es für fix', () => {
  assert.equal(parseArgs(['fix', '--allow-setup-gaps']).allowSetupGaps, true)
  assert.equal(parseArgs(['fix']).allowSetupGaps, false)
})

test('parseArgs: --allow-setup-gaps gibt es nur für fix', () => {
  // Im Gate oder im Stop-Hook liesse die Option eine Lücke grün durch.
  assert.throws(() => parseArgs(['fast', '--allow-setup-gaps']), /nur für fix/)
  assert.throws(() => parseArgs(['gate', '--allow-setup-gaps']), /nur für fix/)
})
