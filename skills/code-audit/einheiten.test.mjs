import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { STANDARD, waehle } from './blickwinkel.mjs'
import { bereite, schaetze, schneide, teileEin, teileStellen } from './einheiten.mjs'
import { ladeProjekt } from './projekt.mjs'

/**
 * @param {string} root
 * @param {string[]} args
 */
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' })
}

/**
 * Legt ein Wegwerf-Repo mit den Dateien an und committet sie.
 * @param {Record<string, string>} dateien
 * @returns {string}
 */
function repo(dateien) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'code-audit-einheiten-'))
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'test@example.invalid'])
  git(root, ['config', 'user.name', 'Test'])
  schreibe(root, dateien)
  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'start'])
  return root
}

/**
 * @param {string} root
 * @param {Record<string, string>} dateien
 */
function schreibe(root, dateien) {
  for (const [f, inhalt] of Object.entries(dateien)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    writeFileSync(path.join(root, f), inhalt)
  }
}

/** @param {number} n */
function zeilen(n) {
  return Array.from({ length: n }, (_, i) => `zeile ${i}`).join('\n') + '\n'
}

/** @returns {string} */
function aus() {
  return mkdtempSync(path.join(os.tmpdir(), 'code-audit-aus-'))
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function pfadeDerEinheiten(dir) {
  const units = JSON.parse(readFileSync(path.join(dir, 'units.json'), 'utf8'))
  return units.flatMap((/** @type {{liste: string}} */ u) =>
    readFileSync(u.liste, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('\t')[2]),
  )
}

/**
 * @param {string} dir
 * @returns {Map<string, string>}
 */
function ausgelassen(dir) {
  const text = readFileSync(path.join(dir, 'ausgelassen.txt'), 'utf8')
  return new Map(
    text
      .split('\n')
      .filter(Boolean)
      .map((l) => /** @type {[string, string]} */ (l.split('\t'))),
  )
}

test('jede Datei aus git ls-files steht in einer Einheit oder in ausgelassen', () => {
  const root = repo({
    'app/a.php': zeilen(10),
    'app/b.ts': zeilen(5),
    'composer.json': '{}\n',
    'vite.config.ts': zeilen(3),
    'resources/views/vendor/mail/html/button.blade.php': zeilen(4),
    'tests/ATest.php': zeilen(3),
    'README.md': '# x\n',
    'public/logo.png': '\x89PNG\x00\x00',
  })
  const dir = aus()
  bereite({ repo: root, aus: dir, projekt: ladeProjekt(root) })
  const gelesen = new Set(pfadeDerEinheiten(dir))
  const weg = ausgelassen(dir)
  const alle = git(root, ['ls-files']).split('\n').filter(Boolean)
  for (const f of alle) assert.ok(gelesen.has(f) !== weg.has(f), `${f} genau einmal zugeordnet`)
  assert.ok(gelesen.has('composer.json'))
  assert.ok(gelesen.has('resources/views/vendor/mail/html/button.blade.php'))
  assert.equal(weg.get('tests/ATest.php'), 'Test')
  assert.equal(weg.get('public/logo.png'), 'Binärdatei')
})

test('Pfad mit Leerzeichen und Umlaut bleibt erhalten', () => {
  const root = repo({ 'app/Grösse und Breite.php': zeilen(3) })
  const dir = aus()
  bereite({ repo: root, aus: dir, projekt: ladeProjekt(root) })
  assert.ok(pfadeDerEinheiten(dir).includes('app/Grösse und Breite.php'))
})

test('Datei über der Grenze bildet eigene Einheit', () => {
  const teile = schneide(
    [
      { pfad: 'a', zeilen: 10, status: 'V' },
      { pfad: 'gross', zeilen: 500, status: 'V' },
      { pfad: 'b', zeilen: 10, status: 'V' },
    ],
    100,
  )
  assert.deepEqual(
    teile.map((t) => t.map((d) => d.pfad)),
    [['a'], ['gross'], ['b']],
  )
})

test('schneide teilt gleichmässig unter der Grenze', () => {
  const dateien = Array.from({ length: 10 }, (_, i) => ({
    pfad: `f${i}`,
    zeilen: 30,
    status: /** @type {const} */ ('V'),
  }))
  const teile = schneide(dateien, 100)
  assert.equal(teile.length, 3)
  assert.equal(teile.flat().length, 10)
  for (const t of teile) assert.ok(t.reduce((s, d) => s + d.zeilen, 0) <= 120)
})

test('Delta: Umbenennung unter neuem Pfad, Löschung nur in geloescht.txt', () => {
  const root = repo({
    'app/alt.php': zeilen(50),
    'app/weg.php': zeilen(5),
    'app/bleibt.php': zeilen(5),
  })
  const basis = git(root, ['rev-parse', 'HEAD']).trim()
  git(root, ['mv', 'app/alt.php', 'app/neu.php'])
  git(root, ['rm', '-q', 'app/weg.php'])
  git(root, ['commit', '-qm', 'delta'])
  const dir = aus()
  const plan = bereite({ repo: root, aus: dir, projekt: ladeProjekt(root), delta: basis })
  const gelesen = pfadeDerEinheiten(dir)
  assert.deepEqual(gelesen, ['app/neu.php'])
  assert.equal(readFileSync(path.join(dir, 'geloescht.txt'), 'utf8'), 'app/weg.php\n')
  assert.equal(plan.modus, 'delta')
  assert.equal(plan.basis, basis)
})

test('Delta: geänderte Datei zählt min(Zeilen, 3×Änderung+40)', () => {
  const root = repo({ 'app/gross.php': zeilen(1000), 'app/klein.php': zeilen(10) })
  const basis = git(root, ['rev-parse', 'HEAD']).trim()
  schreibe(root, {
    'app/gross.php': zeilen(1000).replace('zeile 5\n', 'neu 5\n'),
    'app/klein.php': zeilen(12),
  })
  git(root, ['commit', '-qam', 'delta'])
  const dir = aus()
  bereite({ repo: root, aus: dir, projekt: ladeProjekt(root), delta: basis })
  const liste = JSON.parse(readFileSync(path.join(dir, 'units.json'), 'utf8'))[0].liste
  const zeilenJePfad = Object.fromEntries(
    readFileSync(liste, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [z, status, p] = l.split('\t')
        return [p, `${z} ${status}`]
      }),
  )
  assert.equal(zeilenJePfad['app/gross.php'], '46 M')
  assert.equal(zeilenJePfad['app/klein.php'], '12 M')
})

