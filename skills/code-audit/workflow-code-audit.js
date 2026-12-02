export const meta = {
  name: 'code-audit',
  description:
    'Code-Audit: Einheiten und Blickwinkel lesen, Befunde gegenprüfen, offene Stellen nachlesen, Lücken schliessen',
  whenToUse:
    'Nur über den Skill code-audit und nur, wenn der User den Audit verlangt hat. Die args erzeugt einheiten.mjs (args.json).',
  phases: [
    { title: 'Lesen', detail: 'ein Leser je Einheit, je Blickwinkel und je Stellen-Teil' },
    { title: 'Gegenprüfen', detail: 'ein Skeptiker je Leser, schreibt den Einzelbericht' },
    {
      title: 'Nachrunde',
      detail: 'liest die Stellen, die ein Leser nicht an der Quelle gelesen hat',
    },
    { title: 'Lücken', detail: 'Kritiker nennt Lücken, höchstens sechs Leser schliessen sie' },
  ],
}

// Das Skript hat keinen Dateizugriff. Alles Projektabhängige kommt über args.
const A = args
const kurz = (ref) => (ref ? String(ref).slice(0, 9) : '')
const stand =
  A.modus === 'delta' ? `Delta ${kurz(A.basis)}..${kurz(A.kopf)}` : `voller Stand ${kurz(A.kopf)}`
const NAME = A.projekt_name

const FINDINGS = {
  type: 'object',
  properties: {
    abdeckung: {
      type: 'object',
      properties: {
        ganz_gelesen: { type: 'integer' },
        nur_suchmuster: { type: 'integer' },
        stellen_gesamt: {
          type: 'integer',
          description:
            'Zahl der Stellen deines Auftrags (grep oder Liste), 0 wenn nicht zutreffend',
        },
        stellen_an_quelle_geprueft: {
          type: 'integer',
          description: 'Zahl der Stellen, die du an der Quelle gelesen hast',
        },
        nicht_geprueft: {
          type: 'string',
          description: 'was du nicht gelesen hast, mit Datei:Zeile',
        },
      },
      required: [
        'ganz_gelesen',
        'nur_suchmuster',
        'stellen_gesamt',
        'stellen_an_quelle_geprueft',
        'nicht_geprueft',
      ],
    },
    befunde: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Kennbuchstabe + Nummer, z. B. F1, S2, P3' },
          kategorie: { type: 'string', enum: ['T', 'D', 'W', 'B', 'F', 'P', 'S'] },
          schwere: { type: 'string', enum: ['hoch', 'mittel', 'tief'] },
          ort: { type: 'string', description: 'Datei:Zeile, relativ zum Repo' },
          befund: { type: 'string' },
          beleg: { type: 'string' },
          stand: { type: 'string', enum: ['belegt', 'vermutet'] },
          vorschlag: { type: 'string' },
          kleiner_fix: {
            type: 'boolean',
            description:
              'true, wenn der Fix unter rund 30 Zeilen bleibt und kein Verhalten ausserhalb der Stelle ändert',
          },
        },
        required: [
          'id',
          'kategorie',
          'schwere',
          'ort',
          'befund',
          'beleg',
          'stand',
          'vorschlag',
          'kleiner_fix',
        ],
      },
    },
    verworfen: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ort: { type: 'string' },
          kandidat: { type: 'string' },
          grund: { type: 'string' },
        },
        required: ['ort', 'kandidat', 'grund'],
      },
    },
  },
  required: ['abdeckung', 'befunde', 'verworfen'],
}

const VERDICTS = {
  type: 'object',
  properties: {
    bericht_datei: { type: 'string' },
    urteile: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          urteil: { type: 'string', enum: ['bestaetigt', 'abgeschwaecht', 'widerlegt'] },
          schwere_neu: { type: 'string', enum: ['hoch', 'mittel', 'tief'] },
          begruendung: { type: 'string' },
        },
        required: ['id', 'urteil', 'schwere_neu', 'begruendung'],
      },
    },
  },
  required: ['bericht_datei', 'urteile'],
}

const GAPS = {
  type: 'object',
  properties: {
    luecken: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'kurzer Name in kebab-case' },
          auftrag: {
            type: 'string',
            description: 'was genau zu lesen und zu prüfen ist, mit Pfaden',
          },
          grund: { type: 'string' },
        },
        required: ['key', 'auftrag', 'grund'],
      },
    },
  },
  required: ['luecken'],
}

const regelnText =
  A.regeln && A.regeln.length
    ? A.regeln.join(', ')
    : 'die Regeln des Projekts, soweit es welche dokumentiert'
