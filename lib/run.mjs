import { spawn } from 'node:child_process'
import { mutagenSync, syncFailure } from './mutagen.mjs'

/** @import { Step, StepResult } from './types.mjs' */

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR
/** @type {Record<'dim' | 'red' | 'green' | 'yellow' | 'bold', (s: string) => string>} */
const c = {
  dim: (s) => (COLOR ? `\x1b[2m${s}\x1b[0m` : s),
  red: (s) => (COLOR ? `\x1b[31m${s}\x1b[0m` : s),
  green: (s) => (COLOR ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s) => (COLOR ? `\x1b[33m${s}\x1b[0m` : s),
  bold: (s) => (COLOR ? `\x1b[1m${s}\x1b[0m` : s),
}

export { c }

/**
 * Führt einen Schritt aus und gibt {name, code, output, skipped} zurück.
 *
 * Scheitert der Schritt und meldet `step.recover` eine Abhilfe, läuft er
 * genau einmal neu. Die Ausgabe des ersten Laufs bleibt im Ergebnis stehen.
 *
 * Läuft der Schritt in einem ddev-Container mit Mutagen (`step.mutagen`),
 * gleicht ein Sync vorher den Stand ab. Nach einem schreibenden Schritt
 * (`step.writes`) folgt ein zweiter Sync. Siehe lib/mutagen.mjs.
 *
 * `sync.synced` merkt sich die ddev-Projekte, deren Stand seit dem letzten
 * Sync gleich ist. runSteps teilt den Zustand über alle Schritte eines Laufs.
 * So kosten mehrere lesende Schritte nacheinander nur einen Sync.
 *
 * `sync.failed` merkt sich die Projekte, deren Sync vor einem Schritt
 * gescheitert ist, samt Meldung. Jeder weitere Schritt dort scheitert sofort.
 * Ein hängender Sync kostet so nur einmal Zeit. Der Post-Edit-Hook hat 8 s,
 * zwei hängende Syncs passten nicht hinein.
 *
 * @param {Step} step
 * @param {{ quiet?: boolean, sync?: SyncState }} [options]
 * @returns {Promise<StepResult>}
 */
export async function runStep(step, { quiet = false, sync = newSyncState() } = {}) {
  if (step.skip) return runOnce(step, { quiet })
  const { synced } = sync
  const root = step.mutagen
  const blocked = syncBefore(root, sync)
  if (blocked) {
    if (!quiet) process.stdout.write(c.red(blocked))
    return { name: step.name, note: step.note, soft: step.soft, code: 1, output: blocked }
  }
  const result = await runRecovering(step, { quiet })
  if (!step.writes) return result
  // Ein schreibender Schritt auf dem Host macht jeden gemerkten Sync alt.
  if (!root) {
    synced.clear()
    return result
  }
  const after = mutagenSync(root)
  if (after.ok) return result
  synced.delete(root)
  const note = syncFailure('nach', root, after.output)
  if (!quiet) process.stdout.write(c.red(note))
  return { ...result, code: result.code || 1, output: `${result.output}${note}` }
}

/**
 * Sync-Zustand eines Laufs, siehe runStep.
 *
 * @typedef {{ synced: Set<string>, failed: Map<string, string> }} SyncState
 */

/** @returns {SyncState} */
export function newSyncState() {
  return { synced: new Set(), failed: new Map() }
}

/**
 * Sync vor einem Schritt im ddev-Projekt `root`, siehe runStep.
 *
 * syncBefore synct nur, wenn `sync` das Projekt weder als aktuell noch als
 * gescheitert kennt. Bei Erfolg gibt syncBefore null zurück. Sonst gibt
 * syncBefore die Meldung zurück, auch für einen früher gescheiterten Sync.
 *
 * @param {string | undefined} root
 * @param {SyncState} sync
 * @returns {string | null}
 */
export function syncBefore(root, sync) {
  if (!root || sync.synced.has(root)) return null
  const known = sync.failed.get(root)
  const before = known === undefined ? mutagenSync(root) : { ok: false, output: known }
  if (!before.ok) {
    sync.failed.set(root, before.output)
    return syncFailure('vor', root, before.output)
  }
  sync.synced.add(root)
  return null
}

