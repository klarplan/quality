---
name: code-audit
description: Use when the user asks for a code audit of a repository — a delta audit since a commit or tag, or a full audit of the current state — to be run with the Workflow tool of Claude Code. Trigger: "Code-Audit", "Audit seit", "Delta-Audit", "voller Audit", "Audit mit Workflow", "prüf den Code seit dem letzten Audit".
---

# Code-Audit mit Workflow

Der Skill führt einen Code-Audit in festen Schritten aus.
Leser lesen den Code, Skeptiker widerlegen die Befunde, ein Kritiker sucht Lücken.
Die Skripte liegen neben dieser Datei. Der Basisordner des Skills steht beim Laden oben im Skill-Text; unten heisst er `<skill>`.

## Grenzen

- Starte das Workflow-Tool nur, wenn der User den Audit in seiner Eingabe verlangt hat. Ein Audit kostet Millionen Tokens.
- Starte den Workflow erst nach dem OK des Users zur Schätzung (Schritt 4).
- Die Leser ändern nichts. Kein Code läuft gegen Produktion oder Staging.
- Fixes gehören nicht zum Audit. Behebe einen Befund nur, wenn der Auftrag das ausdrücklich verlangt.

## Modus

| Modus            | Wann                                                | Aufruf von `einheiten.mjs` |
| ---------------- | --------------------------------------------------- | -------------------------- |
| Delta (Standard) | seit dem letzten Audit, einem Tag oder einem Commit | `--delta <ref>`            |
| voll             | der User verlangt den ganzen Stand                  | ohne `--delta`             |

Fehlt die Basis im Auftrag, nimm den Commit des letzten Audit-Berichts in der Ablage. Findest du keinen, frag den User.

## Projektschicht

Das Projekt beschreibt sich in `.claude/code-audit.yml`. Alle Schlüssel sind optional. Fehlt die Datei, gelten Standardwerte; nenne das im Bericht.

```yaml
regeln: [CLAUDE.md, docs/developer/rules.md] # verbindliche Regeln (Standard: CLAUDE.md, AGENTS.md)
doku: docs/developer # Doku für Leser und Skeptiker
ablage: docs/audits # relativ, absolut oder mit ~ (Standard: docs/audits)
toter_code_suchraum: [app, routes, config] # wo Aufrufer gesucht werden (Standard: ganzes Repo)
ausschluss: # ersetzt die Standardliste (Tests, Lockfiles, *.md, *.txt)
  - { muster: 'tests/**', grund: Test }
einschluss: ['docs/manuals/**'] # trotz Ausschluss lesen
gruppen: # Einheiten nach Fachbereich statt nach oberstem Ordner
  - { name: konto, pfade: [app/Domains/Account], doku: account }
grenze_zeilen: 12000 # Höchstgrösse einer Einheit
maschinell: # eigene Prüfskripte; {bereich} = basis..kopf, {aus} = Arbeitsordner
  - { name: waisen, befehl: 'python3 tools/waisen.py {bereich}' }
blickwinkel:
  aus: [kosten-kontingente] # Standard-Blickwinkel abschalten
  zusatz: [{ key: mails, titel: Mailvorlagen, auftrag: 'Lies jede Vorlage …' }]
stellen: # Muster, deren Treffer einzeln gelesen werden müssen
  - {
      key: roh,
      titel: Rohabfragen,
      muster: 'DB::(table|select)|withoutGlobalScope',
      pfade: [app],
      je_leser: 200,
      auftrag: 'Prüfe je Stelle den Mandanten-Filter …',
    }
bekannte_befunde: [docs/audits/2026-12-02-code-audit-behebungsplan.md] # relativ, absolut oder mit ~
delta_querschnitt_ab: 3 # ab so vielen Einheiten eigene Querschnitt-Leser im Delta
tokens_je_agent: 230000 # Richtwert der Schätzung
```

Prüfe die Datei mit `node <skill>/projekt.mjs <repo>`. Ein unbekannter Schlüssel bricht mit Meldung ab.

## Schritte

Lege einen Arbeitsordner `<aus>` im Scratchpad an, zum Beispiel `<scratchpad>/audit`.

