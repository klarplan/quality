# Deploy-Bibliothek: eine Konfiguration je Dienst (`DEPLOY_CONF`)

## Context

Die Deploy-Bibliothek (v0.2.44) liest fest `<repo>/deploy.conf`. Diese Datei enthält genau ein `IMAGE` und ein `DIGEST_VAR`.
Das Monorepo `standout-ch/mcp-servers` baut 10 Images aus einem Repo. Alle 10 laufen in einem Stack auf `lightsail-box`.
Der Knopf muss in mcp-servers liegen, denn nur dort entsteht `<IMAGE>:<sha>` zu jedem Commit.
Auf der Box ist der Zustand schon je Image getrennt (`.deploy/<name>/`). Die Sperre gilt je Stack. Diese Teile passen.
Ziel: Ein Repo hält mehrere Konfigurationen. Ein Lauf wählt eine davon. Repos ohne die neue Variable verhalten sich wie bisher.
Grenze: keine Änderung an mcp-servers oder mcp-stack.

## Was ich im Code gefunden habe

- `deploy/image/lib.sh:11-14` und `deploy/verzeichnis/lib.sh:11-14`: `CONF="$REPO/deploy.conf"`, doppelt.
- `deploy/gemeinsam/lokal.sh` `push_tools`: `cp … "$CONF" …` kopiert mit dem Dateinamen. Mit `deploy/gads-mcp.conf` hiesse die Datei auf der Box `gads-mcp.conf`. `remote.sh:642` (Image) und `remote.sh:483` (Verzeichnis) lesen aber `$HIER/deploy.conf`. Die Kopie muss darum als `deploy.conf` landen.
- `deploy/vorlagen/bin-deploy` `profil()` liest `deploy.conf` im cwd. Die Vorlage wird in jedes Repo kopiert. Alte Kopien in calcup/standout bleiben gültig, solange `DEPLOY_CONF` fehlt.
- `lib/deploy-check.mjs` `evaluate()` vergleicht Check-Namen exakt (`r.name === check.context`). Ein Matrix-Job heisst bei GitHub `build (gads-mcp)`. Dieser Name passt also schon heute, ohne neuen Code.
- `deploy/vorlagen/deploy.yml`: `concurrency: deploy-${{ inputs.umgebung }}` serialisiert alle Läufe einer Umgebung. Zwei Server laufen so nie gleichzeitig. Das passt zur Sperre je Stack.
- Prod-Tag `deploy/production/<id>` mit `<id>=<ts>-<sha7>`: Er nennt den Dienst nicht. Zwei Dienste aus demselben Commit kollidieren nicht (anderer Zeitstempel, Läufe serialisiert). Der Tag sagt aber nicht, welcher Dienst ausgeliefert wurde.

## Ansatz (eine sinnvolle Variante)

Umgebungsvariable `DEPLOY_CONF`, wie im Auftrag vorgeschlagen. Alternativen passen schlechter:
ein Argument `--conf` ändert die Aufruf-Syntax und `usage()` beider Profile; eine Liste mehrerer Images in einer `deploy.conf` verlangt einen Umbau von `remote.sh` und `umgebung_setzen`.
`remote.sh` beider Profile bleibt unverändert.

### Änderungen

1. **`deploy/gemeinsam/lokal.sh`**: neue Funktion `conf_pfad`.
   - Liest `DEPLOY_CONF`, Standard `deploy.conf`.
   - Normalisiert `./` am Anfang. Bricht mit Exit 2 ab bei absolutem Pfad oder einem Segment `..` (gleiches Muster wie `quelle_normalisieren` in `deploy/verzeichnis/lib.sh`).
   - Fehlt die Datei: Exit 2 mit Meldung `DEPLOY_CONF <pfad> fehlt in <repo>`. Ohne `DEPLOY_CONF` bleibt die heutige Meldung `deploy.conf fehlt in <repo>` (Exit 1, wie bisher).
   - Setzt `CONF="$REPO/<pfad>"`.
   - Hinweis: `die` endet mit Exit 1. Für Exit 2 braucht es `printf … >&2; exit 2`, wie in `args_lesen`.
