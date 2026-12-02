# Skill «code-audit»: Design

## Kontext

Am 02.12.2026 liefen in rankscan zwei Audits mit dem Workflow-Tool:

- Erster Lauf (voller Stand): 97 Agenten, 22,6 Mio. Tokens, 569 Befunde. Die Lücken-Runde scheiterte am Limit.
- Lücken-Runde im Folgetask (jetzt integriert, Commit `0e1b6e1` der Ablage): zwei Läufe, 28 Agenten, 5,3 Mio. Tokens (rund 190 000 je Agent).

Beide Skripte entstanden von Hand und tragen rankscan-Wissen im Prompt.
Der Skill macht daraus einen wiederholbaren Ablauf für jedes Repo, voll und als Delta.

Was der zweite Lauf als wiederholbar zeigt (übernommen):

1. `pipeline()` statt Barriere: Der Skeptiker startet, sobald sein Leser fertig ist.
2. Schema-Felder `stellen_gesamt` und `stellen_an_quelle_geprueft`. Ein Treffer im Suchmuster zählt nicht als geprüft.
3. Grosse Querschnitte nach Verzeichnis auf mehrere Leser teilen (rund 200 Trefferzeilen je Leser).
4. Nachrunde über die Stellen, die ein Leser nur per Suchmuster gestreift hat. Im zweiten Lauf war das ein eigener Handlauf; der Skill macht sie zur festen Phase.
5. Die Leser kennen bekannte Befunde (letzter Behebungsplan) und melden sie nicht neu.

## Ziele

- Zwei Modi: Delta seit Commit oder Tag (Standard) und voller Stand.
- Feste Schritte: Projekt laden → maschinell prüfen → Einheiten schneiden → Kontingent nennen → Workflow → Stichprobe → Bericht und Behebungsplan.
- Skripte als Dateien im Skill, mit Pfaden als Argumenten.
- Eine Schicht je Projekt mit Standardwerten für Projekte ohne Angaben.
- Die fünf Mängel des ersten Laufs sind behoben (Tabelle unten).

## Nicht-Ziele

- Kein Umbau der rankscan-Skripte `php_waisen.py` und `regeln.py`. Ein Projekt hängt eigene Prüfskripte über die Projektschicht ein.
- Keine Änderung an rankscan oder an der Ablage rankscan-intern.
- Kein voller Audit eines grossen Repos als Test.

## Anti-Ziele

- Der Skill startet das Workflow-Tool nie ohne ausdrücklichen Audit-Auftrag des Users.
- Kein Kundenname, kein Host, keine rankscan-Begriffe im Skill.
- Keine Datei fällt still aus dem Audit: Jede ausgelassene Datei trägt einen Grund.

## Ort (Schritt 1 des Auftrags geprüft)

Befund bestätigt: `~/.claude/skills/sichtpruefung` zeigt auf `~/projects/quality/skills/sichtpruefung`.
`quality-workflow` liegt nur im Plugin. Das Paket `@standout/quality` liefert `skills/` und `lib/` aus (`package.json`, Feld `files`).

Entscheid: `skills/code-audit/` im quality-Repo, neben `sichtpruefung`.

- Im Plugin erscheint der Skill als `quality:code-audit`.
- Für Repos ohne Plugin setzt René nach der Integration einen Link in `~/.claude/skills` (Handgriff 1), wie bei `sichtpruefung`.
- Die Skripte dürfen `../../lib/yaml.mjs` nutzen. Beide Ordner liegen im Paket.

## Lösungswege

**Workflow-Aufruf**

| Weg                                                                              | Trade-off                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A: Skriptdatei im Skill, Aufruf mit `Workflow({scriptPath, args})`** (gewählt) | Eine Quelle für alle Repos, testbar, Wiederanlauf mit derselben Datei. Unsicher: ob `scriptPath` einen Pfad im Plugin-Cache annimmt. Rückfall: Der Skill kopiert die Datei in den Scratchpad und nutzt immer diese Kopie. |
| B: gespeicherter Workflow in `.claude/workflows/` je Projekt, Aufruf über `name` | Braucht eine Kopie in jedem Repo. Die Kopien laufen auseinander.                                                                                                                                                          |
| C: Skript als Text in der Anleitung, Aufruf mit `script`                         | Verstösst gegen «Skripte als Dateien». Nicht testbar.                                                                                                                                                                     |

Das Workflow-Skript hat keinen Dateizugriff. Darum stehen alle projektabhängigen Texte (Regeln, Blickwinkel, Dateilisten) in `args`. Das Skript bleibt allgemein.

**Projektschicht**

| Weg                                                        | Trade-off                                                                                                               |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **A: Datei `.claude/code-audit.yml` im Projekt** (gewählt) | Liegt beim Code, versioniert, ohne Kundennamen im Skill. Fehlt sie, gelten Standardwerte.                               |
| B: Abschnitt in `quality.yml`                              | Die Datei ist gesperrt (Hook). Jede Änderung braucht einen !-Befehl und einen Umbau des Validators in `lib/config.mjs`. |
| C: Abschnitt je Projekt im Skill                           | Bringt Projekt- und Kundennamen in den Skill. Verstösst gegen die Grenzen.                                              |

