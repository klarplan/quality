# Skill «code-audit» Implementation Plan

> **Für Worker:** Umsetzung auf dem Weg «Native» mit `superpowers:executing-plans`. Schritte als Checkbox (`- [ ]`).

**Goal:** Skill `code-audit` im quality-Repo mit Skripten, Tests und einem Testlauf als Delta-Audit auf quality.

**Architecture:** Fünf Node-Skripte bereiten vor und werten aus. Ein allgemeines Workflow-Skript liest, prüft gegen und schliesst Lücken. `SKILL.md` führt durch die Schritte.

**Tech Stack:** Node 24, `node:test`, `lib/yaml.mjs`, `git`, Workflow-Tool von Claude Code.

**Spec:** `docs/superpowers/specs/2026-12-02-code-audit-design.md`

## Global Constraints

- Node ab 24, ESM, keine neue Abhängigkeit (Lockfile bleibt unverändert).
- Kommentare und Texte deutsch nach den Schreibregeln in CLAUDE.md; JSDoc-Typen wie in `skills/sichtpruefung/sichtpruefung.mjs`.
- Kein Kunden-, Projekt- oder Hostname in `skills/code-audit/`.
- Tests liegen als `skills/code-audit/*.test.mjs` und laufen über das bestehende `npm test`.
- Git-Aufrufe mit `-z`, wo Pfade zurückkommen.

## Review Focus

1. Pfad mit Leerzeichen oder Umlaut → Datei erscheint unverändert in Einheit oder `ausgelassen.txt` (Test in Task 2).
2. Delta mit umbenannter und gelöschter Datei → Umbenennung zählt unter dem neuen Pfad, Löschung nur in `geloescht.txt` (Test in Task 2).
3. Repo ohne `.claude/code-audit.yml` und ohne `CLAUDE.md` → Standardwerte, `regeln` leer, kein Abbruch (Test in Task 1).
4. Leser oder Skeptiker liefert `null` (Limit) → Ergebnis führt den Key unter `ohne_ergebnis`, Kritiker läuft trotzdem (Test in Task 4).
5. Datei über `grenze_zeilen` → eigene Einheit, nicht geteilt (Test in Task 2).

---

## Task 0: Design und Plan ins Repo

- [ ] Schreibe Teil A nach `docs/superpowers/specs/2026-12-02-code-audit-design.md` und Teil B nach `docs/superpowers/plans/2026-12-02-code-audit.md`.
- [ ] Commit: `docs(code-audit): Design und Plan für den Skill`.

## Task 1: Projektschicht laden

**Files:** Create `skills/code-audit/projekt.mjs`, Test `skills/code-audit/projekt.test.mjs`

**Interfaces:**

- Produces: `ladeProjekt(root: string): Projekt` mit allen Schlüsseln der Tabelle in Teil A, Standardwerte gefüllt, `ablage` als absoluter Pfad, Feld `quelle: 'datei' | 'standard'`. CLI: `node projekt.mjs <repo>` gibt JSON aus.

- [ ] Tests: `ohne Datei gelten Standardwerte` (`grenze_zeilen === 12000`, `ablage` endet auf `docs/audits`, `quelle === 'standard'`, `regeln` leer ohne CLAUDE.md); `CLAUDE.md wird Regel, wenn vorhanden`; `unbekannter Schlüssel bricht ab` (Meldung nennt den Schlüssel); `~ in ablage wird aufgelöst`; `blickwinkel.aus schaltet ab`.
- [ ] Rot laufen lassen: `node --test skills/code-audit/projekt.test.mjs` → FAIL.
- [ ] Umsetzen mit `parseYaml` aus `lib/yaml.mjs`.
- [ ] Grün: derselbe Befehl → PASS. Commit.

## Task 2: Einheiten, Abdeckung, Stellen, Schätzung

**Files:** Create `skills/code-audit/einheiten.mjs`, `skills/code-audit/blickwinkel.mjs`, Test `skills/code-audit/einheiten.test.mjs`

**Interfaces:**

