import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const QUELLE = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'workflow-code-audit.js'),
  'utf8',
)

/**
 * @typedef {{label?: string, phase?: string, schema?: object}} Optionen
 * @typedef {(prompt: string, o: Optionen) => unknown} Antwort
 */

// Das Workflow-Tool führt den Körper nach dem meta-Block in einem async-Kontext aus.
const AsyncFunction = /** @type {FunctionConstructor} */ (
  Object.getPrototypeOf(async () => {}).constructor
)

/**
 * Führt das Skript mit Attrappen für die Hooks des Workflow-Tools aus.
 * @param {Record<string, unknown>} args
 * @param {Antwort} antwort
 */
async function lauf(args, antwort) {
  /** @type {{label: string, phase: string, prompt: string}[]} */
  const aufrufe = []
  /** @type {string[]} */
  const logs = []
  /** @param {string} prompt @param {Optionen} o */
  const agent = async (prompt, o) => {
    aufrufe.push({ label: o.label ?? '', phase: o.phase ?? '', prompt })
    return antwort(prompt, o)
  }
  /** @param {unknown[]} items @param {...Function} stufen */
  const pipeline = async (items, ...stufen) => {
    const aus = []
    for (const [i, it] of items.entries()) {
      /** @type {unknown} */
      let r = it
      try {
        for (const s of stufen) r = await s(r, it, i)
      } catch {
        r = null
      }
      aus.push(r)
    }
    return aus
  }
  /** @param {(() => Promise<unknown>)[]} thunks */
  const parallel = async (thunks) => Promise.all(thunks.map((t) => t().catch(() => null)))
  const koerper = QUELLE.replace(/^export const meta = /m, 'const meta = ')
  const fn = new AsyncFunction('agent', 'pipeline', 'parallel', 'phase', 'log', 'args', koerper)
  const ergebnis = await fn(
    agent,
    pipeline,
    parallel,
    () => {},
    (/** @type {string} */ m) => logs.push(m),
    args,
  )
  return { ergebnis, aufrufe, logs }
}

const ARGS = {
  projekt_name: 'beispiel',
  modus: 'voll',
  repo: '/repo',
  scratch: '/s',
  basis: null,
  kopf: 'abcdef1234567',
  regeln: ['CLAUDE.md'],
  doku: '',
  suchraum: [],
  einheiten: [{ key: '01-app', liste: '/s/units/01-app.txt', doku: '' }],
  querschnitt: [],
  checkliste: [],
  stellen: [],
  bekannte_befunde: [],
  maschinell: '/s/m/index.json',
  ausgelassen: '/s/ausgelassen.txt',
  geloescht: null,
}

/**
 * @param {Partial<{gesamt: number, geprueft: number}>} [s]
 * @param {{id: string, schwere: string}[]} [befunde]
 */
function leser(s = {}, befunde = []) {
  return {
    abdeckung: {
      ganz_gelesen: 1,
      nur_suchmuster: 0,
      stellen_gesamt: s.gesamt ?? 0,
      stellen_an_quelle_geprueft: s.geprueft ?? 0,
      nicht_geprueft: 'a.php:1',
    },
    befunde: befunde.map((b) => ({
      ...b,
      kategorie: 'F',
      ort: 'a.php:1',
      befund: 'x',
      beleg: 'y',
      stand: 'belegt',
      vorschlag: 'z',
      kleiner_fix: true,
    })),
    verworfen: [],
  }
}

test('widerlegter Befund fehlt in befunde, bestätigter bleibt', async () => {
  const { ergebnis } = await lauf(ARGS, (_p, o) => {
    if (o.label === 'lesen:01-app')
      return leser({}, [
        { id: 'F1', schwere: 'mittel' },
        { id: 'F2', schwere: 'mittel' },
        { id: 'F3', schwere: 'tief' },
      ])
    if (o.label === 'pruefen:01-app')
      return {
        bericht_datei: '/s/einheiten/01-app.md',
        urteile: [
          { id: 'F1', urteil: 'widerlegt', schwere_neu: 'mittel', begruendung: 'Prüfung oben' },
          { id: 'F2', urteil: 'bestaetigt', schwere_neu: 'mittel', begruendung: 'hält' },
        ],
      }
    return { luecken: [] }
  })
  assert.deepEqual(
    ergebnis.befunde.map((/** @type {{id: string, urteil: string}} */ b) => [b.id, b.urteil]),
    [['F2', 'bestaetigt']],
  )
  assert.equal(ergebnis.summary[0].widerlegt, 1)
  assert.equal(ergebnis.summary[0].tief, 1)
})

test('Skeptiker stuft auf tief ab: summary zählt abgestuft', async () => {
  const { ergebnis } = await lauf(ARGS, (_p, o) => {
    if (o.label === 'lesen:01-app')
      return leser({}, [
        { id: 'F1', schwere: 'mittel' },
        { id: 'F2', schwere: 'mittel' },
      ])
    if (o.label === 'pruefen:01-app')
      return {
        bericht_datei: '/s/einheiten/01-app.md',
        urteile: [
          { id: 'F1', urteil: 'bestaetigt', schwere_neu: 'tief', begruendung: 'klein' },
          { id: 'F2', urteil: 'bestaetigt', schwere_neu: 'mittel', begruendung: 'hält' },
        ],
      }
    return { luecken: [] }
  })
  assert.equal(ergebnis.befunde.length, 1)
  assert.equal(ergebnis.summary[0].abgestuft, 1)
})