/**
 * Führt einen Schritt aus. Meldet `step.recover` nach einem Fehlschlag eine
 * Abhilfe, läuft er genau einmal neu.
 *
 * @param {Step} step
 * @param {{ quiet: boolean }} options
 * @returns {Promise<StepResult>}
 */
async function runRecovering(step, { quiet }) {
  const first = await runOnce(step, { quiet })
  if (first.code === 0 || first.skipped || first.spawnError || !step.recover) return first
  const note = step.recover(first.output)
  if (!note) return first
  const line = `\n${note}\n`
  if (!quiet) process.stdout.write(c.yellow(line))
  const second = await runOnce(step, { quiet })
  return { ...second, output: `${first.output}${line}${second.output}` }
}

/**
 * @param {Step} step
 * @param {{ quiet: boolean }} options
 * @returns {Promise<StepResult>}
 */
function runOnce(step, { quiet }) {
  return new Promise((resolvePromise) => {
    if (step.skip) {
      // Ein Pflichtschritt darf nicht fehlen. Ein Skip ohne Arbeit, etwa ein
      // Datei-Lauf nur mit ignorierten Dateien, ist dagegen keine Lücke.
      const missing = Boolean(step.required && !step.nothingToDo)
      resolvePromise({
        name: step.name,
        soft: step.soft,
        code: missing ? 1 : 0,
        skipped: true,
        required: step.required,
        nothingToDo: step.nothingToDo,
        reason: step.skip,
        output: '',
      })
      return
    }
    // Ein Meldeschritt prüft nichts. Ein eigener Prozess nur für die Meldung
    // kostete unter Last bis 2,5 s. Siehe failingCommand.
    if (step.unavailable && step.message !== undefined) {
      if (!quiet) process.stdout.write(step.message)
      resolvePromise({
        name: step.name,
        note: step.note,
        soft: step.soft,
        code: 1,
        output: step.message,
        ...(step.setupGap ? { setupGap: true } : {}),
      })
      return
    }
    // Ohne skip trägt jeder Schritt ein cmd — so bauen ihn die Stack-Adapter.
    const child = spawn(/** @type {string} */ (step.cmd), step.args ?? [], {
      cwd: step.cwd,
      env: { ...process.env, ...step.env },
      shell: false,
    })
    let output = ''
    /** @param {Buffer} chunk */
    const collect = (chunk) => {
      const text = chunk.toString()
      output += text
      if (!quiet) process.stdout.write(text)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', (err) => {
      resolvePromise({
        name: step.name,
        note: step.note,
        soft: step.soft,
        code: 127,
        output: `${output}\n${err.message}`,
        spawnError: true,
      })
    })
    child.on('close', (code) => {
      resolvePromise({
        name: step.name,
        note: step.note,
        soft: step.soft,
        code: code ?? 1,
        output,
        ...(step.setupGap ? { setupGap: true } : {}),
      })
    })
  })
}

/**
 * Führt Schritte nacheinander aus. stopOnFail bricht nach dem ersten Fehler ab.
 *
 * @param {Step[]} steps
 * @param {{ quiet?: boolean, stopOnFail?: boolean }} [options]
 * @returns {Promise<StepResult[]>}
 */
export async function runSteps(steps, { quiet = false, stopOnFail = false } = {}) {
  const results = []
  const sync = newSyncState()
  for (const step of steps) {
    // Der Marker steht vor der Ausgabe, nicht nur in der Zusammenfassung: wer
    // das Protokoll liest, soll den Befund sofort einordnen können und nicht
    // erst am Ende erfahren, dass er nicht blockiert.
    if (!quiet)
      process.stdout.write(
        c.dim(`\n▸ ${step.name}${step.soft ? ' — Hinweis, blockiert nicht' : ''}\n`),
      )
    const result = await runStep(step, { quiet, sync })
    results.push(result)
    if (result.code !== 0 && stopOnFail) break
  }
  return results
}