- Consumes: `ladeProjekt`.
- Produces in `blickwinkel.mjs`: `STANDARD: {key, titel, auftrag}[]` (neun Einträge) und `waehle(projekt, modus, anzahlEinheiten): {querschnitt, checkliste}`.
- Produces in `einheiten.mjs`: `ordneZu(dateien, projekt): {gruppen, ausgelassen: {pfad, grund}[]}`, `schneide(dateien: {pfad, zeilen, status}[], grenze): Datei[][]`, `teileStellen(treffer: {pfad, zeile, text}[], jeLeser): Treffer[][]`, `schaetze(plan, projekt): {agenten, tokens}`.
- CLI: `node einheiten.mjs --repo <p> --aus <scratch> [--delta <ref>] [--kopf <ref>]`. Schreibt `units/<key>.txt` (`zeilen\tstatus\tpfad`), `units.json`, `ausgelassen.txt`, `geloescht.txt` (Delta), `stellen/<key>-<n>.txt`, `plan.json` mit `{modus, basis, kopf, einheiten, querschnitt, stellen_teile, checkliste, agenten, tokens}`.
- Schätzung: Leser = Einheiten + Querschnitt + Stellen-Teile; Skeptiker = Leser; Kritiker 1; Lücken bis 12; Nachrunde bis 2 je zwei Stellen-Teile.

- [ ] Tests mit einem Wegwerf-Repo aus `git init` in `os.tmpdir()`: `jede Datei aus git ls-files steht in einer Einheit oder in ausgelassen` ; `Pfad mit Leerzeichen und Umlaut bleibt erhalten`; `Datei über der Grenze bildet eigene Einheit`; `Delta: Umbenennung unter neuem Pfad, Löschung nur in geloescht.txt`; `Delta: geänderte Datei zählt min(Zeilen, 3×Änderung+40)`; `Stellen werden nach Verzeichnis zu höchstens je_leser geteilt`; `kleines Delta: keine Querschnitt-Leser, Checkliste mit neun Titeln`; `Schätzung = Agenten × tokens_je_agent`.
- [ ] Rot, umsetzen, grün. Commit.

## Task 3: Maschinelle Prüfungen

**Files:** Create `skills/code-audit/maschinell.mjs`, Test `skills/code-audit/maschinell.test.mjs`

**Interfaces:**

- Produces: CLI `node maschinell.mjs --repo <p> --aus <scratch> [--bereich <a..b>]`. Führt jeden Befehl aus `projekt.maschinell` im Repo aus, ersetzt `{bereich}` und `{aus}`, schreibt `m/<name>.txt` und `m/index.json` (`{name, befehl, exit, datei, zeilen}[]`). Ein roter Befehl bricht nicht ab. Zeitgrenze 15 Minuten je Befehl.

- [ ] Tests: `Platzhalter werden ersetzt`; `roter Befehl steht mit exit im Index, der nächste läuft`; `ohne Befehle entsteht ein leerer Index`.
- [ ] Rot, umsetzen, grün. Commit.

## Task 4: Workflow-Skript

**Files:** Create `skills/code-audit/workflow-code-audit.js`, Test `skills/code-audit/workflow.test.mjs`

**Interfaces:**

- Consumes `args`: `{projekt_name, modus, repo, scratch, basis, kopf, regeln, doku, suchraum, einheiten, querschnitt, checkliste, stellen, bekannte_befunde, maschinell}`.
- Produces Rückgabe: `{summary, befunde, luecken, ohne_ergebnis: string[]}`. `befunde` = hoch und mittel nach Gegenprüfung, Felder wie `summarize()` in der rankscan-Vorlage. Einzelberichte schreibt der Skeptiker nach `${scratch}/einheiten/${key}.md`.
- Phasen: `Lesen`, `Gegenprüfen`, `Nachrunde`, `Lücken`. Lesen und Gegenprüfen als `pipeline()`. Nachrunde für Stellen-Leser mit `stellen_an_quelle_geprueft < stellen_gesamt`. Kritiker danach als Barriere (er braucht alle Ergebnisse) mit `ausgelassen.txt`. Höchstens sechs Lücken, Rest per `log()`.
- Schemas FINDINGS (mit `stellen_gesamt`, `stellen_an_quelle_geprueft`), VERDICTS, GAPS aus `roh/workflow-luecken.js` übernehmen.

- [ ] Test: Das Skript ohne `export const meta` als `AsyncFunction` mit Stubs für `agent`, `pipeline`, `parallel`, `phase`, `log`, `args` ausführen. Fälle: `widerlegter Befund fehlt in befunde`; `Stellen-Leser mit offenen Stellen löst Nachrunde aus`; `Leser liefert null → Key in ohne_ergebnis, Kritiker läuft`; `Kritiker nennt acht Lücken → sechs laufen, log nennt zwei`; `meta ist ein reines Literal mit den vier Phasen`; `kein Projektname im Skript` (Suche nach `rankscan`, `RankScan`).
- [ ] Rot, umsetzen, grün. Commit.

