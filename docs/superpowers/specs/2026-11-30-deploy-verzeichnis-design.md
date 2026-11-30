# Design: Deploy-Bibliothek Profil «Verzeichnis»

Stand: 30.11.2026. Von René am 30.11.2026 freigegeben.

## Wege für den Build

| Weg                                               | Trade-off                                                                  | Entscheid |
| ------------------------------------------------- | -------------------------------------------------------------------------- | --------- |
| Gemischt: Node im Workflow, composer auf dem Ziel | kein Umbau der VM; vendor/ entsteht je Ziel neu                            | gewählt   |
| Alles auf dem Ziel                                | einfach; Node auf cyon und Hostpoint nicht sicher, Last auf Shared Hosting | verworfen |
| Alles im Workflow                                 | ein Artefakt für beide Umgebungen; braucht PHP und composer auf dem Runner | verworfen |

## Kontext

Schritt 1a des Deploy-Standards (`~/projects/agent-desk/doc/deploy-standard.md`).
René hat am 30.11.2026 entschieden: Die Deploy-Bibliothek liegt im quality-Paket.
calcup (Schritt 1b) wartet auf diese Bibliothek. standout.ch, birlingo.de und die Mautic-Repos folgen später.
Vorlage ist `~/projects/standout/mautic.standout.ch` (`deploy.sh`, `deploy/lib.sh`, `deploy/remote.sh`, `deploy.conf`, `DEPLOYMENT.md`), nur gelesen.
Ziel: Ein Repo liefert nur `deploy.conf` und ein dünnes `bin/deploy`. Die neun Stufen und vier Befehle stehen in quality.

## Befunde aus der Erkundung

1. **Der Runner hat kein `gh`.** `quality deploy-check` ruft `gh api` auf (`lib/deploy-check.mjs:243`). Die Stufe «Gate» liefe auf dem Runner darum immer rot.
   Mein Vorschlag: `ghApi` bekommt einen Rückfall über `fetch` mit `GH_TOKEN`/`GITHUB_TOKEN`, wenn `gh` fehlt. Node 24 hat `fetch`. Kein Umbau der VM nötig.
   Der Befund gehört zum Ziel, liegt im selben Repo und ändert ausserhalb des Runners nichts. Ich nenne ihn im Abschlussbericht.
2. **Der Runner hat kein PHP und kein composer.** In calcup liegt quality nur unter `vendor/` (composer). Auf dem Runner fehlt `vendor/` darum.
   Mein Vorschlag: `bin/deploy` liest die gepinnte SHA von `standout/quality` mit `jq` aus `composer.lock` (oder `package-lock.json`). Danach lädt es `github.com/klarplan/quality/archive/<sha>.tar.gz` mit `curl`. quality ist öffentlich, die SHA ist fest. Liegt `vendor/standout/quality` oder `node_modules/@standout/quality` schon da, nimmt `bin/deploy` diesen Pfad.
3. **mautic fragt interaktiv (`read -rp`).** Der Runner kann das nicht, und `restrict` verbietet `ssh -t`. Die Bibliothek fragt darum nie über SSH. Die Bestätigung kommt aus der Workflow-Eingabe `bestaetigung`.
4. **Neustart um 03:00.** Bricht die SSH-Verbindung im Umschalten ab, darf das Ziel nicht halb umgeschaltet bleiben. Lösung siehe «Umschalten».

## Entscheid René (30.11.2026): Build gemischt

René hat am 30.11.2026 «gemischt» gewählt.

- Node-Teil (Assets, Vite) im Workflow über `actions/setup-node`, im Export von `git archive`.
- PHP-Teil (`composer install --no-dev`) auf dem Ziel im Stage-Verzeichnis, vor der Prüfung.
- Trade-off: Staging und Prod bekommen dasselbe Quell-Artefakt, aber `vendor/` entsteht je Ziel neu aus `composer.lock`. Byte-gleich ist das nicht.
- Die Bibliothek bietet zwei Schlüssel: `BUILD_LOKAL` und `BUILD_ZIEL`. Jedes Repo wählt.

## Aufbau im Paket

Neues Verzeichnis `deploy/` (in `package.json` → `files` eintragen):