// Befund aus rankscan vom 02.12.2026: Zwei Leser meldeten dieselbe Stelle.
// Behebungsplan und Quote der Stichprobe zählten sie doppelt.
test('zwei Leser melden dieselbe Stelle: ein Befund, auch nennt den zweiten', async () => {
  const args = {
    ...ARGS,
    querschnitt: [{ key: 'fehler', titel: 'Fehlerpfade', auftrag: 'Prüfe.' }],
  }
  /** @param {string} id @param {string} schwere @param {string} kategorie @param {string} ort */
  const b = (id, schwere, kategorie, ort) => ({
    id,
    schwere,
    kategorie,
    ort,
    befund: 'x',
    beleg: 'y',
    stand: 'belegt',
    vorschlag: 'z',
    kleiner_fix: true,
  })
  const { ergebnis } = await lauf(args, (_p, o) => {
    if (o.label === 'lesen:01-app')
      return { ...leser(), befunde: [b('F1', 'mittel', 'F', 'app/a.php:148')] }
    if (o.label === 'lesen:q-fehler')
      return {
        ...leser(),
        befunde: [b('F1', 'hoch', 'F', ' app/a.php:148 '), b('F2', 'mittel', 'S', 'app/a.php:148')],
      }
    if (o.label?.startsWith('pruefen:')) return { bericht_datei: 'x', urteile: [] }
    return { luecken: [] }
  })
  assert.deepEqual(
    ergebnis.befunde.map(
      (/** @type {{einheit: string, id: string, schwere: string, auch?: string[]}} */ x) => [
        x.einheit,
        x.id,
        x.schwere,
        x.auch ?? [],
      ],
    ),
    [
      ['01-app', 'F1', 'hoch', ['q-fehler/F1']],
      ['q-fehler', 'F2', 'mittel', []],
    ],
  )
  assert.equal(ergebnis.zusammengelegt, 1)
})

test('Stellen-Leser mit offenen Stellen löst Nachrunde aus', async () => {
  const args = {
    ...ARGS,
    einheiten: [],
    stellen: [
      {
        key: 's-roh-1',
        titel: 'Roh (Teil 1 von 1)',
        auftrag: 'Prüfe.',
        liste: '/s/stellen/s-roh-1.txt',
        anzahl: 10,
      },
    ],
  }
  const { aufrufe } = await lauf(args, (_p, o) => {
    if (o.label === 'lesen:s-roh-1') return leser({ gesamt: 10, geprueft: 7 })
    if (o.label?.startsWith('lesen:')) return leser({ gesamt: 3, geprueft: 3 })
    if (o.label?.startsWith('pruefen:')) return { bericht_datei: 'x', urteile: [] }
    return { luecken: [] }
  })
  const labels = aufrufe.map((a) => a.label)
  assert.deepEqual(labels, [
    'lesen:s-roh-1',
    'pruefen:s-roh-1',
    'lesen:s-roh-1-nachrunde',
    'pruefen:s-roh-1-nachrunde',
    'kritiker',
  ])
  assert.equal(aufrufe[2]?.phase, 'Nachrunde')
  assert.match(aufrufe[2]?.prompt ?? '', /3 von 10 Stellen/)
})

test('Leser liefert null: Key in ohne_ergebnis, Kritiker läuft', async () => {
  const { ergebnis, aufrufe } = await lauf(ARGS, (_p, o) =>
    o.label === 'kritiker' ? { luecken: [] } : null,
  )
  assert.deepEqual(ergebnis.ohne_ergebnis, ['01-app'])
  assert.ok(aufrufe.some((a) => a.label === 'kritiker'))
})

test('Kritiker nennt acht Lücken: sechs laufen, log nennt zwei', async () => {
  const luecken = Array.from({ length: 8 }, (_, i) => ({
    key: `g${i + 1}`,
    auftrag: 'lies',
    grund: 'fehlt',
  }))
  const { ergebnis, aufrufe, logs } = await lauf(ARGS, (_p, o) => {
    if (o.label === 'kritiker') return { luecken }
    if (o.label?.startsWith('lesen:')) return leser()
    return { bericht_datei: 'x', urteile: [] }
  })
  assert.equal(aufrufe.filter((a) => a.label.startsWith('lesen:l-')).length, 6)
  assert.equal(ergebnis.luecken.length, 8)
  assert.ok(logs.some((l) => /8 Lücken, 6 laufen, 2 nicht: g7, g8/.test(l)))
})

test('Delta-Leser bekommen Diff-Regel und Checkliste', async () => {
  const args = {
    ...ARGS,
    modus: 'delta',
    basis: '1111111111',
    checkliste: ['Zeitzonen und Datumsgrenzen'],
    geloescht: '/s/geloescht.txt',
  }
  const { aufrufe } = await lauf(args, (_p, o) => (o.label === 'kritiker' ? { luecken: [] } : null))
  const p = aufrufe[0]?.prompt ?? ''
  assert.match(p, /git diff 1111111111 abcdef1234567 -- <pfad>/)
  assert.match(p, /- Zeitzonen und Datumsgrenzen/)
  assert.match(p, /\/s\/geloescht\.txt/)
})

test('meta ist ein reines Literal mit den vier Phasen', () => {
  const ende = QUELLE.indexOf('\n}\n')
  const meta = QUELLE.slice(0, ende + 2)
  assert.ok(meta.startsWith('export const meta = {'))
  assert.ok(!meta.includes('${'), 'keine Interpolation')
  const titel = [...meta.matchAll(/title: '([^']+)'/g)].map((m) => m[1])
  assert.deepEqual(titel, ['Lesen', 'Gegenprüfen', 'Nachrunde', 'Lücken'])
})

test('kein Projekt- oder Firmenname im Skript', () => {
  assert.doesNotMatch(QUELLE, /rankscan|standout|klarplan/i)
  assert.doesNotMatch(QUELLE, /Date\.now|Math\.random|new Date\(\)/)
})
