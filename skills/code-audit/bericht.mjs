#!/usr/bin/env node
// Baut Bericht und Behebungsplan aus dem Ergebnis des Workflows.
// Die Pakete schneidet der Worker (pakete.json); das Skript prüft, dass jeder Befund
// in genau einem Paket steht, und füllt alle Zahlen und Tabellen.
// Kurzfassung und Empfehlung schreibt der Worker danach selbst.
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * @typedef {{einheit: string, id: string, kat: string, schwere: string, ort: string, befund: string, beleg: string, vorschlag: string, kleiner_fix: boolean, stand?: string, urteil: string, gegen: string, auch?: string[]}} Befund
 * @typedef {{ganz_gelesen: number, nur_suchmuster: number, stellen_gesamt?: number, stellen_an_quelle_geprueft?: number, nicht_geprueft: string}} Abdeckung
 * @typedef {{einheit: string, titel: string, befunde: number, tief: number, widerlegt: number, abgestuft?: number, abdeckung: Abdeckung, bericht: string | null}} Zeile
 * @typedef {{key: string, auftrag: string, grund: string}} Luecke
 * @typedef {{summary: Zeile[], befunde: Befund[], zusammengelegt?: number, luecken: Luecke[], ohne_ergebnis: string[]}} Ergebnis
 * @typedef {{modus: string, projekt_name: string, basis: string | null, kopf: string, dateien: number, zeilen: number, einheiten: unknown[], querschnitt: unknown[], stellen: unknown[], ausgelassen: number}} PlanKurz
 * @typedef {{key: string, titel: string, prioritaet: string, befunde: number[], text: string, testweg: string}} Paket
 * @typedef {{index: number, test: string, ergebnis: 'haelt' | 'widerlegt'}} Probe
 * @typedef {{pfad: string, grund: string}} Ausgelassen
 * @typedef {{runId?: string, agenten?: number, tokens?: number, minuten?: number}} Lauf
 */

const KAT = /** @type {Record<string, string>} */ ({
  F: 'Fehler',
  S: 'Sicherheit',
  P: 'Performance',
  B: 'Regelverstoss',
  W: 'Wartbarkeit',
  D: 'Duplikat',
  T: 'Toter Code',
})

/**
 * Prüft, dass jeder Befund in genau einem Paket steht.
 * @param {number} anzahl Zahl der Befunde
 * @param {Paket[]} pakete
 */
export function pruefePakete(anzahl, pakete) {
  /** @type {Map<number, string>} */
  const gesehen = new Map()
  for (const p of pakete) {
    for (const i of p.befunde) {
      if (!Number.isInteger(i) || i < 0 || i >= anzahl)
        throw new Error(`Befund ${i} gibt es nicht (${p.key}).`)
      if (gesehen.has(i))
        throw new Error(`Befund ${i} in zwei Paketen: ${gesehen.get(i)} und ${p.key}.`)
      gesehen.set(i, p.key)
    }
  }
  for (let i = 0; i < anzahl; i++)
    if (!gesehen.has(i)) throw new Error(`Befund ${i} in keinem Paket.`)
}

/**
 * @param {Probe[]} stichprobe
 * @returns {{gesamt: number, haelt: number, widerlegt: number}}
 */
export function quote(stichprobe) {
  const haelt = stichprobe.filter((p) => p.ergebnis === 'haelt').length
  return { gesamt: stichprobe.length, haelt, widerlegt: stichprobe.length - haelt }
}

/** @param {string} s */
const esc = (s) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
/** @param {string | null} ref */
const kurz = (ref) => (ref ? ref.slice(0, 9) : '')
/** @param {string} datum JJJJ-MM-TT */
const anzeige = (datum) => datum.split('-').reverse().join('.')
/** @param {number} n */
const einheiten = (n) => (n === 1 ? '1 Einheit' : `${n} Einheiten`)
/** @param {string} text */
const ersterSatz = (text) => (text.split('. ')[0] ?? text).replace(/\.$/, '') + '.'

/**
 * @param {PlanKurz} plan
 * @param {string} datum
 */
function namen(plan, datum) {
  const basis = `${datum}-code-audit${plan.modus === 'delta' ? '-delta' : ''}`
  const titel =
    plan.modus === 'delta'
      ? `Code-Audit ${plan.projekt_name}, Delta ${kurz(plan.basis)}..${kurz(plan.kopf)} (${anzeige(datum)})`
      : `Code-Audit ${plan.projekt_name}, voller Stand ${kurz(plan.kopf)} (${anzeige(datum)})`
  return { basis, titel }
}

