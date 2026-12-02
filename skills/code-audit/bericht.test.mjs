import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baueBehebungsplan, baueBericht, pruefePakete, quote } from './bericht.mjs'

/** @param {string} id */
function befund(id) {
  return {
    einheit: '01-app',
    id,
    kat: 'F',
    schwere: 'mittel',
    ort: `app/${id}.php:3`,
    befund: `Befund ${id}. Zweiter Satz.`,
    beleg: 'Beleg',
    vorschlag: 'Vorschlag',
    kleiner_fix: true,
    stand: 'belegt',
    urteil: 'bestaetigt',
    gegen: 'hält',
  }
}

const ERGEBNIS = {
  summary: [
    {
      einheit: '01-app',
      titel: '01-app',
      befunde: 5,
      tief: 3,
      widerlegt: 1,
      abdeckung: {
        ganz_gelesen: 4,
        nur_suchmuster: 0,
        stellen_gesamt: 0,
        stellen_an_quelle_geprueft: 0,
        nicht_geprueft: 'keine',
      },
      bericht: '/s/einheiten/01-app.md',
    },
    {
      einheit: 's-roh-1-nachrunde',
      titel: 'Nachrunde',
      befunde: 0,
      tief: 0,
      widerlegt: 0,
      abdeckung: {
        ganz_gelesen: 0,
        nur_suchmuster: 0,
        stellen_gesamt: 3,
        stellen_an_quelle_geprueft: 2,
        nicht_geprueft: 'b.php:9',
      },
      bericht: null,
    },
  ],
  befunde: [befund('F1'), befund('F2')],
  luecken: [{ key: 'mails', auftrag: 'lies', grund: 'fehlt' }],
  ohne_ergebnis: ['q-testqualitaet'],
}

const PLAN = {
  modus: 'delta',
  projekt_name: 'beispiel',
  basis: '1111111111aaaa',
  kopf: '2222222222bbbb',
  dateien: 4,
  zeilen: 120,
  einheiten: [{ key: '01-app' }],
  querschnitt: [],
  stellen: [{ key: 's-roh-1' }],
  ausgelassen: 1,
}

const P1 = {
  key: 'P1',
  titel: 'Fehlerpfade',
  prioritaet: 'mittel',
  befunde: [0, 1],
  text: 'Zwei Fehler.',
  testweg: 'Test je Pfad.',
}
const PAKETE = [P1]

test('Befund in keinem oder zwei Paketen bricht ab', () => {
  assert.throws(() => pruefePakete(2, [{ ...P1, befunde: [0] }]), /1 in keinem Paket/)
  assert.throws(
    () =>
      pruefePakete(2, [
        { ...P1, befunde: [0, 1] },
        { ...P1, key: 'P2', befunde: [1] },
      ]),
    /1 in zwei Paketen/,
  )
  assert.throws(() => pruefePakete(2, [{ ...P1, befunde: [0, 1, 2] }]), /2 gibt es nicht/)
  pruefePakete(2, PAKETE)
})

test('Quote: 7 von 8 hält', () => {
  const stichprobe = Array.from({ length: 8 }, (_, i) => ({
    index: i,
    test: `t${i}`,
    ergebnis: /** @type {'haelt' | 'widerlegt'} */ (i === 3 ? 'widerlegt' : 'haelt'),
  }))
  assert.deepEqual(quote(stichprobe), { gesamt: 8, haelt: 7, widerlegt: 1 })
})