| Datei                          | Rolle                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `deploy/verzeichnis/deploy.sh` | Einstieg. Befehle `check`, `deploy`, `rollback`, `status`; Umgebung `staging` oder `production`.         |
| `deploy/verzeichnis/lib.sh`    | Lokale Helfer: Ausgabe, Konfiguration laden, Transport, Preflight, Gate, Build, Stage, Smoke, Protokoll. |
| `deploy/verzeichnis/remote.sh` | Alle Schritte auf dem Ziel: preflight, backup, wire, verify, umschalten, rollback, status, aufräumen.    |
| `deploy/vorlagen/bin-deploy`   | Dünnes `bin/deploy` für ein Repo (findet oder lädt die Bibliothek, ruft `deploy.sh`).                    |
| `deploy/vorlagen/deploy.conf`  | Vorlage mit allen Schlüsseln, erfundene Werte (`ziel.example.test`).                                     |
| `deploy/vorlagen/deploy.yml`   | Workflow-Vorlage, Dateiname genau `deploy.yml`.                                                          |
| `deploy/README.md`             | Doku: Ablauf, alle Schlüssel von `deploy.conf`, Rollback, Abbruch-Tabelle, Notweg.                       |
| `deploy/*.test.mjs`            | Tests, in das `test`-Skript von `package.json` aufnehmen.                                                |

`deploy/vorlagen/` kommt in `quality.yml` → `tamper.ignore`, wie `examples/`.

Gemeinsame Helfer werden aus mautic übernommen und verallgemeinert: `step/log/ok/warn/die`, `all_but_newest`, `prune`, `rsync_stage`, `smoke`, `write_release`, `maintenance_on/off`-Muster, `write_mycnf`-Muster für den Dump.

## Schlüssel von `deploy.conf` (Entwurf)

Je Umgebung mit Präfix: `STAGING_*` und `PRODUCTION_*` für `ZIEL`, `BASIS`, `URL`.

- `ZIEL`: SSH-Alias aus `~/.ssh/config` des Runners (`cyon`, `hostpoint` …) oder `lokal` (Tests, kein SSH).
- `BASIS`: absoluter Pfad auf dem Ziel. Darunter `releases/`, `shared/`, `backups/`, `.deploy/`.
- `UMSCHALTEN`: `mv` (Shared Hosting) oder `symlink` (VPS).
- `LIVE`: Pfad der laufenden Instanz (nur `mv`), sonst `BASIS/current`.
- `KEEP_RELEASES=5`, `KEEP_BACKUPS`.
- `BUILD_LOKAL`, `BUILD_ZIEL`: Befehle, siehe offene Entscheidung.
- `SHARED_PATHS`: Pfade, die nach `BASIS/shared/` zeigen (Symlink), z. B. `storage .env`.
- `COPY_PATHS`: Pfade, die aus der laufenden Instanz kopiert werden (wie `local.php` bei mautic).
- `RSYNC_EXCLUDES`.
- `DB_DUMP_CMD` (schreibt nach stdout), `DB_DUMP_ENDE` (Prüfmuster, Standard `Dump completed`), `DB_RESTORE_CMD` (liest von stdin). Leer = keine DB.
- `VERIFY_CMD`, `MIGRATIONS_CMD` (zählt anstehende Migrationen), `MIGRATE_CMD`, `CACHE_CMD`.
- `MAINTENANCE_ON_CMD`, `MAINTENANCE_OFF_CMD`, `QUIESCE_CMD`, `RESUME_CMD`.
- `SMOKE_CHECKS`: `"METHODE PFAD CODE|…"` wie bei mautic.
- Keine Geheimnisse, keine Hosts in der Bibliothek.

## Ablauf der neun Stufen

1. **Preflight:** lokal `git`, `rsync >= 3.1`, `curl`, `jq`. Sauberer Arbeitsbaum, `HEAD == origin/main` oder ein Tag. Notweg: Ohne `GITHUB_ACTIONS=true` laufen `deploy` und `rollback` nur mit `DEPLOY_NOTFALL="<Grund>"`. `check` und `status` laufen immer (ändern nichts). Remote: Werkzeuge, Platz, Lock frei, kein offener Umschalt-Zustand.
2. **Gate:** `quality deploy-check HEAD --wait 900`. `QUALITY_DEPLOY_OVERRIDE` bleibt der Notweg von deploy-check selbst.
3. **Build:** `git archive <sha>` in ein Temp-Verzeichnis, dann `BUILD_LOKAL` dort. `RELEASE`-Manifest schreiben (commit, release-id, Umgebung, Zeit, Auslöser `GITHUB_ACTOR`/Run-URL oder `notfall:<Grund>`).
4. **Backup:** `DB_DUMP_CMD | gzip` nach `backups/<release-id>/db.sql.gz`, Prüfung auf `DB_DUMP_ENDE`. Danach `prune` nach `KEEP_BACKUPS`.
5. **Stage:** rsync mit `--link-dest` auf die laufende Instanz nach `releases/<release-id>/`. `SHARED_PATHS` verlinken, `COPY_PATHS` kopieren, `BUILD_ZIEL` ausführen.
6. **Prüfung:** `RELEASE` vorhanden, `VERIFY_CMD`, `MIGRATIONS_CMD` zeigt anstehende Migrationen.
7. **Umschalten:** ein Prozess auf dem Ziel, `trap '' HUP PIPE`, Ausgabe in eine Logdatei auf dem Ziel. Zustandsdatei `.deploy/umschalten` vor dem Tausch, Löschen danach. `QUIESCE_CMD`, Wartungsmodus nur bei Migration, Tausch (`mv` zweimal oder Symlink atomar per `ln -s` + `mv`), `MIGRATE_CMD`, `CACHE_CMD`, Wartung aus, `RESUME_CMD`, `prune` nach `KEEP_RELEASES`. Findet der nächste Preflight eine Zustandsdatei, repariert er den Tausch oder bricht mit klarer Meldung ab.
8. **Smoke-Test:** `SMOKE_CHECKS` gegen `URL`. Bei Rot: automatischer Code-Rollback auf das vorige Release, dann Exit 1.
9. **Protokoll:** `RELEASE` liegt im Release-Verzeichnis. Jeder Prod-Deploy setzt den Git-Tag `deploy/production/<release-id>` und pusht ihn.