test('Stellen werden nach Verzeichnis zu höchstens je_leser geteilt', () => {
  const treffer = [
    ...Array.from({ length: 5 }, (_, i) => ({ pfad: 'a/x.php', zeile: i + 1, text: 't' })),
    ...Array.from({ length: 4 }, (_, i) => ({ pfad: 'b/y.php', zeile: i + 1, text: 't' })),
  ]
  const teile = teileStellen(treffer, 6)
  assert.equal(teile.flat().length, 9)
  for (const t of teile) assert.ok(t.length <= 6)
  assert.deepEqual(
    teile.map((t) => [...new Set(t.map((x) => x.pfad))]),
    [['a/x.php'], ['b/y.php']],
  )
})

test('Stellen-Leser bekommen ihre Trefferliste', () => {
  const root = repo({
    'app/q.php': 'DB::table(1)\nok\nDB::table(2)\n',
    'tests/QTest.php': 'DB::table(3)\n',
  })
  mkdirSync(path.join(root, '.claude'))
  writeFileSync(
    path.join(root, '.claude', 'code-audit.yml'),
    'stellen:\n  - { key: roh, titel: Rohabfragen, muster: "DB::table", auftrag: "Prüfe." }\n',
  )
  const dir = aus()
  const plan = bereite({ repo: root, aus: dir, projekt: ladeProjekt(root) })
  assert.equal(plan.stellen.length, 1)
  assert.equal(plan.stellen[0]?.anzahl, 2)
  assert.equal(
    readFileSync(plan.stellen[0]?.liste ?? '', 'utf8'),
    'app/q.php:1: DB::table(1)\napp/q.php:3: DB::table(2)\n',
  )
})

