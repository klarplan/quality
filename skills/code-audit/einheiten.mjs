#!/usr/bin/env node
// Schneidet das Repo oder das Delta in Einheiten für die Leser des Code-Audits.
// Quelle ist der Git-Baum, nicht das Dateisystem: Jede Datei landet in einer Einheit
// oder mit Grund in ausgelassen.txt. Dazu kommen Stellen-Listen und die Schätzung.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { waehle } from './blickwinkel.mjs'
import { ladeProjekt } from './projekt.mjs'

/** @typedef {import('./projekt.mjs').Projekt} Projekt */
/** @typedef {import('./projekt.mjs').Blickwinkel} Blickwinkel */
/** @typedef {'V' | 'A' | 'M' | 'R'} Status V = voller Stand, A = neu, M = geändert, R = umbenannt */
/** @typedef {{pfad: string, zeilen: number, status: Status}} Datei */
/** @typedef {{pfad: string, zeile: number, text: string}} Treffer */
/** @typedef {{key: string, liste: string, dateien: number, zeilen: number, doku: string, gruppe: string}} Einheit */
/** @typedef {{key: string, titel: string, auftrag: string, liste: string, anzahl: number}} StellenTeil */
/**
 * @typedef {{
 *   modus: 'voll' | 'delta',
 *   repo: string,
 *   projekt_name: string,
 *   basis: string | null,
 *   kopf: string,
 *   dateien: number,
 *   zeilen: number,
 *   einheiten: Einheit[],
 *   querschnitt: Blickwinkel[],
 *   checkliste: string[],
 *   stellen: StellenTeil[],
 *   ausgelassen: number,
 *   agenten: number,
 *   tokens: number,
 *   erwartet_agenten: number,
 *   erwartet_tokens: number,
 * }} Plan
 */

// Endungen, die nie Quelltext sind. Dazu zählt jede Datei mit Nullbyte am Anfang.
const BINAER = new Set(
  'png jpg jpeg gif webp ico bmp tif tiff avif pdf zip gz tgz bz2 xz 7z rar jar woff woff2 ttf otf eot mp3 mp4 mov webm wav ogg psd sketch fig xlsx docx pptx sqlite db'.split(
    ' ',
  ),
)

/**
 * @param {string} root
 * @param {string[]} args
 * @param {string} [input]
 * @returns {Buffer}
 */
