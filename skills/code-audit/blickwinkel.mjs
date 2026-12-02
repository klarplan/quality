// Standard-Blickwinkel der Querschnitt-Leser im Code-Audit.
// Ein Projekt schaltet einzelne mit blickwinkel.aus ab und ergänzt eigene mit blickwinkel.zusatz.

/** @typedef {import('./projekt.mjs').Blickwinkel} Blickwinkel */
/** @typedef {import('./projekt.mjs').Projekt} Projekt */

/** @type {Blickwinkel[]} */
export const STANDARD = [
  {
    key: 'zugriff-autorisierung',
    titel: 'Zugriff, Autorisierung und Mandantentrennung',
    auftrag:
      'Prüfe jede Route, jeden Controller, jeden API- oder Tool-Endpunkt und jeden Hintergrund-Einstieg: Wer darf ihn aufrufen, und wo steht die Prüfung? Prüfe Policies, Gates und Middleware auf Lücken. Prüfe IDs aus Requests gegen das Konto des Aufrufers (IDOR). Kennt das Projekt Mandanten, prüfe jede Abfrage, die den Mandanten-Filter umgeht (Rohabfragen, abgeschaltete Scopes), und jeden Job auf den richtigen Mandantenkontext. Prüfe geteilte Links und Tokens: Sie geben nur frei, was sie nennen.',
  },
  {
    key: 'nebenlaeufigkeit-jobs',
    titel: 'Nebenläufigkeit, Jobs und Scheduler',
    auftrag:
      'Prüfe alle Hintergrund-Jobs, Queues, Cronjobs und Scheduler-Einträge: Idempotenz bei Wiederholung (doppelte Mails, doppelte Kosten, doppelte Zeilen), Schutz gegen parallele Läufe, Timeouts gegen die Queue-Konfiguration, Fehlerpfade von Batches und Ketten, hängende Läufe und ihre Aufräumer, Sperren und ihre Reihenfolge (Verklemmung), Race Conditions bei Lesen-dann-Schreiben.',
  },
  {
    key: 'abfragen-performance',
    titel: 'Abfragen, Indizes und Performance',
    auftrag:
      'Prüfe die heissen Pfade (Requests jeder Seite, Listen, Polls, Berichte, Massenläufe): Abfragen in Schleifen, fehlendes Eager Loading, wiederholte gleiche Abfragen je Request, unbegrenzte Abfragen auf grossen Tabellen, WHERE und ORDER BY ohne passenden Index, grosse Payloads an das Frontend, Cache ohne Invalidierung oder mit Schlüssel ohne Mandant. Gleiche WHERE-Spalten mit Schema und Migrationen ab.',
  },
  {
    key: 'kosten-kontingente',
    titel: 'Kosten, Tarife und Kontingente',
    auftrag:
      'Prüfe jeden Pfad, der Geld kostet (bezahlte APIs, LLM-Aufrufe, Versand, Rechenzeit): Steht vor dem Aufruf die Prüfung von Tarif und Kontingent, an der Dispatch- und an der Schreibgrenze? Zählt das Kontingent race-sicher? Geht ein bezahltes Ergebnis bei einem späteren Fehler verloren, sodass der nächste Lauf neu kauft? Prüfe Zahlungs-Webhooks auf Signatur, Idempotenz und Statuswechsel.',
  },
  {
    key: 'eingaben-ausgaben',
    titel: 'Eingaben, Ausgaben und externe Aufrufe',
    auftrag:
      'Prüfe jeden ausgehenden HTTP-Aufruf auf SSRF-Schutz bei nutzergelieferten URLs, Timeouts und Fehlerbehandlung. Prüfe jede Eingabe auf Validierung, Mass Assignment und rohe SQL-Teile mit Nutzerdaten; Sortier- und Filterparameter gegen eine Whitelist. Prüfe jede Ausgabe auf XSS (rohes HTML, Markdown aus Nutzer- oder LLM-Text), Links in Mails, CSV-Injection und offene Redirects. Prüfe Secrets in Logs, Exceptions und Frontend-Daten, Hashing von Tokens, CSRF-Ausnahmen und Rate-Limits an Login und öffentlichen Endpunkten.',
  },
  {
    key: 'zeitzonen-datumsgrenzen',
    titel: 'Zeitzonen und Datumsgrenzen',
    auftrag:
      'Liste alle Stellen mit Datum und Zeit (now, today, Datumsvergleiche, Zeitstempel-Spalten, Monats- und Tagesgrenzen, Cron-Zeiten). Prüfe je Stelle: In welcher Zone rechnet sie? Speichert die Spalte die Zone mit? Rechnen Web-Request und Job in derselben Zone? Stimmen Grenzen bei Monatsende, Jahreswechsel und Zeitumstellung? Gilt «heute» für den Nutzer oder für den Server?',
  },
  {
    key: 'fehlerbehandlung-logging',
    titel: 'Fehlerbehandlung und Logging',
    auftrag:
      'Liste alle catch-Blöcke und Fehler-Callbacks. Prüfe je Stelle: Wirft sie weiter, loggt sie mit Kontext, oder schluckt sie still? Bleibt nach einem Fehler ein halber Zustand (Teil-Schreibvorgang ohne Transaktion, Status nie gesetzt)? Erreicht ein Fehler einen Alarm? Landen Personendaten, Tokens oder Kundeninhalte im Log?',
  },
  {
    key: 'datenschutz-loeschung',
    titel: 'Datenschutz, Löschung und Aufbewahrung',
    auftrag:
      'Gleiche alle Tabellen und Speicherorte mit Personen- oder Kundenbezug gegen Export, Konto-Löschung, Lösch- und Prune-Jobs und Anonymisierung ab. Nenne jede Tabelle, die ein Löschweg auslässt. Prüfe Aufbewahrungsfristen und ihre Standardwerte, Kopien bei Drittanbietern (Mail, CRM, Analytics) und ob eine Löschung dort ankommt.',
  },
  {
    key: 'testqualitaet',
    titel: 'Testqualität (Muster, nicht jede Datei)',
    auftrag:
      'Prüfe die Tests über Muster und Stichproben: Tests ohne Assertion, Tests, die den Gegenstand wegmocken oder wegfaken, übersprungene Tests, Tests mit echter Zeit oder echtem Netz, Tests mit Kundennamen oder echten Domains. Suche Lücken: Welche Jobs, Controller, Endpunkte und Commands haben keinen Test, der sie beim Namen nennt? Welche kritische Regel (Zugriff, Kosten, Idempotenz) hat keinen Wächter-Test?',
  },
]

/**
 * Wählt die Querschnitt-Leser. Im kleinen Delta laufen keine eigenen Leser;
 * dann stehen die Blickwinkel als Pflicht-Checkliste im Prompt jedes Lesers.
 * Ein Standard-Blickwinkel steht dort nur mit Titel. Ein Zusatz-Blickwinkel
 * des Projekts steht mit Titel und Auftrag, weil der Leser ihn sonst nicht kennt.
 * @param {Projekt} projekt
 * @param {'voll' | 'delta'} modus
 * @param {number} anzahlEinheiten
 * @returns {{querschnitt: Blickwinkel[], checkliste: string[]}}
 */
export function waehle(projekt, modus, anzahlEinheiten) {
  const standard = STANDARD.filter((b) => !projekt.blickwinkel.aus.includes(b.key))
  const zusatz = projekt.blickwinkel.zusatz
  if (modus === 'delta' && anzahlEinheiten < projekt.delta_querschnitt_ab) {
    return {
      querschnitt: [],
      checkliste: [
        ...standard.map((b) => b.titel),
        ...zusatz.map((b) => `${b.titel}: ${b.auftrag}`),
      ],
    }
  }
  const liste = [...standard, ...zusatz]
  return { querschnitt: liste, checkliste: [] }
}
