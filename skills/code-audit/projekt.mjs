#!/usr/bin/env node
// Projektschicht des Code-Audits: liest .claude/code-audit.yml und setzt Standardwerte.
// Fehlt die Datei, läuft der Audit mit den Standardwerten.
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseYaml } from '../../lib/yaml.mjs'

/**
 * @typedef {{name: string, befehl: string}} Befehl
 * @typedef {{key: string, titel: string, auftrag: string}} Blickwinkel
 * @typedef {{key: string, titel: string, muster: string, pfade: string[], je_leser: number, auftrag: string}} Stellen
 * @typedef {{name: string, pfade: string[], doku: string}} Gruppe
 * @typedef {{muster: string, grund: string}} Ausschluss
 * @typedef {{
 *   quelle: 'datei' | 'standard',
 *   root: string,
 *   regeln: string[],
 *   doku: string,
 *   ablage: string,
 *   toter_code_suchraum: string[],
 *   ausschluss: Ausschluss[],
 *   einschluss: string[],
 *   gruppen: Gruppe[],
 *   grenze_zeilen: number,
 *   maschinell: Befehl[],
 *   blickwinkel: {aus: string[], zusatz: Blickwinkel[]},
 *   stellen: Stellen[],
 *   bekannte_befunde: string[],
 *   delta_querschnitt_ab: number,
 *   tokens_je_agent: number,
 * }} Projekt
 */

export const KONFIG = path.join('.claude', 'code-audit.yml')

// Diese Dateien kommen in keine Einheit. Jede trägt ihren Grund in ausgelassen.txt.
// Das erste passende Muster gilt. Testdaten stehen darum vor den Tests.
// Im Delta liest eine eigene Einheit die Dateien mit Grund «Test» (einheiten.mjs).
/** @type {Ausschluss[]} */
export const STANDARD_AUSSCHLUSS = [
  { muster: '**/fixtures/**', grund: 'Testdaten' },
  { muster: '**/__snapshots__/**', grund: 'Testdaten' },
  { muster: '**/*.test.*', grund: 'Test' },
  { muster: '**/*.spec.*', grund: 'Test' },
  { muster: 'tests/**', grund: 'Test' },
  { muster: 'test/**', grund: 'Test' },
  { muster: '**/__tests__/**', grund: 'Test' },
  { muster: '**/package-lock.json', grund: 'Lockfile' },
  { muster: '**/composer.lock', grund: 'Lockfile' },
  { muster: '**/*.lock', grund: 'Lockfile' },
  { muster: '**/*.md', grund: 'Text, kein Code' },
  { muster: '**/*.txt', grund: 'Text, kein Code' },
]

const SCHLUESSEL = [
  'regeln',
  'doku',
  'ablage',
  'toter_code_suchraum',
  'ausschluss',
  'einschluss',
  'gruppen',
  'grenze_zeilen',
  'maschinell',
  'blickwinkel',
  'stellen',
  'bekannte_befunde',
  'delta_querschnitt_ab',
  'tokens_je_agent',
]

/**
 * @param {unknown} wert
 * @param {string} name
 * @returns {Record<string, unknown>}
 */
function alsMap(wert, name) {
  if (wert === null || typeof wert !== 'object' || Array.isArray(wert)) {
    throw new Error(`${KONFIG}: ${name} muss eine Map sein.`)
  }
  return /** @type {Record<string, unknown>} */ (wert)
}

/**
 * @param {unknown} wert
 * @param {string} name
 * @returns {unknown[]}
 */
function alsListe(wert, name) {
  if (!Array.isArray(wert)) throw new Error(`${KONFIG}: ${name} muss eine Liste sein.`)
  return wert
}

/**
 * @param {unknown} wert
 * @param {string} name
 * @returns {string[]}
 */
function alsTexte(wert, name) {
  return alsListe(wert, name).map((x, i) => alsText(x, `${name}[${i}]`))
}

/**
 * @param {unknown} wert
 * @param {string} name
 * @returns {string}
 */
function alsText(wert, name) {
  if (typeof wert !== 'string' || wert === '') {
    throw new Error(`${KONFIG}: ${name} fehlt oder ist kein Text.`)
  }
  return wert
}

/**
 * @param {unknown} wert
 * @param {string} name
 * @returns {number}
 */
function alsZahl(wert, name) {
  if (typeof wert !== 'number' || !Number.isInteger(wert) || wert <= 0) {
    throw new Error(`${KONFIG}: ${name} muss eine ganze Zahl über 0 sein.`)
  }
  return wert
}

/**
 * Erlaubt nur die genannten Schlüssel in einer Map.
 * @param {Record<string, unknown>} map
 * @param {string[]} erlaubt
 * @param {string} name
 */
function nurSchluessel(map, erlaubt, name) {
  const fremd = Object.keys(map).filter((k) => !erlaubt.includes(k))
  if (fremd.length > 0) {
    throw new Error(
      `${KONFIG}: ${name}${fremd[0]} ist unbekannt, bekannt sind: ${erlaubt.join(', ')}.`,
    )
  }
}

/**
 * @param {string} wert
 * @param {string} root
 * @returns {string}
 */
function absolut(wert, root) {
  if (wert === '~') return os.homedir()
  if (wert.startsWith('~/')) return path.join(os.homedir(), wert.slice(2))
  return path.resolve(root, wert)
}

/**
 * Liest die Projektschicht und füllt fehlende Werte mit Standardwerten.
 * @param {string} root Wurzel des Repos
 * @returns {Projekt}
 */
