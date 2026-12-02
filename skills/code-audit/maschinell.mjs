#!/usr/bin/env node
// Führt die maschinellen Prüfungen der Projektschicht aus und sammelt die Ausgaben.
// Jede Zeile einer Ausgabe ist ein Kandidat für die Leser, kein Urteil.
// Ein roter Befehl bricht den Lauf nicht ab; sein Exit-Code steht im Index.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ladeProjekt } from './projekt.mjs'

/** @typedef {import('./projekt.mjs').Befehl} Befehl */
/** @typedef {{name: string, befehl: string, exit: number | null, datei: string, zeilen: number}} Eintrag */

// So lange darf ein Befehl laufen. PHPStan oder jscpd über ein grosses Repo brauchen Minuten.
const FRIST_MS = 15 * 60 * 1000

/**
 * Setzt einen Wert in einfache Anführungszeichen für die Shell.
 * @param {string} wert
 * @returns {string}
 */
function zitiere(wert) {
  return `'${wert.replace(/'/g, `'\\''`)}'`
}

/**
 * @param {{repo: string, aus: string, bereich: string, befehle: Befehl[]}} o
 * @returns {Eintrag[]}
 */
export function fuehreAus(o) {
  const ordner = path.join(o.aus, 'm')
  mkdirSync(ordner, { recursive: true })
  /** @type {Eintrag[]} */
  const index = []
  for (const b of o.befehle) {
    const befehl = b.befehl
      .replaceAll('{bereich}', zitiere(o.bereich))
      .replaceAll('{aus}', zitiere(o.aus))
    const r = spawnSync('sh', ['-c', befehl], {
      cwd: o.repo,
      encoding: 'utf8',
      timeout: FRIST_MS,
      maxBuffer: 1 << 30,
    })
    const text = (r.stdout ?? '') + (r.stderr ? `${r.stdout ? '\n' : ''}${r.stderr}` : '')
    const datei = path.join(ordner, `${b.name}.txt`)
    writeFileSync(datei, r.error ? `${text}\n${r.error.message}\n` : text)
    index.push({
      name: b.name,
      befehl,
      exit: r.status,
      datei,
      zeilen: text.split('\n').filter(Boolean).length,
    })
  }
  writeFileSync(path.join(ordner, 'index.json'), JSON.stringify(index, null, 1) + '\n')
  return index
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  /** @type {Record<string, string>} */
  const a = {}
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i += 2) a[(argv[i] ?? '').replace(/^--/, '')] = argv[i + 1] ?? ''
  if (!a.repo || !a.aus) {
    process.stderr.write(
      'Aufruf: maschinell.mjs --repo <pfad> --aus <ordner> [--bereich <basis>..<kopf>]\n',
    )
    process.exit(2)
  }
  const repo = path.resolve(a.repo)
  const index = fuehreAus({
    repo,
    aus: path.resolve(a.aus),
    bereich: a.bereich ?? '',
    befehle: ladeProjekt(repo).maschinell,
  })
  if (index.length === 0)
    process.stdout.write('Keine maschinellen Prüfungen in der Projektschicht.\n')
  for (const e of index)
    process.stdout.write(
      `${e.name}: exit ${e.exit ?? 'Abbruch'}, ${e.zeilen} Zeilen → ${e.datei}\n`,
    )
}
