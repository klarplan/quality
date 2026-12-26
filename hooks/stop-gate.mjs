#!/usr/bin/env node
/**
 * Stop: prüft vor dem Task-Abschluss `quality fast` und blockiert, solange
 * etwas rot ist.
 *
 * Das ist die riskanteste Komponente des Frameworks. Ein Gate, das zu oft oder
 * zu lange blockiert, verbrennt Kontext und provoziert genau die kreativen
 * Umgehungen, die es verhindern soll. Deshalb drei Sicherungen:
 *
 *   1. Nur die schnelle Stufe, nie Tests.
 *   2. Harte Zeitgrenze; ein Timeout lässt durch, statt zu blockieren.
 *   3. Nach drei erfolglosen Runden endet das Blockieren. Die letzte Meldung
 *      weist den Agenten an, dem Menschen zu berichten, statt weiterzubasteln.
 *
 * Dazu hält sich der Hook in zwei Lagen ganz heraus und ändert nie eine Datei.
 * Der Anlass: Am 12.10.2026 blockierte er die Koordinations-Session von
 * rankscan dreimal — wegen eines fremden Befunds, der nur im Prüfumfang lag,
 * weil `cc --integrieren` gerade einen Merge offen hielt. Eine Formatierung
 * während dieses Gates hätte agent-desk als rotes Gate gewertet oder sie wäre
 * unbemerkt im Merge-Commit gelandet.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exitAfterFlush } from '../lib/exit.mjs'
import { gitIn } from '../lib/git.mjs'
import { findProjectRoot, readHookInput, runQuality } from './lib/hook-io.mjs'

const TIMEOUT_MS = 45_000
const MAX_ATTEMPTS = 3
const STATE_MAX_AGE_MS = 6 * 60 * 60 * 1000

const stateDir = join(tmpdir(), 'standout-quality')

/** @param {unknown} sessionId */
function stateFile(sessionId) {
  const safe = String(sessionId ?? 'unbekannt').replace(/[^a-zA-Z0-9_-]/g, '')
  return join(stateDir, `stop-${safe}.json`)
}

/**
 * @param {string} file
 * @returns {number}
 */
function readAttempts(file) {
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'))
    if (Date.now() - state.ts > STATE_MAX_AGE_MS) return 0
    return Number(state.count) || 0
  } catch {
    return 0
  }
}

/**
 * @param {string} file
 * @param {number} count
 */
function writeAttempts(file, count) {
  try {
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(file, JSON.stringify({ count, ts: Date.now() }))
  } catch {
    // Kein Zustand schreibbar: dann greift Claude Codes eigene Wiederholungsgrenze.
  }
}

/** @param {string} file */
function clearAttempts(file) {
  try {
    if (existsSync(file)) rmSync(file)
  } catch {
    /* egal */
  }
}

/**
 * @param {string} root
 * @param {string[]} args
 * @returns {string | null}
 */
function gitOrNull(root, args) {
  try {
    return gitIn(args, root)
  } catch {
    return null
  }
}

/**
 * Läuft gerade eine Integration — ein Merge, Cherry-Pick, Revert oder Rebase?
 * Dann gehören die uncommitteten Dateien nicht dieser Session. Den Pfad löst
 * git auf: in einem Worktree liegen diese Marker nicht unter `.git/`.
 *
 * @param {string} root
 * @returns {boolean}
 */
function integrationLaeuft(root) {
  const marker = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
  return marker.some((name) => {
    const path = gitOrNull(root, ['rev-parse', '--path-format=absolute', '--git-path', name])
    return path !== null && existsSync(path)
  })
}

/**
 * Die erste Zeile der `WORKER.md` in der Session des Managers. agent-desk
 * schreibt seit dem 25.12.2026 «Manager». Die alte Überschrift bleibt, weil
 * bestehende Dateien sie noch tragen.
 */
const MANAGER_UEBERSCHRIFTEN = ['# Manager-Instruktionen', '# Koordinations-Instruktionen']

/**
 * Ist das die Manager-Session von agent-desk, früher Koordinations-Session? Sie
 * ändert keinen Code, sie integriert nur, und das Gate von `cc --integrieren`
 * prüft dort selbst. Erkennbar ist sie nur an ihrer Instruktionsdatei im
 * Haupt-Checkout.
 *
 * @param {string} root
 * @returns {boolean}
 */
function koordinationsSession(root) {
  const top = gitOrNull(root, ['rev-parse', '--show-toplevel']) ?? root
  try {
    const text = readFileSync(join(top, 'WORKER.md'), 'utf8')
    return MANAGER_UEBERSCHRIFTEN.some((zeile) => text.startsWith(zeile))
  } catch {
    return false
  }
}

const input = await readHookInput()
const root = findProjectRoot(input.cwd ?? process.cwd())
if (!root) process.exit(0)
if (integrationLaeuft(root) || koordinationsSession(root)) process.exit(0)

const file = stateFile(input.session_id)
const attempts = readAttempts(file)

if (attempts >= MAX_ATTEMPTS) {
  // Der Agent wurde bereits aufgefordert zu berichten — jetzt nicht weiter
  // im Weg stehen, sonst dreht sich die Runde endlos.
  clearAttempts(file)
  process.exit(0)
}

// Ohne --quiet, damit die Meldungen der Werkzeuge beim Agenten ankommen und
// nicht nur die Aussage, dass etwas rot ist. Mit --check, weil ein Stop-Hook
// prüft und nicht still Dateien umschreibt.
const { code, output, timedOut } = runQuality(['fast', '--check'], {
  cwd: root,
  timeoutMs: TIMEOUT_MS,
})

if (timedOut) {
  process.stderr.write(
    'Die Qualitätsprüfung lief in die Zeitgrenze und wurde übersprungen. ' +
      'Erwähne das gegenüber dem Menschen — der Stand ist ungeprüft.\n',
  )
  clearAttempts(file)
  await exitAfterFlush(0)
}

if (code === 0) {
  clearAttempts(file)
  process.exit(0)
}

const next = attempts + 1
writeAttempts(file, next)

if (next >= MAX_ATTEMPTS) {
  process.stderr.write(
    `Die Qualitätsprüfung ist nach ${MAX_ATTEMPTS} Versuchen weiterhin rot:\n\n${output.trim()}\n\n` +
      `Hör hier auf zu reparieren. Berichte dem Menschen, was rot bleibt und was du ` +
      `versucht hast, und frage nach dem weiteren Vorgehen. Schalte die Prüfung nicht ab ` +
      `und arbeite nicht mit Suppressions.\n`,
  )
  await exitAfterFlush(2)
}

process.stderr.write(
  `Die Qualitätsprüfung ist rot (Versuch ${next} von ${MAX_ATTEMPTS}):\n\n${output.trim()}\n\n` +
    `Behebe die Ursache und schliesse den Task danach erneut ab. ` +
    `Eine Formatierung behebt \`quality fix\`.\n`,
)
await exitAfterFlush(2)