/**
 * Ein Hinweis zu einem Schritt, der gelaufen ist — etwa "strict nicht
 * erzwungen". Ein Hinweis, den niemand sieht, ist kein Hinweis. Deshalb steht
 * er in der Zusammenfassung und nicht nur im Protokoll.
 */
const note = (/** @type {Omit<StepResult, 'output'>} */ r) => (r.note ? c.dim(` — ${r.note}`) : '')

/**
 * Ein weicher Schritt ist keine Prüfung, sondern ein Hinweis: er zählt weder
 * in der Summe mit noch entscheidet er über den Exit-Code. Sichtbar wird er
 * nur, wenn er etwas gefunden hat — ein Hinweis ohne Inhalt ist eine Zeile,
 * die niemand braucht.
 *
 * Mit `allowSetupGaps` zählt ein gescheiterter Schritt mit `setupGap` wie
 * ein weicher: er steht in der Zusammenfassung, färbt aber nicht rot. Das
 * nutzt nur post-edit über `quality fix --allow-setup-gaps`.
 *
 * @param {Array<Omit<StepResult, 'output'>>} results die Ausgabe braucht die Zusammenfassung nicht
 * @param {{ label: string, allowSetupGaps?: boolean }} options
 * @returns {number} Exit-Code
 */
export function summarize(results, { label, allowSetupGaps = false }) {
  const gap = (/** @type {Omit<StepResult, 'output'>} */ r) =>
    allowSetupGaps && Boolean(r.setupGap) && r.code !== 0
  const failed = results.filter((r) => r.code !== 0 && !r.soft && !gap(r))
  const soft = results.filter((r) => r.soft || gap(r))
  // Ein übersprungener Pflichtschritt zählt als Prüfung: er ist gescheitert.
  const skipped = results.filter((r) => r.skipped && !r.soft && r.code === 0)
  const ran = results.length - skipped.length - soft.length

  process.stdout.write('\n' + c.bold(`── ${label} ──`) + '\n')
  for (const r of results) {
    if (gap(r)) {
      process.stdout.write(`  ${c.yellow('!')} ${r.name} ${c.dim('— Setup unvollständig')}\n`)
    } else if (r.soft) {
      // Übersprungen heisst hier: fehlt das Werkzeug, sagt das schon der harte
      // Lauf. Dieselbe Zeile ein zweites Mal ist keine zweite Auskunft.
      if (!r.skipped && r.code !== 0)
        process.stdout.write(`  ${c.yellow('!')} ${r.name}${note(r)}\n`)
    } else if (r.skipped && r.code !== 0) {
      process.stdout.write(
        `  ${c.red('✗')} ${r.name} ${c.red(`— Pflichtschritt übersprungen: ${r.reason}`)}\n`,
      )
    } else if (r.skipped) {
      process.stdout.write(`  ${c.dim('○')} ${r.name} ${c.dim(`— ${r.reason}`)}\n`)
    } else if (r.code === 0) {
      process.stdout.write(`  ${c.green('✓')} ${r.name}${note(r)}\n`)
    } else {
      process.stdout.write(`  ${c.red('✗')} ${r.name} ${c.dim(`(exit ${r.code})`)}${note(r)}\n`)
    }
  }
  // «0 Prüfungen bestanden» ist kein grünes Gate: dann fehlt jedes Werkzeug.
  // Ein Skip ohne Arbeit zählt nicht als Lücke. Ein Lauf nur mit weichen
  // Schritten hat nichts Hartes zu prüfen gehabt.
  const missing = skipped.filter((r) => !r.nothingToDo)
  if (ran === 0 && missing.length > 0) {
    process.stdout.write(
      c.red(
        `\nKeine Prüfung ist gelaufen. Übersprungen: ${missing.map((r) => r.name).join(', ')}. Die Gründe stehen oben.\n`,
      ),
    )
    return 1
  }
  if (failed.length === 0) {
    process.stdout.write(c.green(`\n${ran} Prüfung${ran === 1 ? '' : 'en'} bestanden.\n`))
    return 0
  }
  process.stdout.write(
    c.red(
      `\n${failed.length} von ${ran} Prüfungen fehlgeschlagen: ${failed.map((f) => f.name).join(', ')}\n`,
    ),
  )
  return 1
}