/**
 * Ordnet jedem Befund seine Paketnummer zu, z. B. P1.2.
 * @param {Paket[]} pakete
 * @returns {Map<number, string>}
 */
function nummern(pakete) {
  /** @type {Map<number, string>} */
  const m = new Map()
  for (const p of pakete) p.befunde.forEach((i, n) => m.set(i, `${p.key}.${n + 1}`))
  return m
}

/**
 * @param {{ergebnis: Ergebnis, plan: PlanKurz, pakete: Paket[], stichprobe: Probe[], ausgelassen: Ausgelassen[], datum: string, lauf: Lauf | null}} o
 * @returns {{name: string, text: string}}
 */
export function baueBericht(o) {
  const { ergebnis: e, plan, pakete, stichprobe } = o
  pruefePakete(e.befunde.length, pakete)
  const { basis, titel } = namen(plan, o.datum)
  const nr = nummern(pakete)
  const gesamt = e.summary.reduce((s, z) => s + z.befunde, 0)
  const tief = e.summary.reduce((s, z) => s + z.tief, 0)
  const widerlegt = e.summary.reduce((s, z) => s + z.widerlegt, 0)
  // Ältere ergebnis.json kennen abgestuft und zusammengelegt noch nicht.
  const abgestuft = e.summary.reduce((s, z) => s + (z.abgestuft ?? 0), 0)
  const zusammengelegt = e.zusammengelegt ?? 0
  const hoch = e.befunde.filter((b) => b.schwere === 'hoch').length
  const mittel = e.befunde.filter((b) => b.schwere === 'mittel').length
  const zahl = (/** @type {(z: Zeile) => boolean} */ f) => e.summary.filter(f).length
  const q = quote(stichprobe)
  const lauf = o.lauf ?? {}
  const fehlt = '<!-- eintragen -->'

  const L = [`# ${titel}`, '']
  L.push(
    plan.modus === 'delta'
      ? `Geprüft: Delta \`${kurz(plan.basis)}..${kurz(plan.kopf)}\`, ${plan.dateien} Dateien mit rund ${plan.zeilen} Zeilen in ${einheiten(plan.einheiten.length)}.`
      : `Geprüft: voller Stand \`${kurz(plan.kopf)}\`, ${plan.dateien} Dateien mit ${plan.zeilen} Zeilen in ${einheiten(plan.einheiten.length)}.`,
    `Lieferumfang: dieser Bericht, der Behebungsplan (\`${basis}-behebungsplan.md\`) und die Einzelberichte (\`${basis}-einheiten/\`).`,
    '',
    '## 1. Kurzfassung',
    '',
    '<!-- Schreibt der Worker: Urteil im ersten Satz, dann die Muster hinter den Befunden. -->',
    '',
    `Zahlen: ${gesamt} Befunde, davon ${hoch} hoch und ${mittel} mittel nach Gegenprüfung, ${tief} tief (ohne Gegenprüfung), ${abgestuft} bei der Gegenprüfung auf tief abgestuft, ${widerlegt} widerlegt, ${zusammengelegt} doppelt gemeldet und zusammengelegt.`,
    q.gesamt
      ? `Stichprobe mit rotem Test: ${q.haelt} von ${q.gesamt} hielten, ${q.widerlegt} widerlegt.`
      : 'Keine Stichprobe mit rotem Test.',
    '',
    '## 2. Methodik',
    '',
    `Workflow-Lauf \`${lauf.runId ?? fehlt}\`: ${lauf.agenten ?? fehlt} Agenten, ${lauf.tokens ?? fehlt} Tokens, ${lauf.minuten ?? fehlt} Minuten.`,
    '',
    '| Phase | Agenten | Aufgabe |',
    '|---|---|---|',
    `| Lesen | ${plan.einheiten.length} Einheiten-Leser | je Einheit unter der Zeilengrenze${plan.modus === 'delta' ? '; neue Dateien ganz, geänderte über Diff, Funktion und Aufrufer' : ', jede Datei ganz'} |`,
    `| Lesen | ${plan.querschnitt.length} Querschnitt-Leser | je Blickwinkel über ${plan.modus === 'delta' ? 'das Delta' : 'das ganze Repo'} |`,
    `| Lesen | ${plan.stellen.length} Stellen-Leser | jede Stelle eines Suchmusters an der Quelle |`,
    `| Gegenprüfen | ${zahl((z) => z.bericht !== null)} Skeptiker | widerlegen jeden Befund hoch und mittel, schreiben den Einzelbericht |`,
    `| Nachrunde | ${zahl((z) => z.einheit.endsWith('-nachrunde'))} Leser | lesen die Stellen, die die erste Runde offen liess |`,
    `| Lücken | 1 Kritiker, ${zahl((z) => z.einheit.startsWith('l-'))} Leser | nennt Lücken, höchstens sechs werden gelesen |`,
    '',
    '## 3. Abdeckung',
    '',
    'Zahlen je Leser. «Ganz gelesen», «nur Suchmuster» und «Stellen» sind Angaben des Lesers.',
    '',
    '| Leser | Befunde | davon tief | abgestuft | widerlegt | ganz gelesen | nur Suchmuster | Stellen |',
    '|---|---|---|---|---|---|---|---|',
  )
  for (const z of [...e.summary].sort((a, b) => (a.einheit < b.einheit ? -1 : 1))) {
    const a = z.abdeckung
    const stellen = a.stellen_gesamt
      ? `${a.stellen_an_quelle_geprueft ?? 0} / ${a.stellen_gesamt}`
      : '–'
    L.push(
      `| ${z.einheit} | ${z.befunde} | ${z.tief} | ${z.abgestuft ?? 0} | ${z.widerlegt} | ${a.ganz_gelesen} | ${a.nur_suchmuster} | ${stellen} |`,
    )
  }

  L.push('', '## 4. Befunde der Schwere hoch und mittel', '')
  if (!pakete.length) L.push('Keine.', '')
  for (const p of pakete) {
    L.push(
      `### ${p.key} – ${p.titel}`,
      '',
      p.text,
      '',
      '| # | Art | Schwere | Ort | Befund | Urteil |',
      '|---|---|---|---|---|---|',
    )
    for (const i of p.befunde) {
      const b = /** @type {Befund} */ (e.befunde[i])
      L.push(
        `| ${nr.get(i)} | ${b.kat} | ${b.schwere} | \`${b.ort}\`${b.auch?.length ? ` (auch ${b.auch.join(', ')})` : ''} | ${esc(ersterSatz(b.befund))} | ${b.urteil} |`,
      )
    }
    L.push('')
  }

  L.push('## 5. Stichprobe mit rotem Test', '')
  if (!stichprobe.length) {
    L.push(`Keine Stichprobe. Grund: ${fehlt}`, '')
  } else {
    L.push(
      `${q.haelt} von ${q.gesamt} nachgestellten Befunden hielten, ${q.widerlegt} waren falsch.`,
      '',
      '| Befund | Ort | Test | Ergebnis |',
      '|---|---|---|---|',
    )
    for (const s of stichprobe) {
      const b = e.befunde[s.index]
      L.push(
        `| ${nr.get(s.index) ?? s.index} | \`${b?.ort ?? '?'}\` | \`${s.test}\` | ${s.ergebnis === 'haelt' ? 'hält' : 'widerlegt'} |`,
      )
    }
    L.push('')
  }

  L.push('## 6. Nicht geprüft', '')
  if (e.ohne_ergebnis.length)
    L.push(`- **Ohne Ergebnis** (Limit oder Abbruch): ${e.ohne_ergebnis.join(', ')}.`)
  if (e.luecken.length) {
    L.push('- **Lücken des Kritikers:**')
    e.luecken.forEach((g, i) =>
      L.push(`  - **${g.key}**: ${g.grund}${i >= 6 ? ' (nicht gelaufen, über sechs)' : ''}`),
    )
  } else L.push('- **Lücken des Kritikers:** keine.')
  const offen = e.summary.filter(
    (z) =>
      z.abdeckung.nicht_geprueft && !/^(keine?|–|-)\.?$/i.test(z.abdeckung.nicht_geprueft.trim()),
  )
  if (offen.length) {
    L.push('- **Angaben der Leser zu «nicht geprüft»:**')
    for (const z of offen) L.push(`  - ${z.einheit}: ${esc(z.abdeckung.nicht_geprueft)}`)
  }
  L.push('- **Befunde der Schwere tief:** ohne Gegenprüfung, nur in den Einzelberichten.')
  if (o.ausgelassen.length) {
    L.push(`- **Ausgelassene Dateien** (${o.ausgelassen.length}, je mit Grund):`)
    /** @type {Map<string, string[]>} */
    const jeGrund = new Map()
    for (const a of o.ausgelassen) jeGrund.set(a.grund, [...(jeGrund.get(a.grund) ?? []), a.pfad])
    for (const [grund, pfade] of jeGrund)
      L.push(`  - ${grund} (${pfade.length}): ${pfade.map((p) => `\`${p}\``).join(', ')}`)
  }
  L.push(
    '',
    '## 7. Empfehlung',
    '',
    '<!-- Schreibt der Worker: Reihenfolge der Pakete und offene Entscheide. -->',
    '',
  )
  return { name: `${basis}.md`, text: L.join('\n') }
}

/**
 * @param {{ergebnis: Ergebnis, plan: PlanKurz, pakete: Paket[], stichprobe: Probe[], datum: string}} o
 * @returns {{name: string, text: string}}
 */
export function baueBehebungsplan(o) {
  const { ergebnis: e, plan, pakete } = o
  pruefePakete(e.befunde.length, pakete)
  const { basis, titel } = namen(plan, o.datum)
  /** @type {Map<number, Probe>} */
  const probe = new Map(o.stichprobe.map((s) => [s.index, s]))
  const L = [
    `# ${titel}: Behebungsplan`,
    '',
    `Grundlage: \`${basis}.md\`. Der Plan ordnet die ${e.befunde.length} Befunde der Schwere hoch und mittel in ${pakete.length} Pakete.`,
    `Jeder Befund ist von einem zweiten Agenten an der Quelle gegengeprüft, ausser er trägt das Urteil «ungeprüft». Die Kennung nennt Einzelbericht und Nummer (\`${basis}-einheiten/\`).`,
    'Befunde der Schwere tief stehen nur in den Einzelberichten.',
    '',
    'Marke «klein»: Der Leser schätzt den Fix auf unter 30 Zeilen ohne Wirkung ausserhalb der Stelle. Die Schätzung ist nicht nachgemessen.',
    'Stell vor jedem Fix zuerst den roten Test: Auch gegengeprüfte Befunde enthalten Fehlalarme.',
    '',
    '## Übersicht',
    '',
    '| Paket | Thema | Priorität | Befunde |',
    '|---|---|---|---|',
    ...pakete.map((p) => `| ${p.key} | ${p.titel} | ${p.prioritaet} | ${p.befunde.length} |`),
    '',
  ]
  for (const p of pakete) {
    L.push(
      `## ${p.key} – ${p.titel}`,
      '',
      `Priorität: ${p.prioritaet}. ${p.text}`,
      '',
      `Testweg: ${p.testweg}`,
      '',
    )
    p.befunde.forEach((i, n) => {
      const b = /** @type {Befund} */ (e.befunde[i])
      const s = probe.get(i)
      L.push(
        `### ${p.key}.${n + 1} ${KAT[b.kat] ?? b.kat}: \`${b.ort}\` (${b.einheit} ${b.id}${b.kleiner_fix ? ', klein' : ''})`,
        '',
        b.befund,
        '',
        `Beleg: ${b.beleg}`,
        '',
        `Vorschlag: ${b.vorschlag}`,
        '',
        `Gegenprüfung (${b.urteil}): ${b.gegen || '–'}`,
        '',
      )
      if (s)
        L.push(`Stichprobe: ${s.ergebnis === 'haelt' ? 'hält' : 'widerlegt'} mit \`${s.test}\``, '')
    })
  }
  return { name: `${basis}-behebungsplan.md`, text: L.join('\n') }
}

