import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseYaml, YamlError } from './yaml.mjs'

test('flache Map mit Skalartypen', () => {
  assert.deepEqual(parseYaml('version: 1\nlevel: standard\nbaseline: true\nleer: null'), {
    version: 1,
    level: 'standard',
    baseline: true,
    leer: null,
  })
})

test('Kommentare und Leerzeilen werden ignoriert', () => {
  const y = `# Kopfkommentar
version: 1   # nachgestellt

level: strict
`
  assert.deepEqual(parseYaml(y), { version: 1, level: 'strict' })
})

test('Raute in Anführungszeichen ist kein Kommentar', () => {
  assert.deepEqual(parseYaml('farbe: "#ff0000"'), { farbe: '#ff0000' })
})

test('Sequenz aus Block-Maps', () => {
  const y = `components:
  - path: ads-cockpit/backend
    stack: laravel
    php: "8.3"
    phpstan_level: 5
  - path: ads-cockpit/frontend
    stack: react-ts
`
  assert.deepEqual(parseYaml(y), {
    components: [
      { path: 'ads-cockpit/backend', stack: 'laravel', php: '8.3', phpstan_level: 5 },
      { path: 'ads-cockpit/frontend', stack: 'react-ts' },
    ],
  })
})

test('Sequenz mit Inline-Maps', () => {
  const y = `components:
  - { path: ".", stack: next-ts }
`
  assert.deepEqual(parseYaml(y), { components: [{ path: '.', stack: 'next-ts' }] })
})

test('vollständige quality.yml wie im Bauplan', () => {
  const y = `version: 1
level: strict
baseline: true
components:
  - path: ads-cockpit/backend
    stack: laravel
    php: "8.3"
    phpstan_level: 5      # gemessen: 429 Fehler
  - path: ads-cockpit/frontend
    stack: react-ts
`
  // Ungeprüfter YAML-Wert: die Assertions unten prüfen die Struktur.
  const c = /** @type {any} */ (parseYaml(y))
  assert.equal(c.level, 'strict')
  assert.equal(c.baseline, true)
  assert.equal(c.components.length, 2)
  assert.equal(c.components[0].phpstan_level, 5)
  assert.equal(c.components[1].stack, 'react-ts')
})

test('Inline-Liste', () => {
  assert.deepEqual(parseYaml('pfade: [app, database, routes]'), {
    pfade: ['app', 'database', 'routes'],
  })
})

test('verschachtelte Map', () => {
  const y = `security:
  gitleaks: true
  audit:
    php: true
    js: false
`
  assert.deepEqual(parseYaml(y), {
    security: { gitleaks: true, audit: { php: true, js: false } },
  })
})

test('Tabulatoren werden abgelehnt', () => {
  assert.throws(() => parseYaml('a:\n\tb: 1'), YamlError)
})

test('fehlender Doppelpunkt wird abgelehnt', () => {
  assert.throws(() => parseYaml('kaputt'), YamlError)
})

test('leere Datei ergibt leere Map', () => {
  assert.deepEqual(parseYaml(''), {})
  assert.deepEqual(parseYaml('# nur ein Kommentar\n'), {})
})

test('Doppelpunkt im Wert bleibt erhalten', () => {
  assert.deepEqual(parseYaml('url: https://example.com/pfad'), {
    url: 'https://example.com/pfad',
  })
})

test('Sequenz direkt unter Schlüssel ohne Zusatzeinrückung', () => {
  const y = `components:
- path: .
  stack: laravel
`
  assert.deepEqual(parseYaml(y), { components: [{ path: '.', stack: 'laravel' }] })
})

// Befund aus rankscan vom 02.12.2026: In einfachen Anführungszeichen wirkte ein
// Backslash als Escape. Regex-Muster brauchten darum einen doppelten Backslash.
test('einfache Anführungszeichen: Backslash bleibt wörtlich', () => {
  assert.deepEqual(parseYaml("muster: 'DB::table\\('\n"), { muster: 'DB::table\\(' })
  assert.deepEqual(parseYaml("pfad: 'a\\\\b'\n"), { pfad: 'a\\\\b' })
})

test("einfache Anführungszeichen: '' steht für ein Anführungszeichen", () => {
  assert.deepEqual(parseYaml("text: 'it''s'\n"), { text: "it's" })
})

test('doppelte Anführungszeichen: Backslash wirkt weiter als Escape', () => {
  assert.deepEqual(parseYaml('muster: "DB::table\\\\("\n'), { muster: 'DB::table\\(' })
  assert.deepEqual(parseYaml('text: "sag \\"ja\\""\n'), { text: 'sag "ja"' })
})

test('doppelte Anführungszeichen: Steuerzeichen wie in YAML', () => {
  assert.deepEqual(parseYaml('text: "a\\nb"\n'), { text: 'a\nb' })
  assert.deepEqual(parseYaml('text: "a\\tb"\n'), { text: 'a\tb' })
  assert.deepEqual(parseYaml('text: "a\\rb\\0"\n'), { text: 'a\rb\0' })
  assert.deepEqual(parseYaml('text: "a\\/b"\n'), { text: 'a/b' })
})

test('doppelte Anführungszeichen: Zeichen per Hex-Code', () => {
  assert.deepEqual(parseYaml('text: "\\x41\\u00e9\\U0001F600"\n'), { text: 'Aé😀' })
})

test('doppelte Anführungszeichen: unbekanntes Escape wird abgelehnt', () => {
  assert.throws(
    () => parseYaml('a: 1\ntext: "a\\qb"\n'),
    (e) => e instanceof YamlError && /Zeile 2/.test(e.message),
  )
  assert.throws(() => parseYaml('text: "\\x4"\n'), YamlError)
})

test('Inline-Liste: Escape in doppelten Anführungszeichen', () => {
  assert.deepEqual(parseYaml('liste: ["a\\nb", "c"]\n'), { liste: ['a\nb', 'c'] })
})

test('Inline-Liste: Backslash am Ende in einfachen Anführungszeichen', () => {
  assert.deepEqual(parseYaml("liste: ['a\\', 'b']\n"), { liste: ['a\\', 'b'] })
})