**Sprache der Skripte:** Node (ESM, ab Node 24, ohne Abhängigkeit). Grund: Das Gate des Repos prüft `.mjs` mit fmt, lint, types und `node --test 'skills/*/*.test.mjs'`. Die Python-Vorlagen übertrage ich sinngemäss.

## Projektschicht `.claude/code-audit.yml`

Alle Schlüssel sind optional. Ein unbekannter Schlüssel bricht mit Meldung ab.

| Schlüssel              | Bedeutung                                                                                | Standard                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `regeln`               | Dateien mit verbindlichen Regeln                                                         | `CLAUDE.md`, `AGENTS.md`, soweit vorhanden                      |
| `doku`                 | Ordner mit Entwicklerdoku für Leser und Skeptiker                                        | keiner                                                          |
| `ablage`               | Ordner für Berichte; relativ zum Repo, absolut oder mit `~`                              | `docs/audits`                                                   |
| `toter_code_suchraum`  | Pfade, in denen Aufrufer gesucht werden                                                  | ganzes Repo laut `git ls-files`                                 |
| `ausschluss`           | Muster, die nicht in Einheiten kommen (mit Grund)                                        | Tests, Fixtures, Lockfiles, Binärdateien, `*.md`                |
| `einschluss`           | Muster, die trotz Ausschluss gelesen werden                                              | keine                                                           |
| `gruppen`              | Einheiten-Gruppen `{name, pfade, doku}`                                                  | je oberstes Verzeichnis, Dateien der Wurzel als Gruppe `wurzel` |
| `grenze_zeilen`        | Höchstgrösse einer Einheit                                                               | 12 000                                                          |
| `maschinell`           | Prüfbefehle `{name, befehl}`; Platzhalter `{bereich}`, `{aus}`                           | keine                                                           |
| `blickwinkel`          | `aus: [key]` schaltet Standard-Blickwinkel ab, `zusatz: [{key, titel, auftrag}]` ergänzt | neun Standard-Blickwinkel                                       |
| `stellen`              | Stellen-Leser `{key, titel, muster, pfade, je_leser, auftrag}`                           | keine                                                           |
| `bekannte_befunde`     | letzter Behebungsplan und Einzelberichte                                                 | keine                                                           |
| `delta_querschnitt_ab` | ab so vielen Einheiten laufen im Delta eigene Querschnitt-Leser                          | 3                                                               |
| `tokens_je_agent`      | Richtwert der Schätzung                                                                  | 230 000                                                         |

## Fünf Mängel und ihre Behebung

| Mangel              | Behebung im Skill                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Abdeckung         | `einheiten.mjs` geht von `git ls-files -z` aus (nicht von Ordnern). Es schreibt `ausgelassen.txt` mit Grund je Datei und bricht ab, wenn eine Datei weder in einer Einheit noch dort steht. Der Kritiker bekommt die Liste.                                                                                                                                                 |
| 2 Blickwinkel       | Neun Standard-Blickwinkel in der ersten Runde: Zugriff und Autorisierung (mit Mandantentrennung), Nebenläufigkeit und Jobs, Abfragen und Performance, Kosten und Kontingente, Eingaben und Ausgaben, Zeitzonen und Datumsgrenzen, Fehlerbehandlung und Logging, Datenschutz und Löschung, Testqualität. Im kleinen Delta stehen sie als Pflicht-Checkliste im Leser-Prompt. |
| 3 Mandantentrennung | Stellen-Leser: `einheiten.mjs` sammelt die Treffer eines Musters mit `git grep`, teilt sie nach Verzeichnis (Standard 200 je Leser). Jeder Leser liest jede Stelle. Die Nachrunde liest, was offen blieb.                                                                                                                                                                   |
| 4 Kontingent        | `plan.json` nennt Agenten und Tokens vor dem Start (Agenten × 230 000). Der Worker nennt die Zahl René und wartet auf OK. Der Skill beschreibt den Wiederanlauf mit `resumeFromRunId` und hält die `runId` in `lauf.json` fest.                                                                                                                                             |
| 5 Fehlalarme        | Pflicht-Stichprobe: jeder Befund hoch und mindestens acht der Schwere mittel (bei weniger alle), über die Pakete verteilt, je mit rotem Test. Der Bericht nennt die Quote «hält / widerlegt». Ohne Testumgebung: Nachlesen an der Quelle, im Bericht so benannt.                                                                                                            |

## Delta-Modus

- Dateiliste aus `git diff --name-status -M <basis>..<kopf>`. Neue Dateien liest der Leser ganz, geänderte nur die Hunks mit umgebender Funktion und den Aufrufern. Gelöschte Dateien stehen in `geloescht.txt`; der Leser prüft, ob noch Verweise darauf zeigen.
- Grösse einer geänderten Datei: `min(Dateizeilen, 3 × geänderte Zeilen + 40)`. Das ist eine Schätzung.
- Stellen-Leser suchen nur in Delta-Dateien.
- Querschnitt-Leser laufen erst ab `delta_querschnitt_ab` Einheiten.

## Offen für den Bauenden

- Wortlaut der Prompts und der neun Blickwinkel (Vorlage: rankscan-Skripte, ohne rankscan-Begriffe).
- Erkennung von Binärdateien (Endungsliste reicht).