/**
 * @param {string} datei
 * @returns {Ausgelassen[]}
 */
function leseAusgelassen(datei) {
  return readFileSync(datei, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((z) => {
      const [pfad = '', grund = ''] = z.split('\t')
      return { pfad, grund }
    })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  /** @type {Record<string, string>} */
  const a = {}
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i += 2) a[(argv[i] ?? '').replace(/^--/, '')] = argv[i + 1] ?? ''
  if (!a.ergebnis || !a.plan || !a.pakete || !a.aus || !a.datum) {
    process.stderr.write(
      'Aufruf: bericht.mjs --ergebnis <json> --plan <plan.json> --pakete <json> --aus <ablage> --datum JJJJ-MM-TT [--stichprobe <json>] [--lauf <json>] [--ausgelassen <txt>]\n',
    )
    process.exit(2)
  }
  /** @param {string} f */
  const json = (f) => JSON.parse(readFileSync(f, 'utf8'))
  const plan = json(a.plan)
  const o = {
    ergebnis: json(a.ergebnis),
    plan,
    pakete: json(a.pakete),
    stichprobe: a.stichprobe ? json(a.stichprobe) : [],
    ausgelassen: leseAusgelassen(
      a.ausgelassen ?? path.join(path.dirname(a.plan), 'ausgelassen.txt'),
    ),
    datum: a.datum,
    lauf: a.lauf ? json(a.lauf) : null,
  }
  for (const d of [baueBericht(o), baueBehebungsplan(o)]) {
    const ziel = path.join(a.aus, d.name)
    writeFileSync(ziel, d.text)
    process.stdout.write(`${ziel}\n`)
  }
}
