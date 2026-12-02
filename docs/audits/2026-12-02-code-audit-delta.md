# Code-Audit quality, Delta 7205aa762..292cee2aa (02.12.2026)

Geprüft: Delta `7205aa762..292cee2aa`, 7 Dateien mit rund 633 Zeilen in 1 Einheit.
Lieferumfang: dieser Bericht, der Behebungsplan (`2026-12-02-code-audit-delta-behebungsplan.md`) und die Einzelberichte (`2026-12-02-code-audit-delta-einheiten/`).

## 1. Kurzfassung

Das Delta führt keinen Befund der Schwere hoch ein. Ein Befund der Schwere mittel betrifft einen Test, nicht das Verhalten des Runners.
Der neue Test «main endet mit 1 vor dem API-Aufruf» bleibt auch ohne den Schutz `reste_beenden` grün (P1.1). Die Stichprobe hat das mit einer Mutation bestätigt.
Die elf Befunde der Schwere tief betreffen vor allem Tests, die nur Text im Skript prüfen statt Verhalten, und zwei Startpfade von systemd und sshd (F1 und F2 in `01-runner`, F1 in `l-polkit-und-denyusers`).

Dieser Audit ist der Testlauf des Skills `code-audit`, ohne Projektschicht (Standardwerte). Der Kritiker fand eine Lücke des Skills: Das Delta schloss die geänderten Tests aus. Die Lücken-Runde hat sie gelesen. Der Skill liest sie jetzt in einer eigenen Einheit (Commit `4a9d270`).

Zahlen: 12 Befunde, davon 0 hoch und 1 mittel nach Gegenprüfung, 11 tief (ohne Gegenprüfung), 0 widerlegt.
Stichprobe mit rotem Test: 1 von 1 hielten, 0 widerlegt.

## 2. Methodik

Workflow-Lauf `wf_914f0dd5-a09`: 7 Agenten, 787363 Tokens, 10 Minuten.

| Phase       | Agenten             | Aufgabe                                                                                          |
| ----------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| Lesen       | 1 Einheiten-Leser   | je Einheit unter der Zeilengrenze; neue Dateien ganz, geänderte über Diff, Funktion und Aufrufer |
| Lesen       | 0 Querschnitt-Leser | je Blickwinkel über das Delta                                                                    |
| Lesen       | 0 Stellen-Leser     | jede Stelle eines Suchmusters an der Quelle                                                      |
| Gegenprüfen | 3 Skeptiker         | widerlegen jeden Befund hoch und mittel, schreiben den Einzelbericht                             |
| Nachrunde   | 0 Leser             | lesen die Stellen, die die erste Runde offen liess                                               |
| Lücken      | 1 Kritiker, 2 Leser | nennt Lücken, höchstens sechs werden gelesen                                                     |

## 3. Abdeckung

Zahlen je Leser. «Ganz gelesen», «nur Suchmuster» und «Stellen» sind Angaben des Lesers.

| Leser                  | Befunde | davon tief | widerlegt | ganz gelesen | nur Suchmuster | Stellen |
| ---------------------- | ------- | ---------- | --------- | ------------ | -------------- | ------- |
| 01-runner              | 3       | 3          | 0         | 7            | 0              | 7 / 7   |
| l-polkit-und-denyusers | 2       | 2          | 0         | 3            | 4              | 7 / 7   |
| l-tests-ungeprueft     | 7       | 6          | 0         | 4            | 0              | 20 / 20 |

## 4. Befunde der Schwere hoch und mittel

### P1 – Test schützt den Abbruch vor dem API-Aufruf nicht

Der neue Test für den Abbruch in main bleibt auch ohne den Schutz grün. Den Exit 1 liefert die fehlende app.env.

| #    | Art | Schwere | Ort                                         | Befund                                                                                                          | Urteil     |
| ---- | --- | ------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------- |
| P1.1 | F   | mittel  | `lib/runner-deploy-schluessel.test.mjs:636` | Der Test «main endet mit 1 vor dem API-Aufruf, wenn Prozesse des Users überleben» besteht auch ohne den Schutz. | bestaetigt |

## 5. Stichprobe mit rotem Test

1 von 1 nachgestellten Befunden hielten, 0 waren falsch.

| Befund | Ort                                         | Test                                                                                | Ergebnis |
| ------ | ------------------------------------------- | ----------------------------------------------------------------------------------- | -------- |
| P1.1   | `lib/runner-deploy-schluessel.test.mjs:636` | `lib/runner-deploy-schluessel.test.mjs:636 mit entferntem reste_beenden (Mutation)` | hält     |