test('kleines Delta: keine Querschnitt-Leser, Checkliste mit neun Titeln', () => {
  const projekt = ladeProjekt(mkdtempSync(path.join(os.tmpdir(), 'code-audit-bw-')))
  const klein = waehle(projekt, 'delta', 1)
  assert.equal(klein.querschnitt.length, 0)
  assert.equal(klein.checkliste.length, 9)
  const voll = waehle(projekt, 'voll', 1)
  assert.equal(voll.querschnitt.length, 9)
  assert.equal(voll.checkliste.length, 0)
  assert.equal(STANDARD.length, 9)
})

test('blickwinkel.aus und zusatz verändern die Auswahl', () => {
  const projekt = ladeProjekt(mkdtempSync(path.join(os.tmpdir(), 'code-audit-bw-')))
  projekt.blickwinkel = {
    aus: ['kosten-kontingente'],
    zusatz: [{ key: 'mails', titel: 'Mails', auftrag: 'x' }],
  }
  const keys = waehle(projekt, 'voll', 1).querschnitt.map((q) => q.key)
  assert.ok(!keys.includes('kosten-kontingente'))
  assert.ok(keys.includes('mails'))
  assert.equal(keys.length, 9)
})

test('kleines Delta: Zusatz-Blickwinkel bringen ihren Auftrag in die Checkliste', () => {
  const projekt = ladeProjekt(mkdtempSync(path.join(os.tmpdir(), 'code-audit-bw-')))
  projekt.blickwinkel = {
    aus: [],
    zusatz: [{ key: 'mails', titel: 'Mails', auftrag: 'Lies jede Vorlage' }],
  }
  const { checkliste } = waehle(projekt, 'delta', 1)
  assert.equal(checkliste.length, 10)
  assert.equal(checkliste[9], 'Mails: Lies jede Vorlage')
  assert.deepEqual(
    checkliste.slice(0, 9),
    STANDARD.map((b) => b.titel),
  )
})

test('Schätzung = Agenten × tokens_je_agent', () => {
  const s = schaetze({ einheiten: 3, querschnitt: 2, stellen_teile: 3 }, 100)
  // Leser 8, Skeptiker 8, Kritiker 1, Lücken bis 12, Nachrunde bis 10
  assert.deepEqual(s, { agenten: 39, tokens: 3900, erwartet_agenten: 21, erwartet_tokens: 2100 })
})

test('Obergrenze zählt die Nachrunde jedes Blickwinkels', () => {
  // Befund aus rankscan: 65 Agenten liefen, die Obergrenze war 57.
  // Jeder Blickwinkel und jeder Stellen-Teil kann eine Nachrunde auslösen:
  // ein Leser und ein Skeptiker.
  const umfang = { einheiten: 10, querschnitt: 9, stellen_teile: 0 }
  const s = schaetze(umfang, 1)
  const leser = 19
  const nachrundeMax = 2 * 9
  assert.equal(s.agenten, 2 * leser + 1 + 12 + nachrundeMax)
})

test('Einheiten-Gruppen der Projektschicht gehen vor', () => {
  const root = repo({ 'app/Domains/A/x.php': zeilen(3), 'app/Http/y.php': zeilen(3) })
  const projekt = ladeProjekt(root)
  projekt.gruppen = [{ name: 'domain-a', pfade: ['app/Domains/A'], doku: 'a' }]
  const dir = aus()
  bereite({ repo: root, aus: dir, projekt })
  const units = JSON.parse(readFileSync(path.join(dir, 'units.json'), 'utf8'))
  assert.deepEqual(
    units.map((/** @type {{key: string, doku: string}} */ u) => [u.key, u.doku]),
    [
      ['01-domain-a', 'a'],
      ['02-app', ''],
    ],
  )
})