`rollback <umgebung> [<release-id>] [--with-db]`: ohne id das vorige Release. `--with-db` gibt vorher eine Warnung aus («Alle Daten seit dem Deploy gehen verloren») und spielt `backups/<id>/db.sql.gz` ein.
`status`: laufendes `RELEASE`, Liste der Releases und Backups, offener Zustand, Platz.
Paralleler Lauf: Lock per `mkdir .deploy/lock` auf dem Ziel.

## Workflow-Vorlage `deploy.yml`

- Nur `on: workflow_dispatch`. Eingaben `umgebung` (choice staging/production), `aktion` (deploy/rollback/check/status), `bestaetigung`, optional `release`.
- `runs-on: [self-hosted, deploy]`, `concurrency` je Umgebung, `permissions: contents: write, checks: read, statuses: read`.
- Schritt 1: Abbruch, wenn `umgebung == production` und `bestaetigung != production`.
- `actions/checkout` mit `fetch-depth: 0`, `actions/setup-node` (Node 24).
- Dann nur `bin/deploy "$AKTION" "$UMGEBUNG"` mit `GH_TOKEN: ${{ github.token }}`.

## Tests (node:test, gegen lokales Zielverzeichnis, ohne SSH)

Datei `deploy/verzeichnis.test.mjs`. Fixture: Wegwerf-Repo mit `main` und Bare-Remote als `origin`, `deploy.conf` mit `ZIEL=lokal`, Fake-`quality` per `QUALITY`, kleiner Node-HTTP-Server für den Smoke-Test, Hosts nur `*.example.test`.
Fälle aus der Abnahme:

1. Preflight weist schmutzigen Arbeitsbaum ab.
2. Gate rot bricht ab, Ziel unverändert.
3. Tausch: neues Release läuft, `RELEASE` stimmt, für `mv` und `symlink`.
4. Auto-Rollback nach rotem Smoke-Test.
5. `KEEP_RELEASES`: nach 7 Deploys liegen 5 Releases.
6. `rollback` auf ein benanntes Release.
   Zusätzlich: Notweg ohne `DEPLOY_NOTFALL` abgewiesen; abgebrochener Tausch wird erkannt; Guard-Test wie `lib/runner-deploy-ziele.test.mjs` (keine IPv4, kein Login in `deploy/`); Workflow-Vorlage hat nur `workflow_dispatch` und `runs-on: [self-hosted, deploy]`; Test für den `fetch`-Rückfall in `lib/deploy-check.test.mjs`.

## Vorgehen

1. Design-Doc `docs/superpowers/specs/2026-11-30-deploy-verzeichnis-design.md` aus diesem Plan schreiben, committen.
2. `superpowers:writing-plans`, dann `superpowers:test-driven-development`: je Abnahmefall zuerst der rote Test.
3. `shellcheck` auf alle Skripte, sofern im Gate vorhanden; sonst lokal laufen lassen.
4. `superpowers:verification-before-completion`.

## Verifikation

- `npm test` grün, darin die neuen Tests.
- Gate: `npm ci --no-audit --no-fund --loglevel=error && node bin/quality gate --build --secrets` grün (im Hintergrund).
- `git archive HEAD | tar -t | grep deploy/` zeigt die Bibliothek im Paket.
- Kein Deploy, kein SSH auf ein Ziel.