## 6. Nicht geprüft

- **Lücken des Kritikers:**
  - **tests-ungeprueft**: Alle vier Testdateien stehen in ausgelassen.txt mit dem Grund «Test». Testdateien sind Code, und «Testqualität» steht in der Checkliste. Der Leser schiebt den Testbefund ausdrücklich an «die Einheit der Tests». Diese Einheit gibt es nicht. Der Blickwinkel Testqualität ist damit für etwa 40 Prozent des Deltas ungeprüft.
  - **polkit-und-denyusers**: Diese Stellen sind der Kern der Härtung im Delta. Der Einzelbericht nennt sie weder unter Befunden noch unter verworfenen Kandidaten. Nur der Befund F2 berührt die Bus-Sperre. Ob die polkit-Regel und die SSH-Sperre wirklich greifen, ist nicht belegt.
- **Angaben der Leser zu «nicht geprüft»:**
  - 01-runner: Kein Blickwinkel ganz ungeprüft. Folgende Punkte sind nur aus dem Code beurteilt, ohne Laufzeit: (1) Nebenläufigkeit, Jobs und Scheduler: Ob der Actions-Runner Job-Variablen (env der Workflow-Datei, PATH) an den Hook job-started.sh weitergibt, habe ich nicht geprüft. (2) Abfragen, Indizes und Performance sowie Kosten, Tarife und Kontingente: Für Shell-Skripte und Units ohne DB und ohne Tarif trifft das nicht zu. (3) Zeitzonen und Datumsgrenzen: Nur der Zeitstempel der Sicherung in provision.sh:201 betrifft das, ohne Befund. (4) Testqualität: lib/runner-deploy-provision.test.mjs liegt nicht in meiner Liste. Ich habe die Datei nur als Gegenstelle gelesen. Die Reihenfolge-Tests (Zeilen 374-454) prüfen per indexOf, wo Text im Skript steht, und nicht das Verhalten. Ein Befund dazu gehört zur Einheit der Tests. (5) Was systemd bei einem fehlenden Pfad in InaccessiblePaths= tut, stammt aus der systemd-Doku, nicht aus einem Test auf der VM.
  - l-polkit-und-denyusers: Keine Stelle des Auftrags offen. Nur per Suchmuster gesehen: runner/deploy/runner-loop.sh (ausser 355-385), runner/deploy/job-started.sh, lib/runner-deploy-provision.test.mjs (ausser 355-375 und 436-470), lib/runner-sshd.test.mjs:70. Das Verhalten von polkitd 124 und OpenSSH auf Ubuntu 24.04 habe ich nicht auf einer VM geprüft. Die Aussagen dazu stammen aus Wissen über die Pakete, nicht aus dem Repo.
  - l-tests-ungeprueft: Keine Stelle des Test-Deltas ausgelassen. Die alten, unveränderten Tests der vier Dateien habe ich nur dort gelesen, wo sie als Gegenstelle dienen, zum Beispiel lib/runner-deploy-schluessel.test.mjs:393 und :428. runner/deploy/schluessel-lib.sh habe ich nur an Zeile 75 geprüft (UpdateHostKeys). Ausgeführt habe ich keinen Test (Auftrag: nur lesen). Die Aussage zu F2 über systemd stammt weiter aus der Doku, nicht von der VM.
- **Befunde der Schwere tief:** ohne Gegenprüfung, nur in den Einzelberichten.
- **Ausgelassene Dateien** (4, je mit Grund):
  - Test (4): `lib/runner-deploy-hook.test.mjs`, `lib/runner-deploy-provision.test.mjs`, `lib/runner-deploy-schluessel.test.mjs`, `lib/runner-deploy-ziele.test.mjs`

## 7. Empfehlung

1. P1.1 im nächsten Task am Runner beheben: Der Test soll die Meldung von `reste_beenden` prüfen und dass `cache_zurueck` nicht lief. Der Fix ist klein.
2. `F2` in `01-runner` (InaccessiblePaths= ohne «-») und `F1` in `l-polkit-und-denyusers` (`systemctl reload ssh` unter `set -e`) zusammen mit P1.1 ansehen. Beide sind tief, betreffen aber den Start beider Runner.
3. Für den nächsten Audit von quality eine Projektschicht `.claude/code-audit.yml` anlegen: Regeln aus dem README und `runner/` als eigene Gruppe.