test('Delta-Bericht trägt Basis und Kopf im Titel und Dateinamen', () => {
  const b = baueBericht({
    ergebnis: ERGEBNIS,
    plan: PLAN,
    pakete: PAKETE,
    stichprobe: [],
    ausgelassen: [],
    datum: '2026-12-02',
    lauf: null,
  })
  assert.equal(b.name, '2026-12-02-code-audit-delta.md')
  assert.match(b.text, /^# Code-Audit beispiel, Delta 111111111\.\.222222222 \(02\.12\.2026\)/)
  assert.match(b.text, /\| P1\.1 \| F \| mittel \| `app\/F1\.php:3` \| Befund F1\. \|/)
})

test('ausgelassene Dateien erscheinen mit Grund', () => {
  const b = baueBericht({
    ergebnis: ERGEBNIS,
    plan: PLAN,
    pakete: PAKETE,
    stichprobe: [],
    ausgelassen: [
      { pfad: 'tests/a.test.mjs', grund: 'Test' },
      { pfad: 'logo.png', grund: 'Binärdatei' },
    ],
    datum: '2026-12-02',
    lauf: null,
  })
  assert.match(b.text, /- Test \(1\): `tests\/a\.test\.mjs`/)
  assert.match(b.text, /- Binärdatei \(1\): `logo\.png`/)
})

test('Bericht nennt Lücken, Agenten ohne Ergebnis und offene Stellen', () => {
  const b = baueBericht({
    ergebnis: ERGEBNIS,
    plan: PLAN,
    pakete: PAKETE,
    stichprobe: [],
    ausgelassen: [],
    datum: '2026-12-02',
    lauf: null,
  })
  assert.match(b.text, /\*\*mails\*\*: fehlt/)
  assert.match(b.text, /q-testqualitaet/)
  assert.match(b.text, /s-roh-1-nachrunde: b\.php:9/)
  assert.match(b.text, /Keine Stichprobe/)
})

test('Behebungsplan listet jeden Befund mit Gegenprüfung und Stichprobe', () => {
  const p = baueBehebungsplan({
    ergebnis: ERGEBNIS,
    plan: PLAN,
    pakete: PAKETE,
    stichprobe: [{ index: 1, test: 'tests/F2Test.php', ergebnis: 'widerlegt' }],
    datum: '2026-12-02',
  })
  assert.equal(p.name, '2026-12-02-code-audit-delta-behebungsplan.md')
  assert.match(p.text, /### P1\.1 Fehler: `app\/F1\.php:3` \(01-app F1, klein\)/)
  assert.match(p.text, /Gegenprüfung \(bestaetigt\): hält/)
  assert.match(p.text, /Stichprobe: widerlegt mit `tests\/F2Test\.php`/)
})

test('eine Einheit steht in der Einzahl', () => {
  const b = baueBericht({
    ergebnis: ERGEBNIS,
    plan: PLAN,
    pakete: PAKETE,
    stichprobe: [],
    ausgelassen: [],
    datum: '2026-12-02',
    lauf: null,
  })
  assert.match(b.text, /4 Dateien mit rund 120 Zeilen in 1 Einheit\./)
})

// Befund aus rankscan vom 02.12.2026: «91 Befunde, 0 hoch, 8 mittel, 78 tief»
// unterschlug 5 abgestufte Befunde. Die Zahlen gingen nicht auf.
test('Kurzfassung nennt abgestufte und zusammengelegte Befunde', () => {
  const zeile = /** @type {typeof ERGEBNIS.summary[0]} */ (ERGEBNIS.summary[0])
  const ergebnis = {
    ...ERGEBNIS,
    summary: [{ ...zeile, befunde: 91, tief: 78, widerlegt: 0, abgestuft: 5 }],
    befunde: [befund('F1'), { ...befund('F2'), auch: ['q-fehler/F7'] }],
    zusammengelegt: 6,
  }
  const { text } = baueBericht({
    ergebnis,
    plan: PLAN,
    pakete: [P1],
    stichprobe: [],
    ausgelassen: [],
    datum: '2026-12-02',
    lauf: null,
  })
  assert.match(
    text,
    /Zahlen: 91 Befunde, davon 0 hoch und 2 mittel nach Gegenprüfung, 78 tief \(ohne Gegenprüfung\), 5 bei der Gegenprüfung auf tief abgestuft, 0 widerlegt, 6 doppelt gemeldet und zusammengelegt\./,
  )
  assert.match(text, /\| abgestuft \|/)
  assert.match(text, /auch q-fehler\/F7/)
})

test('Kurzfassung: altes Ergebnis ohne abgestuft zählt 0', () => {
  const { text } = baueBericht({
    ergebnis: ERGEBNIS,
    plan: PLAN,
    pakete: [P1],
    stichprobe: [],
    ausgelassen: [],
    datum: '2026-12-02',
    lauf: null,
  })
  assert.match(text, /0 bei der Gegenprüfung auf tief abgestuft, 1 widerlegt, 0 doppelt gemeldet/)
})