2. **`deploy/image/lib.sh` und `deploy/verzeichnis/lib.sh`** `conf_laden`: rufen `conf_pfad` statt der festen Zeile.
3. **`push_tools`**: kopiert `$CONF` explizit nach `…/lauf/<LAUF_ID>/deploy.conf`.
4. **`deploy/vorlagen/bin-deploy`** `profil()`: liest `PROFIL` aus `${DEPLOY_CONF:-deploy.conf}`. Gleiche Pfadprüfung (relativ, kein `..`), Exit 2 bei Verstoss. Fehlt eine gesetzte `DEPLOY_CONF`: Exit 2. Fehlt `deploy.conf` ohne `DEPLOY_CONF`: wie bisher Profil `verzeichnis`. `DEPLOY_CONF` geht per Umgebung an `deploy.sh` weiter (exec erbt sie).
5. **Prod-Tag (Entscheid René, 30.11.2026)**: Ist `DEPLOY_CONF` gesetzt und das Profil `image`, heisst der Tag `deploy/production/<NAME>/<id>` (`NAME` = letzter Teil von `IMAGE`). Ohne `DEPLOY_CONF` bleibt `deploy/production/<id>`. Umsetzung in `protokoll()` über eine Variable `TAG_PRAEFIX`, die `conf_laden` des Image-Profils setzt.
6. **Pflicht-Checks einer Matrix**: kein neuer Code. Doku: In `deploy.required_checks` gehört der volle Job-Name, z. B. `build (gads-mcp)`, je Server ein Eintrag. Folge: Ein roter Build eines Servers sperrt den Deploy aller Server aus diesem Commit. Das ist gewollt, weil das Gate den Commit beurteilt. Baut der Workflow nur geänderte Server (Pfadfilter), fehlt der Check und `deploy-check` meldet «fehlt». Dann gehört statt der Liste ein Sammel-Job (`needs: build`) in den Workflow. Beides kommt in die Doku.
7. **Doku**: Abschnitt «Ein Repo mit mehreren Images» in `deploy/image/README.md`, Verweis plus Kurzfassung in `deploy/README.md`. `DEPLOY_CONF` in die Tabellen «Umgebungsvariablen» beider READMEs. Beispiel für den Knopf: zusätzliche `choice`-Eingabe `server` in `deploy.yml`, die im Schritt `bin/deploy` `DEPLOY_CONF: deploy/${{ inputs.server }}.conf` setzt. Der Job-Start-Hook prüft nur Dateiname, Event und Ref und bleibt. Die Vorlage `deploy/vorlagen/deploy.yml` selbst bleibt unverändert, das Beispiel steht nur in der Doku.
8. **Design-Doc** `docs/superpowers/specs/2026-11-30-deploy-conf-je-dienst-design.md` mit diesen Punkten, committet vor dem Code.

## Tests (TDD, zuerst rot)

`lib/deploy-test-hilfe.mjs` `fixtureImage`: Option für eine zweite Konfiguration im selben Repo und Stack (zweites Image, zweite `DIGEST_VAR`, zweiter Dienst in der Compose-Datei). Das Fake-docker kennt heute nur `FAKE_IMAGE`/`FAKE_DIGEST_VAR`. Es braucht eine Liste.

`lib/deploy-image.test.mjs`:

- Deploy mit `DEPLOY_CONF=deploy/b.conf` ändert nur die `.env`-Zeile von B. Die Zeile von A und `.deploy/<a>/` bleiben gleich.
- Rollback von B ändert A nicht.
- Deploy A, dann Deploy B im selben Stack: beide grün, getrennte `releases/`.
- `DEPLOY_CONF` mit `..` oder absolutem Pfad: Exit 2. Fehlende Datei: Exit 2 mit Meldung.
- Prod-Tag mit `DEPLOY_CONF` enthält `<NAME>/`.
- Bestehende Tests ohne `DEPLOY_CONF` bleiben unverändert grün.

`lib/deploy-verzeichnis.test.mjs`: ein Test, dass `DEPLOY_CONF` dort ebenfalls wirkt und der Standard gleich bleibt.

`lib/deploy-vorlagen.test.mjs` (`binDeployFixture`):

- `DEPLOY_CONF=deploy/x.conf` mit `PROFIL=image` wählt `deploy/image`, auch ohne `deploy.conf`.
- Gesetzte, aber fehlende `DEPLOY_CONF`: Exit 2.
- `DEPLOY_CONF=../x.conf`: Exit 2.
- Bestehende Tests ohne `DEPLOY_CONF` unverändert.

Den Wächter-Test «README beschreibt jeden Schlüssel» prüfe ich auf `DEPLOY_CONF`.

## Version

Danach Version taggen: v0.2.45 (gleicher Weg wie `3f5acc7 build: Version 0.2.44`, Mechanik prüfe ich in `lib/release.mjs`). Push und Tag-Push nur nach Renés OK. Die Version geht nach dem Merge an den mcp-stack-Task.

## Verifikation

- `node --test lib/deploy-image.test.mjs lib/deploy-verzeichnis.test.mjs lib/deploy-vorlagen.test.mjs` grün.
- `shellcheck` über `deploy/**/*.sh` und `deploy/vorlagen/bin-deploy` (läuft im Gate).
- Vor «bereit fürs Review»: `node bin/quality gate` lokal, Skill `superpowers:verification-before-completion`.