const suchraumText =
  A.suchraum && A.suchraum.length ? A.suchraum.join(' ') : 'das ganze Repo (git ls-files)'
const dokuText = A.doku ? ` und die Doku in ${A.doku}` : ''

const REGELN = `Regeln für diesen Audit:
- Du liest nur. Ändere keine Datei im Repo. Starte keinen Dienst, keine Tests, keinen Build. git nur lesend (log, show, diff, blame, grep).
- Arbeitsverzeichnis: ${A.repo}. Stand: ${stand}.
- Kategorien: T toter Code, D Duplikat oder doppelte Fachregel, W Wartbarkeit, B Verstoss gegen ${regelnText}, F Fehler (Verhalten weicht von Doku, Test oder Absicht ab; Race, falsche Grenze, verschluckte Ausnahme), P Performance (Abfragen in Schleifen, fehlender Index, heisser Pfad), S Sicherheit (Zugriff, Mandantentrennung, Injection, SSRF, XSS, Secrets, offene Routen).
- Schwere: hoch = Datenverlust, falsche Kundendaten, Sicherheitslücke, Kosten ohne Tarif, Ausfall. mittel = echter Fehler oder Regelverstoss mit begrenzter Wirkung, messbare Last. tief = Aufräumen, Stil, kleine Duplikate.
- Kein Befund ohne Datei:Zeile. Kein Befund ohne Beleg aus dem Code. «belegt» heisst: Stelle gelesen und Aufrufer oder Gegenstelle gesucht. Sonst «vermutet».
- Suchraum für «toter Code»: ${suchraumText}. Nur von Tests gehalten zählt als tot, nenne das im Beleg.
- Melde keine Stilfragen, die Formatter, Linter oder Typprüfung des Projekts schon abdecken. Melde keine Stelle, die ein Kommentar oder die Doku als bewussten Entscheid ausweist.
- Qualität vor Menge: Lieber 10 belegte Befunde als 40 vermutete. Gleichartige Stellen fasst du in einem Befund zusammen und nennst die weiteren Orte im Beleg.
- Schreib Befund, Beleg und Vorschlag deutsch, kurze Sätze, aktiv, echte Umlaute.
- Maschinelle Kandidaten (Hinweise, keine Urteile): Der Index ${A.maschinell} nennt je Prüfung eine Datei. Fehlt der Index, gibt es keine. Prüfe die Kandidaten, die deine Dateien betreffen.${
  A.bekannte_befunde && A.bekannte_befunde.length
    ? `\n- Bekannte Befunde stehen in: ${A.bekannte_befunde.join(', ')}. Melde dort Genanntes nicht neu. Hast du dazu Neues, nenne die bekannte Nummer im Beleg.`
    : ''
}
- Was du geprüft und verworfen hast, gehört in «verworfen», mit Grund. Viele gleichartige unbedenkliche Stellen fasst du in einer Zeile mit Zahl und Grund zusammen.`

const ZAEHLEN =
  'Arbeite systematisch: Liste zuerst alle Stellen deines Auftrags auf (grep, glob oder die Liste) und zähle sie in stellen_gesamt. Prüfe dann jede an der Quelle und zähle sie in stellen_an_quelle_geprueft. Ein Treffer im Suchmuster zählt nicht als geprüft. Nenne in nicht_geprueft jede Stelle, die du nicht gelesen hast, mit Datei:Zeile.'

function leseregel() {
  if (A.modus !== 'delta') {
    return 'Lies JEDE Datei der Liste ganz. Lies grosse Dateien in Teilen, aber vollständig. Überspringe keine Datei, weil sie harmlos aussieht. Kannst du eine Datei nur über Suchmuster prüfen, zähle sie unter nur_suchmuster und nenne sie in nicht_geprueft.'
  }
  return `Du prüfst ein Delta (${kurz(A.basis)}..${kurz(A.kopf)}). Status A (neu): lies die Datei ganz. Status M oder R (geändert oder umbenannt): lies den Diff (git diff ${A.basis} ${A.kopf} -- <pfad>), dazu jede geänderte Funktion ganz und ihre Aufrufer. Melde nur, was das Delta einführt oder berührt.${
    A.geloescht
      ? ` Gelöschte Dateien stehen in ${A.geloescht}: Prüfe, ob in deinen Dateien noch Verweise darauf zeigen.`
      : ''
  }`
}