**1. Projekt laden.** `node <skill>/projekt.mjs <repo>`. Lies die Regeln und die Doku, die dort stehen.

**2. Maschinell prüfen.** `node <skill>/maschinell.mjs --repo <repo> --aus <aus> --bereich <basis>..HEAD`.
Die Ausgaben in `<aus>/m/` sind Kandidaten für die Leser, keine Befunde.
Im vollen Audit lass `--bereich` weg. Braucht ein Projektskript einen Bereich über den ganzen Baum, gib `--bereich "$(git hash-object -t tree /dev/null)..HEAD"` mit.
Ohne Befehle in der Projektschicht entsteht ein leerer Index.

**3. Einheiten schneiden.** `node <skill>/einheiten.mjs --repo <repo> --aus <aus> [--delta <basis>]`.
Das Skript schreibt `units/`, `ausgelassen.txt`, `stellen/`, `plan.json` und `args.json`.
Das Skript legt kleine Gruppen bis `grenze_zeilen` in eine Einheit zusammen. Eine zusammengelegte Einheit trägt die Namen und die Doku aller ihrer Gruppen.
Im vollen Audit bleibt jede Gruppe aus `gruppen` eine eigene Einheit. Im Delta legt das Skript auch diese Gruppen zusammen, weil jede Einheit einen Leser und einen Skeptiker kostet.
Im Delta liest eine eigene Einheit `tests` die geänderten Tests (Grund «Test»). Im vollen Audit prüft sie der Blickwinkel Testqualität über Muster.
Lies `ausgelassen.txt` ganz. Steht dort Code oder Konfiguration mit falschem Grund, korrigiere die Projektschicht und schneide neu.

**4. Kontingent nennen und OK abwarten.** Nenne dem User aus der Ausgabe von Schritt 3:

- Einheiten, Querschnitt-Leser, Stellen-Teile,
- die Schätzung ohne Lücken-Runde und die Obergrenze mit sechs Lücken und jeder Nachrunde (Agenten und Tokens),
- welches Abo den Lauf trägt, falls der User mehrere nutzt.

Warte auf sein OK. Richtwerte: voller Lauf über 340 000 Zeilen 97 Agenten mit 22,6 Mio. Tokens; Lücken-Runde 28 Agenten mit 5,3 Mio.; Delta über rund 340 geänderte Zeilen 7 Agenten mit 0,8 Mio.

**5. Workflow starten.** Kopiere das Skript in den Arbeitsordner: `cp <skill>/workflow-code-audit.js <aus>/`.
Das Workflow-Tool lehnt einen `scriptPath` ausserhalb des Projekts ab. `<skill>` liegt meist ausserhalb, der Scratchpad nicht. Nimm darum immer die Kopie, auch beim Wiederanlauf.
Rufe das Workflow-Tool mit der Kopie und dem Inhalt von `args.json` auf:

```
Workflow({ scriptPath: "<aus>/workflow-code-audit.js", args: <Inhalt von <aus>/args.json> })
```

- Übergib `args` als JSON-Objekt, nicht als Text.
- Schreib die `runId` aus der Antwort sofort nach `<aus>/lauf.json`: `{"runId": "…", "scriptPath": "…"}`.

**Wiederanlauf.** Endet der Lauf am Nutzungslimit oder bricht er ab, starte ihn mit derselben Datei, denselben `args` und `resumeFromRunId` neu:

```
Workflow({ scriptPath: "<wie in lauf.json>", args: <dieselben args>, resumeFromRunId: "<runId>" })
```

Fertige Agenten kommen aus dem Cache; nur fehlende laufen neu. Ändere dazwischen weder Skript noch `args`.
Das Ergebnis nennt unter `ohne_ergebnis` jeden Agenten ohne Antwort. Steht dort etwas, ist der Audit nicht vollständig: Starte neu oder nenne die Lücke im Bericht.

**6. Ergebnis sichern und nachprüfen.**