export function ladeProjekt(root) {
  const datei = path.join(root, KONFIG)
  const vorhanden = existsSync(datei)
  const roh = vorhanden ? alsMap(parseYaml(readFileSync(datei, 'utf8')), 'die Datei') : {}
  nurSchluessel(roh, SCHLUESSEL, '')

  /** @type {Projekt} */
  const p = {
    quelle: vorhanden ? 'datei' : 'standard',
    root,
    regeln: ['CLAUDE.md', 'AGENTS.md'].filter((f) => existsSync(path.join(root, f))),
    doku: '',
    ablage: path.join(root, 'docs', 'audits'),
    toter_code_suchraum: [],
    ausschluss: STANDARD_AUSSCHLUSS,
    einschluss: [],
    gruppen: [],
    grenze_zeilen: 12000,
    maschinell: [],
    blickwinkel: { aus: [], zusatz: [] },
    stellen: [],
    bekannte_befunde: [],
    delta_querschnitt_ab: 3,
    tokens_je_agent: 230000,
  }

  if ('regeln' in roh) p.regeln = alsTexte(roh.regeln, 'regeln')
  if ('doku' in roh) p.doku = alsText(roh.doku, 'doku')
  if ('ablage' in roh) p.ablage = absolut(alsText(roh.ablage, 'ablage'), root)
  if ('toter_code_suchraum' in roh)
    p.toter_code_suchraum = alsTexte(roh.toter_code_suchraum, 'toter_code_suchraum')
  if ('einschluss' in roh) p.einschluss = alsTexte(roh.einschluss, 'einschluss')
  if ('bekannte_befunde' in roh)
    p.bekannte_befunde = alsTexte(roh.bekannte_befunde, 'bekannte_befunde').map((f) =>
      absolut(f, root),
    )
  if ('grenze_zeilen' in roh) p.grenze_zeilen = alsZahl(roh.grenze_zeilen, 'grenze_zeilen')
  if ('delta_querschnitt_ab' in roh)
    p.delta_querschnitt_ab = alsZahl(roh.delta_querschnitt_ab, 'delta_querschnitt_ab')
  if ('tokens_je_agent' in roh) p.tokens_je_agent = alsZahl(roh.tokens_je_agent, 'tokens_je_agent')

  if ('ausschluss' in roh) {
    p.ausschluss = alsListe(roh.ausschluss, 'ausschluss').map((x, i) => {
      const m = alsMap(x, `ausschluss[${i}]`)
      nurSchluessel(m, ['muster', 'grund'], `ausschluss[${i}].`)
      return {
        muster: alsText(m.muster, `ausschluss[${i}].muster`),
        grund: alsText(m.grund, `ausschluss[${i}].grund`),
      }
    })
  }

  if ('gruppen' in roh) {
    p.gruppen = alsListe(roh.gruppen, 'gruppen').map((x, i) => {
      const m = alsMap(x, `gruppen[${i}]`)
      nurSchluessel(m, ['name', 'pfade', 'doku'], `gruppen[${i}].`)
      return {
        name: alsText(m.name, `gruppen[${i}].name`),
        pfade: alsTexte(m.pfade, `gruppen[${i}].pfade`),
        doku: 'doku' in m ? alsText(m.doku, `gruppen[${i}].doku`) : '',
      }
    })
  }

  if ('maschinell' in roh) {
    p.maschinell = alsListe(roh.maschinell, 'maschinell').map((x, i) => {
      const m = alsMap(x, `maschinell[${i}]`)
      nurSchluessel(m, ['name', 'befehl'], `maschinell[${i}].`)
      return {
        name: alsText(m.name, `maschinell[${i}].name`),
        befehl: alsText(m.befehl, `maschinell[${i}].befehl`),
      }
    })
  }

  if ('blickwinkel' in roh) {
    const b = alsMap(roh.blickwinkel, 'blickwinkel')
    nurSchluessel(b, ['aus', 'zusatz'], 'blickwinkel.')
    if ('aus' in b) p.blickwinkel.aus = alsTexte(b.aus, 'blickwinkel.aus')
    if ('zusatz' in b) {
      p.blickwinkel.zusatz = alsListe(b.zusatz, 'blickwinkel.zusatz').map((x, i) => {
        const name = `blickwinkel.zusatz[${i}]`
        const m = alsMap(x, name)
        nurSchluessel(m, ['key', 'titel', 'auftrag'], `${name}.`)
        return {
          key: alsText(m.key, `${name}.key`),
          titel: alsText(m.titel, `${name}.titel`),
          auftrag: alsText(m.auftrag, `${name}.auftrag`),
        }
      })
    }
  }

  if ('stellen' in roh) {
    p.stellen = alsListe(roh.stellen, 'stellen').map((x, i) => {
      const name = `stellen[${i}]`
      const m = alsMap(x, name)
      nurSchluessel(m, ['key', 'titel', 'muster', 'pfade', 'je_leser', 'auftrag'], `${name}.`)
      return {
        key: alsText(m.key, `${name}.key`),
        titel: alsText(m.titel, `${name}.titel`),
        muster: alsText(m.muster, `${name}.muster`),
        pfade: 'pfade' in m ? alsTexte(m.pfade, `${name}.pfade`) : [],
        je_leser: 'je_leser' in m ? alsZahl(m.je_leser, `${name}.je_leser`) : 200,
        auftrag: alsText(m.auftrag, `${name}.auftrag`),
      }
    })
  }

  return p
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? '.')
  process.stdout.write(JSON.stringify(ladeProjekt(root), null, 1) + '\n')
}