function checklistenText() {
  if (!A.checkliste || !A.checkliste.length) return ''
  return `\n\nPrüfe deine Dateien zusätzlich unter jedem dieser Blickwinkel. Nenne in nicht_geprueft jeden Blickwinkel, den du nicht prüfen konntest:\n${A.checkliste.map((t) => `- ${t}`).join('\n')}`
}

function unitPrompt(u) {
  const doku = u.doku
    ? `Lies zuerst die Doku zu: ${u.doku}${A.doku ? ` (in ${A.doku})` : ''}.`
    : A.doku
      ? `Lies zuerst in ${A.doku}, was deine Einheit betrifft.`
      : ''
  return `Du bist Leser im Code-Audit von ${NAME}. Deine Einheit: «${u.key}».

Die Dateiliste steht in ${u.liste} (je Zeile: Zeilenzahl, Tab, Status, Tab, Pfad). ${leseregel()}
${doku}
Für Aufrufer und Gegenstellen darfst du ausserhalb der Liste suchen und lesen. Befunde meldest du nur für Dateien deiner Liste.

Prüfe alle sieben Kategorien. Achte besonders auf: Kontext in Hintergrund-Jobs, Idempotenz bei Wiederholung, Abfragen in Schleifen, Grenzfälle (null, leer, 0, Zeitzonen), verschluckte Ausnahmen, Sperrfolgen, Prüfung vor Kosten, Autorisierung an jedem Einstieg.${checklistenText()}

${REGELN}`
}

function lensPrompt(l) {
  const umfang =
    A.modus === 'delta'
      ? `Beschränke dich auf die Dateien des Deltas (Listen in ${A.scratch}/units/) und ihre direkten Aufrufer.`
      : 'Du gehst über das ganze Repo.'
  return `Du bist Querschnitt-Leser im Code-Audit von ${NAME}. Dein Blickwinkel: «${l.titel}».

${l.auftrag}

${umfang} ${ZAEHLEN} ganz_gelesen zählt die ganz gelesenen Dateien, nur_suchmuster die nur über Treffer geprüften.

${REGELN}`
}

function stellenPrompt(s) {
  return `Du bist Stellen-Leser im Code-Audit von ${NAME}. Dein Auftrag: «${s.titel}».

Deine Stellen stehen in ${s.liste} (${s.anzahl} Zeilen, je Zeile: Pfad:Zeile: Text). Lies JEDE Stelle an der Quelle mit ihrem Umfeld. Verfolge Ids und Eingaben bis zu ihrer Herkunft. Ein Treffer in der Liste zählt nicht als geprüft. stellen_gesamt = ${s.anzahl}.

${s.auftrag}

${ZAEHLEN}

${REGELN}`
}

function gapPrompt(g) {
  return `Du bist Leser im Code-Audit von ${NAME} und schliesst eine Lücke der ersten Runde: «${g.key}».

Auftrag: ${g.auftrag}
Grund der Lücke: ${g.grund}

${ZAEHLEN}

${REGELN}`
}

function nachrundePrompt(key, titel, r) {
  return `Du bist Leser im Code-Audit von ${NAME} in der Nachrunde zu «${titel}». Der Leser der ersten Runde hat ${r.abdeckung.stellen_gesamt - r.abdeckung.stellen_an_quelle_geprueft} von ${r.abdeckung.stellen_gesamt} Stellen nicht an der Quelle gelesen. Seine Angabe dazu:

${r.abdeckung.nicht_geprueft}

Lies jede dieser Stellen an der Quelle. Der Einzelbericht der ersten Runde liegt in ${A.scratch}/einheiten/${key}.md: Melde dort Genanntes nicht neu.

${ZAEHLEN}

${REGELN}`
}