function git(root, args, input) {
  const r = spawnSync('git', args, { cwd: root, input, maxBuffer: 1 << 30 })
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} scheiterte: ${String(r.stderr).trim()}`)
  }
  return r.stdout
}

/**
 * Wandelt ein Muster mit *, ** und ? in einen regulären Ausdruck.
 * @param {string} muster
 * @returns {RegExp}
 */
export function alsRegex(muster) {
  let re = ''
  for (let i = 0; i < muster.length; i++) {
    const c = muster[i] ?? ''
    if (muster.startsWith('**/', i)) {
      re += '(?:.*/)?'
      i += 2
    } else if (muster.startsWith('/**', i) && i + 3 === muster.length) {
      re += '(?:/.*)?'
      i += 2
    } else if (muster.startsWith('**', i)) {
      re += '.*'
      i += 1
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/**
 * Liest den Inhalt der Dateien im Stand kopf in einem einzigen git-Aufruf.
 * @param {string} root
 * @param {string} kopf
 * @param {string[]} pfade
 * @returns {Map<string, Buffer>}
 */
function inhalte(root, kopf, pfade) {
  /** @type {Map<string, Buffer>} */
  const aus = new Map()
  if (pfade.length === 0) return aus
  const roh = git(root, ['cat-file', '--batch'], pfade.map((p) => `${kopf}:${p}`).join('\n') + '\n')
  let pos = 0
  for (const p of pfade) {
    const ende = roh.indexOf(10, pos)
    const kopfzeile = roh.subarray(pos, ende).toString('utf8')
    pos = ende + 1
    const teile = kopfzeile.split(' ')
    if (teile[1] !== 'blob') continue
    const groesse = Number(teile[2])
    aus.set(p, roh.subarray(pos, pos + groesse))
    pos += groesse + 1
  }
  return aus
}

/**
 * @param {Buffer} inhalt
 * @returns {number}
 */
function zaehleZeilen(inhalt) {
  if (inhalt.length === 0) return 0
  let n = 0
  for (const b of inhalt) if (b === 10) n++
  return inhalt[inhalt.length - 1] === 10 ? n : n + 1
}

/**
 * Bestimmt den Grund, warum eine Datei nicht gelesen wird, oder null.
 * @param {string} pfad
 * @param {Buffer | undefined} inhalt
 * @param {Projekt} projekt
 * @returns {string | null}
 */
export function grundFuerAuslassen(pfad, inhalt, projekt) {
  if (inhalt === undefined) return 'kein Blob (Submodul oder Link)'
  const endung = path.extname(pfad).slice(1).toLowerCase()
  if (BINAER.has(endung) || inhalt.subarray(0, 8000).includes(0)) return 'Binärdatei'
  if (projekt.einschluss.some((m) => alsRegex(m).test(pfad))) return null
  const treffer = projekt.ausschluss.find((a) => alsRegex(a.muster).test(pfad))
  return treffer ? treffer.grund : null
}

/**
 * Teilt Dateien in Einheiten unter der Grenze. Eine Datei über der Grenze
 * bildet eine eigene Einheit und wird nicht geteilt.
 * @param {Datei[]} dateien
 * @param {number} grenze
 * @returns {Datei[][]}
 */
export function schneide(dateien, grenze) {
  /** @type {Datei[][]} */
  const teile = []
  /** @type {Datei[]} */
  let block = []
  const bloecke = []
  for (const d of dateien) {
    if (d.zeilen > grenze) {
      if (block.length) bloecke.push(block)
      bloecke.push([d])
      block = []
    } else block.push(d)
  }
  if (block.length) bloecke.push(block)
  for (const b of bloecke) {
    const summe = b.reduce((s, d) => s + d.zeilen, 0)
    if (b.length === 1 || summe <= grenze) {
      teile.push(b)
      continue
    }
    const k = Math.ceil(summe / grenze)
    const ziel = summe / k
    /** @type {Datei[]} */
    let aktuell = []
    let acc = 0
    let anzahl = 1
    // Wie die Vorlage: ein neuer Teil beginnt, sobald der Teil das Ziel erreicht.
    // Ein Teil kann darum um eine Datei über dem Ziel liegen.
    for (const d of b) {
      if (acc >= ziel && anzahl < k) {
        anzahl++
        teile.push(aktuell)
        aktuell = []
        acc = 0
      }
      aktuell.push(d)
      acc += d.zeilen
    }
    if (aktuell.length) teile.push(aktuell)
  }
  return teile
}

/**
 * Teilt Treffer nach Verzeichnis in Pakete von höchstens jeLeser Stellen.
 * Ab der halben Grösse beginnt bei einem neuen Verzeichnis ein neues Paket.
 * @param {Treffer[]} treffer
 * @param {number} jeLeser
 * @returns {Treffer[][]}
 */
export function teileStellen(treffer, jeLeser) {
  const sortiert = [...treffer].sort((a, b) =>
    a.pfad === b.pfad ? a.zeile - b.zeile : a.pfad < b.pfad ? -1 : 1,
  )
  /** @type {Treffer[][]} */
  const teile = []
  /** @type {Treffer[]} */
  let aktuell = []
  for (const t of sortiert) {
    const letzter = aktuell[aktuell.length - 1]
    const neuesVerzeichnis =
      letzter !== undefined && path.dirname(letzter.pfad) !== path.dirname(t.pfad)
    if (aktuell.length >= jeLeser || (neuesVerzeichnis && aktuell.length >= jeLeser / 2)) {
      teile.push(aktuell)
      aktuell = []
    }
    aktuell.push(t)
  }
  if (aktuell.length) teile.push(aktuell)
  return teile
}

/**
 * Schätzt Agenten und Tokens.
 * Leser = Einheiten + Querschnitt + Stellen-Teile; je Leser ein Skeptiker; ein Kritiker.
 * Jeder Blickwinkel und jeder Stellen-Teil kann eine Nachrunde auslösen: ein Leser und ein Skeptiker.
 * «erwartet» rechnet ohne Lücken-Runde und mit einer Nachrunde je zwei Stellen-Teile.
 * «agenten» und «tokens» sind die Obergrenze: sechs Lücken mit Skeptiker und jede mögliche Nachrunde.
 * @param {{einheiten: number, querschnitt: number, stellen_teile: number}} umfang
 * @param {number} tokensJeAgent
 * @returns {{agenten: number, tokens: number, erwartet_agenten: number, erwartet_tokens: number}}
 */
export function schaetze(umfang, tokensJeAgent) {
  const leser = umfang.einheiten + umfang.querschnitt + umfang.stellen_teile
  const nachrunde = 2 * Math.ceil(umfang.stellen_teile / 2)
  const nachrundeMax = 2 * (umfang.querschnitt + umfang.stellen_teile)
  const erwartet = 2 * leser + 1 + nachrunde
  const agenten = 2 * leser + 1 + 12 + nachrundeMax
  return {
    agenten,
    tokens: agenten * tokensJeAgent,
    erwartet_agenten: erwartet,
    erwartet_tokens: erwartet * tokensJeAgent,
  }
}

/**
 * @param {string} name
 * @returns {string}
 */
function kebab(name) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'x'
  )
}

/**
 * Ordnet die Dateien Gruppen zu: zuerst die Gruppen der Projektschicht, dann je oberstes Verzeichnis.
 * @param {Datei[]} dateien
 * @param {Projekt} projekt
 * @returns {{name: string, doku: string, dateien: Datei[], eigen: boolean}[]}
 */
function gruppiere(dateien, projekt) {
  const eigene = projekt.gruppen.map((g) => ({
    name: g.name,
    doku: g.doku,
    pfade: g.pfade,
    dateien: /** @type {Datei[]} */ ([]),
  }))
  /** @type {Map<string, Datei[]>} */
  const oben = new Map()
  for (const d of dateien) {
    const g = eigene.find((e) =>
      e.pfade.some((p) => d.pfad === p || d.pfad.startsWith(p.replace(/\/$/, '') + '/')),
    )
    if (g) {
      g.dateien.push(d)
      continue
    }
    const name = d.pfad.includes('/') ? (d.pfad.split('/')[0] ?? 'wurzel') : 'wurzel'
    oben.set(name, [...(oben.get(name) ?? []), d])
  }
  const namen = [...oben.keys()].filter((n) => n !== 'wurzel').sort()
  if (oben.has('wurzel')) namen.push('wurzel')
  return [
    ...eigene
      .filter((e) => e.dateien.length)
      .map((e) => ({ name: e.name, doku: e.doku, dateien: e.dateien, eigen: true })),
    ...namen.map((n) => ({ name: n, doku: '', dateien: oben.get(n) ?? [], eigen: false })),
  ]
}

/**
 * Schneidet jede Gruppe und fasst kleine Gruppen bis zur Grenze zusammen.
 * Eine Gruppe mit «fest» bleibt eine eigene Einheit.
 * Eine zusammengelegte Einheit trägt die Namen und die Doku aller Gruppen.
 * @param {{name: string, doku: string, dateien: Datei[], fest: boolean}[]} gruppen
 * @param {number} grenze
 * @returns {{namen: string[], doku: string, dateien: Datei[], teil: string}[]}
 */
export function teileEin(gruppen, grenze) {
  /** @type {{namen: string[], doku: string[], dateien: Datei[], teil: string, offen: boolean}[]} */
  const aus = []
  for (const g of gruppen) {
    const teile = schneide(g.dateien, grenze)
    const summe = g.dateien.reduce((s, d) => s + d.zeilen, 0)
    const letzter = aus[aus.length - 1]
    if (
      !g.fest &&
      teile.length === 1 &&
      letzter?.offen &&
      letzter.dateien.reduce((s, d) => s + d.zeilen, 0) + summe <= grenze
    ) {
      letzter.namen.push(g.name)
      if (g.doku && !letzter.doku.includes(g.doku)) letzter.doku.push(g.doku)
      letzter.dateien.push(...g.dateien)
      continue
    }
    teile.forEach((t, i) => {
      aus.push({
        namen: [g.name],
        doku: g.doku ? [g.doku] : [],
        dateien: [...t],
        teil: teile.length > 1 ? `-${i + 1}` : '',
        offen: !g.fest && teile.length === 1,
      })
    })
  }
  return aus.map(({ namen, doku, dateien, teil }) => ({
    namen,
    doku: doku.join(', '),
    dateien,
    teil,
  }))
}

/**
 * @param {Buffer} roh
 * @returns {string[]}
 */
function nulListe(roh) {
  return roh.toString('utf8').split('\0').filter(Boolean)
}

/**
 * Liest das Delta: Status je Pfad und geänderte Zeilen.
 * @param {string} root
 * @param {string} basis
 * @param {string} kopf
 * @returns {{dateien: {pfad: string, status: Status, aenderung: number}[], geloescht: string[]}}
 */
function leseDelta(root, basis, kopf) {
  const status = nulListe(git(root, ['diff', '--name-status', '-z', '-M', basis, kopf]))
  /** @type {Map<string, number>} */
  const aenderung = new Map()
  const num = git(root, ['diff', '--numstat', '-z', '-M', basis, kopf]).toString('utf8').split('\0')
  for (let i = 0; i < num.length; i++) {
    const eintrag = num[i] ?? ''
    if (!eintrag) continue
    const [plus = '0', minus = '0', pfad = ''] = eintrag.split('\t')
    const n = (Number(plus) || 0) + (Number(minus) || 0)
    if (pfad) aenderung.set(pfad, n)
    else {
      aenderung.set(num[i + 2] ?? '', n)
      i += 2
    }
  }
  const dateien = []
  const geloescht = []
  for (let i = 0; i < status.length; i++) {
    const s = (status[i] ?? '')[0]
    if (s === 'R' || s === 'C') {
      const neu = status[i + 2] ?? ''
      dateien.push({
        pfad: neu,
        status: /** @type {Status} */ ('R'),
        aenderung: aenderung.get(neu) ?? 0,
      })
      i += 2
    } else {
      const pfad = status[i + 1] ?? ''
      i += 1
      if (s === 'D') geloescht.push(pfad)
      else if (s === 'A')
        dateien.push({
          pfad,
          status: /** @type {Status} */ ('A'),
          aenderung: aenderung.get(pfad) ?? 0,
        })
      else
        dateien.push({
          pfad,
          status: /** @type {Status} */ ('M'),
          aenderung: aenderung.get(pfad) ?? 0,
        })
    }
  }
  return { dateien, geloescht }
}

/**
 * @param {string} root
 * @returns {string}
 */
function projektName(root) {
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    .toString('utf8')
    .trim()
  return path.basename(path.dirname(common))
}

/**
 * Sucht die Treffer eines Stellen-Musters im Stand kopf.
 * @param {string} root
 * @param {string} kopf
 * @param {string} muster
 * @param {string[]} pfade
 * @returns {Treffer[]}
 */
function suche(root, kopf, muster, pfade) {
  const r = spawnSync('git', ['grep', '-n', '-I', '-z', '-E', muster, kopf, '--', ...pfade], {
    cwd: root,
    maxBuffer: 1 << 30,
  })
  if (r.status === 1) return []
  if (r.status !== 0) throw new Error(`git grep ${muster} scheiterte: ${String(r.stderr).trim()}`)
  /** @type {Treffer[]} */
  const aus = []
  for (const zeile of r.stdout.toString('utf8').split('\n')) {
    if (!zeile) continue
    const [ort = '', nr = '0', ...text] = zeile.split('\0')
    aus.push({ pfad: ort.slice(kopf.length + 1), zeile: Number(nr), text: text.join('\0').trim() })
  }
  return aus
}

/**
 * Bereitet den Audit vor und schreibt alle Listen nach aus.
 * @param {{repo: string, aus: string, projekt: Projekt, delta?: string | undefined, kopf?: string | undefined}} o
 * @returns {Plan}
 */
export function bereite(o) {
  const root = o.repo
  const kopf = git(root, ['rev-parse', o.kopf ?? 'HEAD'])
    .toString('utf8')
    .trim()
  const basis = o.delta ? git(root, ['rev-parse', o.delta]).toString('utf8').trim() : null
  const modus = basis ? 'delta' : 'voll'

  /** @type {{pfad: string, status: Status, aenderung: number}[]} */
  let kandidaten
  /** @type {string[]} */
  let geloescht = []
  if (basis) {
    const d = leseDelta(root, basis, kopf)
    kandidaten = d.dateien
    geloescht = d.geloescht
  } else {
    kandidaten = nulListe(git(root, ['ls-tree', '-r', '-z', '--name-only', kopf])).map((pfad) => ({
      pfad,
      status: /** @type {Status} */ ('V'),
      aenderung: 0,
    }))
  }

  const blobs = inhalte(
    root,
    kopf,
    kandidaten.map((k) => k.pfad),
  )
  /** @type {Datei[]} */
  const lesen = []
  /** @type {{pfad: string, grund: string}[]} */
  const ausgelassen = []
  // Im Delta liest eine eigene Einheit die geänderten Tests: Sonst prüft niemand,
  // ob die neuen Tests das neue Verhalten wirklich festhalten.
  /** @type {Datei[]} */
  const tests = []
  for (const k of kandidaten) {
    const inhalt = blobs.get(k.pfad)
    const grund = grundFuerAuslassen(k.pfad, inhalt, o.projekt)
    if (basis && grund === 'Test' && inhalt !== undefined) {
      const voll = zaehleZeilen(inhalt)
      tests.push({
        pfad: k.pfad,
        zeilen: k.status === 'A' ? voll : Math.min(voll, 3 * k.aenderung + 40),
        status: k.status,
      })
      continue
    }
    if (grund !== null || inhalt === undefined) {
      ausgelassen.push({ pfad: k.pfad, grund: grund ?? 'kein Blob' })
      continue
    }
    const voll = zaehleZeilen(inhalt)
    const zeilen =
      k.status === 'M' || k.status === 'R' ? Math.min(voll, 3 * k.aenderung + 40) : voll
    lesen.push({ pfad: k.pfad, zeilen, status: k.status })
  }
  const zugeordnet = new Set(
    [...lesen, ...tests].map((d) => d.pfad).concat(ausgelassen.map((a) => a.pfad)),
  )
  const fehlt = kandidaten.filter((k) => !zugeordnet.has(k.pfad))
  if (fehlt.length)
    throw new Error(`Abdeckung unvollständig: ${fehlt.map((k) => k.pfad).join(', ')}`)

  mkdirSync(path.join(o.aus, 'units'), { recursive: true })
  mkdirSync(path.join(o.aus, 'stellen'), { recursive: true })
  mkdirSync(path.join(o.aus, 'einheiten'), { recursive: true })

  /** @type {Einheit[]} */
  const einheiten = []
  // Im vollen Audit bleibt jede Gruppe der Projektschicht eine fachliche Einheit.
  // Im Delta legt das Skript kleine Gruppen zusammen: Jede Einheit kostet Leser und Skeptiker.
  const gruppen = gruppiere(lesen, o.projekt).map(({ eigen, ...g }) => ({
    ...g,
    fest: !basis && eigen,
  }))
  if (tests.length) gruppen.push({ name: 'tests', doku: '', dateien: tests, fest: true })
  for (const t of teileEin(gruppen, o.projekt.grenze_zeilen)) {
    const nr = String(einheiten.length + 1).padStart(2, '0')
    const name = t.namen.length > 4 ? [...t.namen.slice(0, 3), 'weitere'] : t.namen
    const key = `${nr}-${name.map(kebab).join('-')}${t.teil}`
    const liste = path.join(o.aus, 'units', `${key}.txt`)
    writeFileSync(
      liste,
      t.dateien.map((d) => `${d.zeilen}\t${d.status}\t${d.pfad}`).join('\n') + '\n',
    )
    einheiten.push({
      key,
      liste,
      dateien: t.dateien.length,
      zeilen: t.dateien.reduce((s, d) => s + d.zeilen, 0),
      doku: t.doku,
      gruppe: t.namen.join(', '),
    })
  }
  writeFileSync(path.join(o.aus, 'units.json'), JSON.stringify(einheiten, null, 1) + '\n')
  writeFileSync(
    path.join(o.aus, 'ausgelassen.txt'),
    ausgelassen.map((a) => `${a.pfad}\t${a.grund}`).join('\n') + (ausgelassen.length ? '\n' : ''),
  )
  if (basis)
    writeFileSync(path.join(o.aus, 'geloescht.txt'), geloescht.map((g) => `${g}\n`).join(''))

  const gelesen = new Set(lesen.map((d) => d.pfad))
  /** @type {StellenTeil[]} */
  const stellen = []
  for (const s of o.projekt.stellen) {
    const treffer = suche(root, kopf, s.muster, s.pfade).filter((t) => gelesen.has(t.pfad))
    const teile = teileStellen(treffer, s.je_leser)
    teile.forEach((t, i) => {
      const key = `s-${kebab(s.key)}-${i + 1}`
      const liste = path.join(o.aus, 'stellen', `${key}.txt`)
      writeFileSync(liste, t.map((x) => `${x.pfad}:${x.zeile}: ${x.text}`).join('\n') + '\n')
      stellen.push({
        key,
        titel: `${s.titel} (Teil ${i + 1} von ${teile.length})`,
        auftrag: s.auftrag,
        liste,
        anzahl: t.length,
      })
    })
  }

  const { querschnitt, checkliste } = waehle(o.projekt, modus, einheiten.length)
  const schaetzung = schaetze(
    { einheiten: einheiten.length, querschnitt: querschnitt.length, stellen_teile: stellen.length },
    o.projekt.tokens_je_agent,
  )
  /** @type {Plan} */
  const plan = {
    modus,
    repo: root,
    projekt_name: projektName(root),
    basis,
    kopf,
    dateien: lesen.length + tests.length,
    zeilen: [...lesen, ...tests].reduce((s, d) => s + d.zeilen, 0),
    einheiten,
    querschnitt,
    checkliste,
    stellen,
    ausgelassen: ausgelassen.length,
    ...schaetzung,
  }
  writeFileSync(path.join(o.aus, 'plan.json'), JSON.stringify(plan, null, 1) + '\n')

  const args = {
    projekt_name: plan.projekt_name,
    modus,
    repo: root,
    scratch: o.aus,
    basis,
    kopf,
    regeln: o.projekt.regeln,
    doku: o.projekt.doku,
    suchraum: o.projekt.toter_code_suchraum,
    einheiten: einheiten.map((e) => ({ key: e.key, liste: e.liste, doku: e.doku })),
    querschnitt,
    checkliste,
    stellen,
    bekannte_befunde: o.projekt.bekannte_befunde,
    maschinell: path.join(o.aus, 'm', 'index.json'),
    ausgelassen: path.join(o.aus, 'ausgelassen.txt'),
    geloescht: basis ? path.join(o.aus, 'geloescht.txt') : null,
  }
  writeFileSync(path.join(o.aus, 'args.json'), JSON.stringify(args, null, 1) + '\n')
  return plan
}

/**
 * @param {string[]} argv
 * @returns {Record<string, string>}
 */
function leseArgumente(argv) {
  /** @type {Record<string, string>} */
  const a = {}
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i] ?? ''
    if (!k.startsWith('--')) throw new Error(`Unerwartetes Argument: ${k}`)
    a[k.slice(2)] = argv[i + 1] ?? ''
  }
  return a
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = leseArgumente(process.argv.slice(2))
  if (!a.repo || !a.aus) {
    process.stderr.write(
      'Aufruf: einheiten.mjs --repo <pfad> --aus <ordner> [--delta <ref>] [--kopf <ref>]\n',
    )
    process.exit(2)
  }
  const repo = path.resolve(a.repo)
  const plan = bereite({
    repo,
    aus: path.resolve(a.aus),
    projekt: ladeProjekt(repo),
    delta: a.delta,
    kopf: a.kopf,
  })
  const z = (/** @type {number} */ n) => n.toLocaleString('de-CH')
  process.stdout.write(
    [
      `Modus: ${plan.modus}${plan.basis ? ` (${plan.basis.slice(0, 9)}..${plan.kopf.slice(0, 9)})` : ''}`,
      `Einheiten: ${plan.einheiten.length} mit ${z(plan.dateien)} Dateien und ${z(plan.zeilen)} Zeilen`,
      `Ausgelassen: ${plan.ausgelassen} Dateien (ausgelassen.txt)`,
      `Querschnitt-Leser: ${plan.querschnitt.length}, Stellen-Teile: ${plan.stellen.length}`,
      `Schätzung ohne Lücken-Runde: ${plan.erwartet_agenten} Agenten, ${z(plan.erwartet_tokens)} Tokens`,
      `Obergrenze mit sechs Lücken und jeder Nachrunde: ${plan.agenten} Agenten, ${z(plan.tokens)} Tokens`,
      '',
    ].join('\n'),
  )
}