## Task 5: Bericht und Behebungsplan

**Files:** Create `skills/code-audit/bericht.mjs`, Test `skills/code-audit/bericht.test.mjs`

**Interfaces:**

- Consumes: Workflow-Rückgabe als `ergebnis.json`, `plan.json`, `pakete.json` (`{key, titel, prioritaet, befunde: number[], text, testweg}[]`, schreibt der Worker), `stichprobe.json` (`{index, test, ergebnis: 'haelt' | 'widerlegt'}[]`).
- Produces: CLI `node bericht.mjs --ergebnis … --plan … --pakete … --stichprobe … --aus <ablage> --datum JJJJ-MM-TT`. Schreibt `<datum>-code-audit[-delta].md` (Abschnitte 1 Kurzfassung als Platzhalter, 2 Methodik mit Zahlen, 3 Abdeckung, 4 Befunde je Paket, 5 Stichprobe mit Quote, 6 Nicht geprüft mit Lücken und `ausgelassen`) und `…-behebungsplan.md` in der Form der rankscan-Vorlage.

- [ ] Tests: `Befund in keinem oder zwei Paketen bricht ab`; `Quote: 7 von 8 hält`; `Delta-Bericht trägt Basis und Kopf im Titel`; `ausgelassene Dateien erscheinen mit Grund`.
- [ ] Rot, umsetzen, grün. Commit.

## Task 6: SKILL.md

**Files:** Create `skills/code-audit/SKILL.md`; Modify `README.md` (Abschnitt zu den Skills, um Zeile 780)

- [ ] Lade `superpowers:writing-skills`. Schreibe die Anleitung: Frontmatter mit `name: code-audit` und Trigger («Code-Audit», «Audit seit», «Delta-Audit», «voller Audit»). Abschnitte: Grenzen (Workflow nur auf Auftrag, Leser ändern nichts, kein Prod), Projektschicht, Schritte 1 bis 7 mit den Aufrufen, Kontingent und Wiederanlauf (`runId` in `lauf.json`, `resumeFromRunId`, Rückfall Kopie in den Scratchpad), Stichprobe, Ablage (`einheiten/`, `roh/` mit Skriptkopie und Ergebnis).
- [ ] Prüfe mit `grep -riE "rankscan|standout|klarplan" skills/code-audit` → kein Treffer.
- [ ] Commit.

## Task 7: Testlauf Delta-Audit auf quality

- [ ] Wähle eine Basis mit wenigen Commits (Ziel: unter 1500 geänderte Zeilen, etwa die letzten Runner-Commits vor `292cee2`).
- [ ] Führe die Schritte des Skills aus, ohne Projektdatei (Standardwerte). Erwartung laut Schätzung: 5 bis 10 Agenten, 1 bis 2,5 Mio. Tokens. Liegt die Schätzung über 3 Mio., frage René vor dem Start.
- [ ] Halte Agentenzahl, Tokens, Dauer und `runId` fest. Lege Bericht und Einzelberichte unter `docs/audits/2026-12-02-code-audit-delta*` ab.
- [ ] Behebe Fehler des Skills, die der Lauf zeigt, mit Test. Befunde im quality-Code beheben ist kein Teil des Tasks; sie gehen in die Sammelliste.
- [ ] Commit.

## Task 8: Abschluss

- [ ] `superpowers:verification-before-completion`: `node --test 'skills/code-audit/*.test.mjs'` grün.
- [ ] `cc --abschliessen $CC_TASK_ID` im Hintergrund (Gate).

## Handgriffe von René

1. Nach der Integration: Link für Repos ohne quality-Plugin setzen. Befehl: `! ln -s ~/projects/quality/skills/code-audit ~/.claude/skills/code-audit`.

## Für die Sammelliste (absehbar)

- rankscan: `.claude/code-audit.yml` anlegen (Regeln aus `docs/developer/`, Ablage in `intern`, Suchraum, `php_waisen.py` und `regeln.py` als maschinelle Befehle, Stellen-Muster für Rohabfragen). Grund: Änderung an rankscan ist kein Teil dieses Tasks.