function skepticPrompt(key, titel, r) {
  const pruefen = r.befunde.filter((b) => b.schwere !== 'tief')
  return `Du bist Skeptiker im Code-Audit von ${NAME}. Ein Leser hat «${titel}» geprüft. Deine Aufgabe hat zwei Teile.

Teil 1, widerlegen: Versuche jeden der ${pruefen.length} Befunde der Schwere hoch und mittel an der Quelle zu widerlegen. Lies die genannte Stelle, die Aufrufer, die Tests${dokuText}. Suche den Grund, warum der Befund falsch ist: eine Prüfung weiter oben, ein Scope, eine Middleware, ein Test, der das Verhalten festhält, ein dokumentierter Entscheid. Bei Zugriff und Mandantentrennung: Verfolge die Id bis zu ihrer Quelle. Urteile:
- «widerlegt»: Der Befund stimmt nicht, oder du kannst ihn am Code nicht nachvollziehen. Im Zweifel widerlegt.
- «abgeschwaecht»: Der Kern stimmt, die Schwere oder die Wirkung ist kleiner. Setz schwere_neu.
- «bestaetigt»: Du hast die Stelle gelesen und der Befund hält. schwere_neu = bisherige Schwere, ausser du begründest eine andere.
Gib für jeden dieser Befunde genau ein Urteil mit seiner id zurück. Für Befunde der Schwere tief gibst du kein Urteil.

Teil 2, Einzelbericht schreiben: Schreib die Datei ${A.scratch}/einheiten/${key}.md (nur diese eine Datei, sonst nichts ändern). Aufbau:
# Einzelbericht ${key}
## Abdeckung (Zahlen und «nicht geprüft» des Lesers, auch stellen_gesamt und stellen_an_quelle_geprueft)
## Befunde, je Kategorie eine Tabelle mit den Spalten: # | Schwere | Ort | Befund | Beleg | Stand | Urteil Gegenprüfung | Vorschlag. Leere Kategorien lässt du weg. Widerlegte Befunde stehen nicht hier, sondern in einem eigenen Abschnitt «Widerlegt» mit Begründung. Befunde der Schwere tief tragen im Urteil «nicht gegengeprüft».
## Verworfene Kandidaten (Tabelle Ort | Kandidat | Grund)
Übernimm die Texte des Lesers wörtlich, kürze nichts weg. Deutsch, echte Umlaute.

Regeln: Du liest nur, ausser der einen Berichtsdatei. Starte keinen Dienst, keine Tests. Arbeitsverzeichnis: ${A.repo}.

Ergebnis des Lesers (JSON):
${JSON.stringify(r)}`
}

const summary = []
const befunde = []
const ohneErgebnis = []

function summarize(key, titel, r, v) {
  const urteile = {}
  for (const x of (v && v.urteile) || []) urteile[x.id] = x
  // Der Skeptiker stuft einen Befund hoch oder mittel auf tief ab: er fällt aus
  // befunde, die Kurzfassung zählt ihn aber.
  let abgestuft = 0
  for (const b of r.befunde) {
    if (b.schwere === 'tief') continue
    const u = urteile[b.id]
    if (u && u.urteil === 'widerlegt') continue
    const schwere = u ? u.schwere_neu : b.schwere
    if (schwere === 'tief') {
      abgestuft++
      continue
    }
    befunde.push({
      einheit: key,
      id: b.id,
      kat: b.kategorie,
      schwere,
      ort: b.ort,
      befund: b.befund,
      beleg: b.beleg,
      vorschlag: b.vorschlag,
      kleiner_fix: b.kleiner_fix,
      stand: b.stand,
      urteil: u ? u.urteil : 'ungeprüft',
      gegen: u ? u.begruendung : '',
    })
  }
  summary.push({
    einheit: key,
    titel,
    befunde: r.befunde.length,
    tief: r.befunde.filter((b) => b.schwere === 'tief').length,
    widerlegt: Object.values(urteile).filter((x) => x.urteil === 'widerlegt').length,
    abgestuft,
    abdeckung: r.abdeckung,
    bericht: v ? v.bericht_datei : null,
  })
}

// Ein Leser, danach sein Skeptiker. Bleiben Stellen offen, folgt eine Nachrunde im selben Strang.
async function strang(it, phaseLesen) {
  const r = await agent(it.prompt, {
    label: `lesen:${it.key}`,
    phase: phaseLesen,
    schema: FINDINGS,
  })
  if (!r) {
    ohneErgebnis.push(it.key)
    log(`Leser ${it.key} ohne Ergebnis`)
    return null
  }
  const v = await agent(skepticPrompt(it.key, it.titel, r), {
    label: `pruefen:${it.key}`,
    phase: 'Gegenprüfen',
    schema: VERDICTS,
  })
  if (!v) {
    ohneErgebnis.push(`${it.key} (Skeptiker)`)
    log(`Skeptiker ${it.key} ohne Ergebnis: Befunde bleiben ungeprüft, kein Einzelbericht`)
  }
  summarize(it.key, it.titel, r, v)
  log(
    `${it.key}: ${r.befunde.length} Befunde, ${r.befunde.filter((b) => b.schwere !== 'tief').length} hoch/mittel vor Gegenprüfung`,
  )

  const a = r.abdeckung
  if (it.nachrunde && v && a.stellen_gesamt > a.stellen_an_quelle_geprueft) {
    await strang(
      {
        key: `${it.key}-nachrunde`,
        titel: `Nachrunde ${it.titel}`,
        prompt: nachrundePrompt(it.key, it.titel, r),
        nachrunde: false,
      },
      'Nachrunde',
    )
  }
  return r
}