- Die Meldung am Ende des Laufs nennt eine Ausgabedatei. Sie ist JSON mit `result` (Rückgabe des Skripts), `agentCount` und `totalTokens`. Speichere `result` als `<aus>/ergebnis.json`. Trag Agenten, Tokens und Minuten in `lauf.json` ein.
- Lies jeden Befund der Schwere hoch selbst an der Quelle nach.
- **Stichprobe mit rotem Test (Pflicht):** jeder Befund hoch und mindestens acht der Schwere mittel, über die Pakete verteilt (bei weniger als acht alle). Schreib je Befund einen Test, der den Fehler zeigt, und lass ihn laufen. Rot heisst «hält», grün heisst «widerlegt». Halte das in `<aus>/stichprobe.json` fest: `[{"index": 3, "test": "tests/…", "ergebnis": "haelt"}]`. `index` zählt in `ergebnis.befunde` ab 0.
- Hat das Projekt keine Testumgebung, lies die Stellen an der Quelle nach und nenne das im Bericht. Die Tests der Stichprobe sind Wegwerf-Tests, ausser der Auftrag verlangt Fixes.

**7. Pakete, Bericht und Ablage.**

- Ordne jeden Befund aus `ergebnis.befunde` genau einem Paket zu und schreib `<aus>/pakete.json`: `[{"key": "P1", "titel": "…", "prioritaet": "hoch", "befunde": [0, 4], "text": "…", "testweg": "…"}]`.
- `node <skill>/bericht.mjs --ergebnis <aus>/ergebnis.json --plan <aus>/plan.json --pakete <aus>/pakete.json --stichprobe <aus>/stichprobe.json --lauf <aus>/lauf.json --aus <ablage> --datum JJJJ-MM-TT`. Das Skript bricht ab, wenn ein Befund in keinem oder in zwei Paketen steht.
- Schreib im Bericht Abschnitt 1 (Kurzfassung, Urteil zuerst) und Abschnitt 7 (Empfehlung) selbst.
- Kopiere die Einzelberichte aus `<aus>/einheiten/` nach `<ablage>/<datum>-code-audit[-delta]-einheiten/`. Lege dort unter `roh/` `plan.json`, `args.json`, `ergebnis.json`, `lauf.json`, `ausgelassen.txt` und `m/` ab.

## Was die Skripte sichern

| Gefahr                                   | Sicherung                                                                                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Dateien fallen still aus dem Audit       | `einheiten.mjs` geht vom Git-Baum aus. Jede Datei steht in einer Einheit oder mit Grund in `ausgelassen.txt`; der Kritiker prüft die Gründe. |
| Querschnitt fehlt in der ersten Runde    | Neun Standard-Blickwinkel laufen als eigene Leser. Im kleinen Delta stehen sie als Pflicht-Checkliste im Prompt jedes Lesers.                |
| Viele Stellen nur per Suchmuster geprüft | `stellen` verteilt die Treffer auf Leser mit Lesepflicht je Stelle. Bleiben Stellen offen, folgt eine Nachrunde.                             |
| Lauf scheitert am Limit                  | Schätzung vor dem Start, `runId` in `lauf.json`, Wiederanlauf mit `resumeFromRunId`.                                                         |
| Fehlalarme trotz Skeptiker               | Pflicht-Stichprobe mit rotem Test, Quote im Bericht.                                                                                         |
| Zwei Leser melden dieselbe Stelle        | Das Workflow-Skript legt Befunde mit gleichem Ort und gleicher Kategorie zusammen. `auch` nennt die übrigen Leser.                           |

## Häufige Fehler

- `args` als Text übergeben: Das Skript bricht mit `A.einheiten.map is not a function` ab.
- Den Workflow ohne OK zur Schätzung starten.
- Zwischen Abbruch und Wiederanlauf `args.json` neu erzeugen: Der Cache greift dann nicht mehr.
- Befunde der Schwere tief in den Behebungsplan nehmen: Sie stehen nur in den Einzelberichten.
- Die Quote der Stichprobe weglassen, weil alle Befunde hielten: Auch «8 von 8» gehört in den Bericht.

## Eigene Prüfskripte einhängen

Ein Projekt legt seine Skripte im eigenen Repo ab und nennt sie unter `maschinell`. Ein Skript schreibt Kandidaten auf stdout, eine Zeile je Kandidat mit `Datei:Zeile`. Der Platzhalter `{bereich}` liefert im Delta `basis..kopf`, im vollen Audit einen leeren Text.
