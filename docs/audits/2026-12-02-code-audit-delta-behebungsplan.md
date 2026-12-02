# Code-Audit quality, Delta 7205aa762..292cee2aa (02.12.2026): Behebungsplan

Grundlage: `2026-12-02-code-audit-delta.md`. Der Plan ordnet die 1 Befunde der Schwere hoch und mittel in 1 Pakete.
Jeder Befund ist von einem zweiten Agenten an der Quelle gegengeprüft, ausser er trägt das Urteil «ungeprüft». Die Kennung nennt Einzelbericht und Nummer (`2026-12-02-code-audit-delta-einheiten/`).
Befunde der Schwere tief stehen nur in den Einzelberichten.

Marke «klein»: Der Leser schätzt den Fix auf unter 30 Zeilen ohne Wirkung ausserhalb der Stelle. Die Schätzung ist nicht nachgemessen.
Stell vor jedem Fix zuerst den roten Test: Auch gegengeprüfte Befunde enthalten Fehlalarme.

## Übersicht

| Paket | Thema                                             | Priorität | Befunde |
| ----- | ------------------------------------------------- | --------- | ------- |
| P1    | Test schützt den Abbruch vor dem API-Aufruf nicht | mittel    | 1       |

## P1 – Test schützt den Abbruch vor dem API-Aufruf nicht

Priorität: mittel. Der neue Test für den Abbruch in main bleibt auch ohne den Schutz grün. Den Exit 1 liefert die fehlende app.env.

Testweg: Mutation: Aufruf von reste_beenden in runner-loop.sh entfernen; der Test muss danach rot sein.

### P1.1 Fehler: `lib/runner-deploy-schluessel.test.mjs:636` (l-tests-ungeprueft F1, klein)

Der Test «main endet mit 1 vor dem API-Aufruf, wenn Prozesse des Users überleben» besteht auch ohne den Schutz. Den Exit 1 liefert auf jedem Testrechner auch das source der fehlenden app.env.

Beleg: runner-loop.sh:58 setzt CONF_DIR=/etc/deploy-runner fest, ohne Übersteuerung aus der Umgebung. main ruft nach reste_beenden (Zeile 335) in Zeile 341 source "$CONF_DIR/app.env" auf. Auf dem Testrechner fehlt die Datei. Unter -euo pipefail endet das Skript dort mit 1, bevor jwt (Zeile 345) oder api (Zeile 346) laufen. Ohne Zeile 335 wären status 1 und «kein JWT/API in stderr» also genauso erfüllt. Der Test prüft weder die Meldung von reste_beenden (runner-loop.sh:146 «Prozesse von deploy laufen nach pkill weiter») noch, ob cache_zurueck oder spuren_loeschen gelaufen sind. Der ältere Test lib/runner-deploy-schluessel.test.mjs:393 prüft reste_beenden nur einzeln, nicht den Abbruch in main.

Vorschlag: Prüf in stderr die Meldung «LOG -t deploy-runner Prozesse von deploy laufen nach pkill weiter». Prüf zusätzlich, dass ein vorher angelegter Slot in CACHE_DIR/aktiv/deploy noch da ist, denn cache_zurueck darf nicht gelaufen sein. Oder stub cache_zurueck mit einer Markierung in stderr und prüf deren Fehlen.

Gegenprüfung (bestaetigt): runner-loop.sh:58 setzt CONF_DIR=/etc/deploy-runner fest. vm() in lib/runner-deploy-schluessel.test.mjs:173-206 setzt keinen Ersatz dafür, und /etc/deploy-runner fehlt auf dem Prüfrechner. Fehlt reste_beenden (Zeile 335), laufen cache_zurueck, spuren_loeschen und schluessel_entziehen in der Test-Umgebung ohne Fehler durch: Der Slot fehlt, rm -f scheitert nicht, die Wurzel fehlt, und [[ -d ]] überspringt die Ordner. Danach endet source "$CONF_DIR/app.env" (Zeile 341) unter -euo pipefail mit 1, vor jwt und api. Der Test aus Zeile 636 prüft nur status 1 und das Fehlen von JWT/API. Er bliebe darum auch ohne den Schutz grün. Ein Test, der den Abbruch in main festhält, fehlt.

Stichprobe: hält mit `lib/runner-deploy-schluessel.test.mjs:636 mit entferntem reste_beenden (Mutation)`