test('kleine Standard-Gruppen teilen sich eine Einheit bis zur Grenze', () => {
  const root = repo({
    'app/a.php': zeilen(10),
    'bin/b.mjs': zeilen(10),
    'lib/c.mjs': zeilen(10),
    'x.json': '{}\n',
  })
  const dir = aus()
  const plan = bereite({ repo: root, aus: dir, projekt: ladeProjekt(root), delta: undefined })
  assert.deepEqual(
    plan.einheiten.map((e) => [e.key, e.dateien]),
    [['01-app-bin-lib-wurzel', 4]],
  )
})

test('Delta: geänderte Tests liest eine eigene Einheit, im vollen Stand bleiben sie ausgelassen', () => {
  const root = repo({
    'lib/a.mjs': zeilen(5),
    'lib/a.test.mjs': zeilen(5),
    'tests/fixtures/x.json': '{}\n',
  })
  const basis = git(root, ['rev-parse', 'HEAD']).trim()
  schreibe(root, {
    'lib/a.mjs': zeilen(6),
    'lib/a.test.mjs': zeilen(7),
    'tests/fixtures/x.json': '{"a":1}\n',
  })
  git(root, ['commit', '-qam', 'delta'])
  const dir = aus()
  const plan = bereite({ repo: root, aus: dir, projekt: ladeProjekt(root), delta: basis })
  assert.deepEqual(
    plan.einheiten.map((e) => e.key),
    ['01-lib', '02-tests'],
  )
  assert.deepEqual(pfadeDerEinheiten(dir), ['lib/a.mjs', 'lib/a.test.mjs'])
  assert.equal(ausgelassen(dir).get('tests/fixtures/x.json'), 'Testdaten')
  const voll = aus()
  bereite({ repo: root, aus: voll, projekt: ladeProjekt(root) })
  assert.equal(ausgelassen(voll).get('lib/a.test.mjs'), 'Test')
})

test('Delta: kleine Gruppen der Projektschicht teilen sich eine Einheit, Tests bleiben eigen', () => {
  const root = repo({
    'app/A/x.php': zeilen(3),
    'app/B/y.php': zeilen(3),
    'app/C/z.php': zeilen(3),
    'lib/a.test.mjs': zeilen(3),
  })
  const basis = git(root, ['rev-parse', 'HEAD']).trim()
  schreibe(root, {
    'app/A/x.php': zeilen(4),
    'app/B/y.php': zeilen(4),
    'app/C/z.php': zeilen(4),
    'lib/a.test.mjs': zeilen(4),
  })
  git(root, ['commit', '-qam', 'delta'])
  const projekt = ladeProjekt(root)
  projekt.gruppen = [
    { name: 'a', pfade: ['app/A'], doku: 'doku-a' },
    { name: 'b', pfade: ['app/B'], doku: '' },
    { name: 'c', pfade: ['app/C'], doku: 'doku-c' },
  ]
  const plan = bereite({ repo: root, aus: aus(), projekt, delta: basis })
  assert.deepEqual(
    plan.einheiten.map((e) => [e.key, e.gruppe, e.doku, e.dateien]),
    [
      ['01-a-b-c', 'a, b, c', 'doku-a, doku-c', 3],
      ['02-tests', 'tests', '', 1],
    ],
  )
  const voll = bereite({ repo: root, aus: aus(), projekt })
  assert.deepEqual(
    voll.einheiten.map((e) => e.key),
    ['01-a', '02-b', '03-c'],
  )
})

test('zusammengelegte Einheit nennt gleiche Doku einmal', () => {
  const d = (/** @type {string} */ pfad) => ({
    pfad,
    zeilen: 5,
    status: /** @type {const} */ ('M'),
  })
  const teile = teileEin(
    [
      { name: 'a', doku: 'konto', dateien: [d('a.php')], fest: false },
      { name: 'b', doku: 'konto', dateien: [d('b.php')], fest: false },
    ],
    100,
  )
  assert.deepEqual(
    teile.map((t) => [t.namen, t.doku]),
    [[['a', 'b'], 'konto']],
  )
})