const items = [
  ...A.einheiten.map((u) => ({
    key: u.key,
    titel: u.key,
    prompt: unitPrompt(u),
    nachrunde: false,
  })),
  ...A.querschnitt.map((l) => ({
    key: `q-${l.key}`,
    titel: l.titel,
    prompt: lensPrompt(l),
    nachrunde: true,
  })),
  ...A.stellen.map((s) => ({
    key: s.key,
    titel: s.titel,
    prompt: stellenPrompt(s),
    nachrunde: true,
  })),
]
log(
  `${items.length} Leser: ${A.einheiten.length} Einheiten, ${A.querschnitt.length} Blickwinkel, ${A.stellen.length} Stellen-Teile (${stand})`,
)

phase('Lesen')
await pipeline(items, (it) => strang(it, 'Lesen'))

// Der Kritiker braucht die Übersicht aller Leser. Darum hier eine Barriere.
phase('Lücken')
const umfang =
  A.modus === 'delta'
    ? `Vergleiche mit dem Delta (git diff --name-status ${A.basis} ${A.kopf}).`
    : 'Vergleiche mit git ls-files.'
const critic = await agent(
  `Du bist Kritiker im Code-Audit von ${NAME} (Arbeitsverzeichnis ${A.repo}, ${stand}). ${items.length} Leser haben geprüft: je einer pro Einheit (Dateilisten in ${A.scratch}/units/), je Blickwinkel und je Stellen-Teil. Die Einzelberichte liegen in ${A.scratch}/einheiten/. Die bewusst ausgelassenen Dateien stehen mit Grund in ${A.ausgelassen}.

Finde, was fehlt. Prüfe: (1) Welche Dateien stehen in keiner Dateiliste und nicht in der Auslass-Liste? ${umfang} (2) Ist ein Grund in der Auslass-Liste falsch, weil die Datei Code oder Konfiguration ist? (3) Welche Leser nennen unter «nicht geprüft» wesentliche Dateien, Stellen oder Blickwinkel? (4) Welcher Blickwinkel fehlt ganz? (5) Welche Einheit hat auffällig wenige Befunde für ihre Grösse?

Nenne höchstens 6 Lücken, die wichtigsten zuerst, je mit einem klaren Leseauftrag samt Pfaden. Nenne keine Lücke, die ein vorhandener Einzelbericht schon deckt. Gibt es keine wesentliche Lücke, gib eine leere Liste zurück. Du liest nur.

Übersicht je Leser (JSON): ${JSON.stringify(summary)}`,
  { label: 'kritiker', phase: 'Lücken', schema: GAPS },
)
if (!critic) {
  ohneErgebnis.push('kritiker')
  log('Kritiker ohne Ergebnis: Lücken-Runde fällt aus')
}

const alleLuecken = (critic && critic.luecken) || []
const luecken = alleLuecken.slice(0, 6)
if (alleLuecken.length > 6) {
  log(
    `Kritiker nannte ${alleLuecken.length} Lücken, 6 laufen, ${alleLuecken.length - 6} nicht: ${alleLuecken
      .slice(6)
      .map((g) => g.key)
      .join(', ')}`,
  )
}
await pipeline(
  luecken.map((g) => ({
    key: `l-${g.key}`,
    titel: `Lücke: ${g.key}`,
    prompt: gapPrompt(g),
    nachrunde: false,
  })),
  (it) => strang(it, 'Lücken'),
)

// Melden zwei Leser dieselbe Stelle mit derselben Kategorie, bleibt ein Befund.
// Sonst zählen Behebungsplan und Quote der Stichprobe ihn doppelt.
const RANG = { hoch: 2, mittel: 1, tief: 0 }
const erster = new Map()
const einzeln = []
for (const b of befunde) {
  const schluessel = `${b.kat}|${String(b.ort).trim()}`
  const da = erster.get(schluessel)
  if (!da) {
    erster.set(schluessel, b)
    einzeln.push(b)
    continue
  }
  if ((RANG[b.schwere] ?? 0) > (RANG[da.schwere] ?? 0)) da.schwere = b.schwere
  da.auch = [...(da.auch || []), `${b.einheit}/${b.id}`]
}
const zusammengelegt = befunde.length - einzeln.length
if (zusammengelegt) log(`${zusammengelegt} doppelt gemeldete Befunde zusammengelegt`)

return {
  summary,
  befunde: einzeln,
  zusammengelegt,
  luecken: alleLuecken,
  ohne_ergebnis: ohneErgebnis,
}
