# Deploy-Bibliothek, Profil «Image»

Die Bibliothek deployt ein Repo nach dem Deploy-Standard der Standout-Repos.
Das Profil «Image» gilt für Apps im Docker-Compose-Stack auf einer Box: adboard, resplan, die MCP-Server und die Connectoren.
Den Standard beschreibt `doc/deploy-standard.md` im Repo agent-desk. Den Deploy-Runner beschreibt `doc/deploy-runner.md`.
Das Profil «Verzeichnis» beschreibt `deploy/README.md`. Befehle, Knopf, Notweg und Sperre sind in beiden Profilen gleich.

Ein Repo liefert vier Dateien. Die Logik steht hier im quality-Paket.

| Datei im Repo                       | Vorlage                             | Inhalt                                                     |
| ----------------------------------- | ----------------------------------- | ---------------------------------------------------------- |
| `bin/deploy`                        | `deploy/vorlagen/bin-deploy`        | dünner Einstieg, liest `PROFIL` aus `deploy.conf`          |
| `deploy.conf`                       | `deploy/vorlagen/deploy-image.conf` | Image, Stack, Befehle, Smoke-Checks. Keine Geheimnisse.    |
| `.github/workflows/deploy.yml`      | `deploy/vorlagen/deploy.yml`        | Knopf in GitHub, derselbe wie beim Profil «Verzeichnis»    |
| `.github/workflows/build-image.yml` | `deploy/vorlagen/build-image.yml`   | baut `<IMAGE>:<sha>` zu jedem Commit auf main, ohne Deploy |

## Befehle

```
bin/deploy check    <staging|production>                          # Preflight, Gate, Image in GHCR. Ändert keinen Container.
bin/deploy deploy   <staging|production> [--dry-run]
bin/deploy rollback <staging|production> [<release-id>] [--with-db]
bin/deploy status   <staging|production>                          # laufender Digest, Container, Releases, Backups
```

Exit-Code 0 heisst Erfolg, 1 heisst Fehler, 2 heisst falscher Aufruf.
`--dry-run` zieht das Image und zeigt den laufenden und den neuen Digest. Er startet nichts neu.

## Wo das Image entsteht

Die Bibliothek baut kein Image. Sie verlangt `<IMAGE>:<commit-sha>` in GHCR mit dem Label `org.opencontainers.image.revision=<commit-sha>`.

Entscheid von René (30.11.2026): Weg A. Ein Build-Workflow je Repo läuft auf `ubuntu-latest` bei jedem Push auf main.
Die Vorlage ist `deploy/vorlagen/build-image.yml`. Sein Job `build` steht in `deploy.required_checks` der `quality.yml`.
So wartet das Gate auch auf das Image.

| Weg                                      | Trade-off                                                                                     |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| A: GitHub-Runner (`ubuntu-latest`)       | kein eigener Server, x86 nativ, Cache von GitHub; kostet Actions-Minuten (2000 je Monat frei) |
| B: `quality-runner`                      | Docker ist dort; aber derselbe Host führt PR-Code mit `NOPASSWD:ALL` aus                      |
| C: Rootless BuildKit auf `deploy-runner` | ein Ort für alles; aber 1 vCPU und 2 GB RAM, webpack lief dort schon in einen OOM             |

Unsicher: Den Verbrauch an Actions-Minuten der Org hat niemand gemessen.
Schritt 3 (adboard) schaltet Weg A zuerst ein und misst die Minuten einen Monat lang.
Reicht das Kontingent knapp nicht, läuft der Build nur noch auf Knopfdruck (`workflow_dispatch`).
Reicht es klar nicht, folgt Weg C mit einem grösseren `deploy-runner` (CPX22). Weg B bleibt verworfen.

## Die neun Stufen von `deploy`

1. **Preflight:** Der Arbeitsbaum ist sauber. `HEAD` ist `origin/main` oder ein Tag auf origin. Auf der Box: docker, `docker compose` v2, python3, gzip. Mindestens 1024 MB Speicher und 3000 MB Platte frei. Kein offener Zustand. Mit `COMPOSE_LOKAL` ist die Compose-Datei gleich wie im Commit.
2. **Gate:** `quality deploy-check HEAD --wait 900`.
3. **Artefakt:** Die Box zieht `<IMAGE>:<sha>` mit drei Versuchen. Sie liest den Digest aus `RepoDigests` und prüft das Label revision. Der Runner braucht so keinen GHCR-Zugang.
4. **Stage:** `docker compose pull` der Dienste mit dem neuen Digest in einer Kopie der `.env`. Die laufenden Container bleiben.
5. **Backup:** `MIGRATIONS_CMD` zählt anstehende Migrationen mit dem neuen Image. Ist die Zahl grösser 0 oder unbekannt, schreibt `DB_DUMP_CMD` nach `backups/<id>/db.sql.gz`. Scheitert der Dump oder fehlt `DB_DUMP_ENDE` in der letzten Inhaltszeile, bricht der Deploy vor dem Start ab. Leerzeilen, `--` und `\unrestrict …` am Ende zählen nicht: pg_dump ab 16.10 schreibt sie nach der Marke. Die Prüfung liest die letzten Zeilen beim Schreiben mit und entpackt den Dump nicht ein zweites Mal. Ein Rollback `--with-db` auf ein Release, nach dem kein Dump entstand, nennt den Grund.
6. **Prüfung:** Der Release-Eintrag `releases/<id>` entsteht. Er hält Commit, Image, Digest, Zeit, Auslöser und Gate.
7. **Umschalten:** `QUIESCE_CMD`, Zeile `DIGEST_VAR` in `<STACK>/.env` atomar tauschen, `docker compose up -d --no-recreate` (startet fehlende Abhängigkeiten, erstellt keine neu), `docker compose up -d --no-deps` der Dienste, `MIGRATE_CMD`, Health-Wait, Digest-Prüfung je Container, `RESUME_CMD`, `NACH_UP_CMD`.
8. **Smoke-Test:** `SMOKE_CHECKS` gegen die URL der Umgebung. Rot im Smoke-Test oder im Umschalten startet den vorigen Digest wieder und endet mit Exit 1.
9. **Protokoll:** `aktuell` und `vorher` zeigen auf Release-IDs. Jeder Prod-Deploy setzt den Git-Tag `deploy/production/<id>` und pusht ihn. Mit `DEPLOY_CONF` heisst er `deploy/production/<name>/<id>`. Mit `TAG_ZIEL` steht das Ziel davor: `deploy/production/<ziel>/<id>` oder `deploy/production/<ziel>/<name>/<id>`. Danach löscht die Box alte Images von `IMAGE`, ausser mit `IMAGES_AUFRAEUMEN=0`.

Der Backup läuft nach dem Stage. Die Zahl der Migrationen kennt erst das neue Image.
Die Dienste kommen aus `docker compose config` auf der Box: alle Dienste, deren Image `IMAGE` ist. Eine Liste in `deploy.conf` gibt es nicht. Eine gepflegte Liste vergass am 18.08.2026 den Dienst `meta-scheduler`.
Die Release-ID hat die Form `<JJJJMMTT-hhmmss>-<sha7>`, die Zeit in UTC.
Läuft beim ersten Deploy schon ein Digest aus der `.env`, wird er zum Release `<JJJJMMTT-hhmmss>-vorher`. Er ist das Ziel für den ersten Rollback.
Die Box zieht per Digest. Ein altes Image heisst danach `<IMAGE>@sha256:…` ohne Tag, und `docker image prune` lässt es liegen. Bei adboard blieben so rund 120 MB pro Deploy.
Nach dem Protokoll löscht die Box jedes Image von `IMAGE`, das weder ein Container nutzt noch ein Release-Eintrag nennt. Die Digests der `KEEP_RELEASES` Einträge bleiben lokal.
Gelöscht wird mit `docker rmi` ohne `-f`, nur mit den Namen von `IMAGE`. Je Name läuft ein eigener Aufruf, Tags vor Digest-Namen.
Im containerd-Store (Docker 29) nimmt schon der Tag das ganze Image mit. Gelöscht zählt darum ein Image, das danach fehlt. Ein Fehler ist ein Image, das danach noch einen Namen von `IMAGE` trägt.
Ein Fehler ist nur eine Warnung. `IMAGES_AUFRAEUMEN=0` schaltet den Schritt ab.
Ein Rollback auf einen älteren Digest zieht ihn bei Bedarf neu aus GHCR.
Laufen Staging und Production auf derselben Box mit demselben `IMAGE`, sieht jeder Lauf nur die Release-Einträge seines eigenen Stacks. Das vorige Image des anderen Stacks kann dann verschwinden. Sein Rollback zieht es neu aus GHCR. Das scheitert nur, wenn GHCR das Image schon gelöscht hat.

## Zustand auf der Box

```
<STACK>/                          Compose-Ordner: docker-compose.yml und env-Dateien pflegt das Repo von Hand
<STACK>/.env                      die Zeile <DIGEST_VAR>=sha256:… schreibt nur die Bibliothek
<STACK>/.deploy/lock/             Sperre je Stack. Ein Stack mit mehreren Images hat eine Sperre.
<STACK>/.deploy/log/              Logs von Umschalten und Rollback
<STACK>/.deploy/lauf/<lauf-id>/   remote.sh, ziel.sh, deploy.conf eines Laufs, danach entfernt
<STACK>/.deploy/<name>/           <name> ist der letzte Teil von IMAGE
  releases/<id>                   Release-Eintrag
  aktuell, vorher                 Release-IDs
  umschalten                      offener Zustand, nur während Umschalten und Rollback
  backups/<id>/db.sql.gz, live    Dump von vor dem Deploy von <id>, live = Release, das damals lief
```

`backups/` und `backups/<id>/` haben 0700, `db.sql.gz` und `live` 0600. Die Bibliothek setzt die Rechte selbst, die umask der SSH-Sitzung gilt nicht.

Die Compose-Datei liest den Digest aus der `.env`:

```yaml
services:
  app:
    image: ghcr.io/example/app@${APP_DIGEST:?APP_DIGEST fehlt in .env}
```

## Schlüssel in `deploy.conf`

Die Datei ist ein Bash-Fragment. Werte mit Leerzeichen oder `$` stehen in einfachen Anführungszeichen.
Pflicht sind `PROFIL`, `IMAGE`, `DIGEST_VAR` und `<UMGEBUNG>_ZIEL`, `<UMGEBUNG>_STACK`, `<UMGEBUNG>_URL` für die Umgebung des Laufs.

| Schlüssel                           | Standard         | Bedeutung                                                                                                                                                                  |
| ----------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROFIL`                            | `verzeichnis`    | `image` wählt dieses Profil. `bin/deploy` liest den Schlüssel.                                                                                                             |
| `QUALITY_LOCK_DIR`                  | `.`              | Ordner relativ zum Repo mit Lockfile und `vendor/` oder `node_modules/`. Nur `bin/deploy` liest den Schlüssel.                                                             |
| `IMAGE`                             | –                | Image in GHCR ohne Tag, z. B. `ghcr.io/standout-ch/<repo>`.                                                                                                                |
| `DIGEST_VAR`                        | –                | Variable in `<STACK>/.env`, die die Compose-Datei liest. Fehlt die Zeile, kommt sie ans Ende. Alle anderen Zeilen bleiben.                                                 |
| `STAGING_ZIEL`, `PRODUCTION_ZIEL`   | –                | SSH-Alias aus `~/.ssh/config` des Runners. `lokal` heisst: kein SSH, nur für Tests.                                                                                        |
| `STAGING_STACK`, `PRODUCTION_STACK` | –                | Absoluter Pfad des Compose-Ordners auf der Box.                                                                                                                            |
| `STAGING_URL`, `PRODUCTION_URL`     | –                | Öffentliche Adresse ohne `/` am Ende. Der Smoke-Test hängt die Pfade an.                                                                                                   |
| `COMPOSE_LOKAL`                     | leer             | Compose-Datei im Repo. Der Preflight vergleicht sie per md5 mit `<STACK>/docker-compose.yml`. Leer heisst: kein Vergleich.                                                 |
| `KEEP_RELEASES`                     | `5`              | Zahl der Release-Einträge, das laufende mitgezählt. Mindestens 2.                                                                                                          |
| `KEEP_BACKUPS`                      | `5`              | Zahl der DB-Backups.                                                                                                                                                       |
| `IMAGES_AUFRAEUMEN`                 | `1`              | `1` löscht nach dem Deploy alte Images von `IMAGE` auf der Box. `0` lässt sie liegen. Behalten: Images laufender oder gestoppter Container und die Digests in `releases/`. |
| `HEALTH_TIMEOUT`                    | `120`            | Sekunden, die der Health-Wait je Dienst auf `healthy` wartet.                                                                                                              |
| `HEALTH_INTERVALL`                  | `4`              | Sekunden zwischen zwei Abfragen im Health-Wait.                                                                                                                            |
| `PULL_PAUSE`                        | `10`             | Pause zwischen den drei Versuchen von `docker pull`: Versuch × `PULL_PAUSE` Sekunden.                                                                                      |
| `DOCKER_WARTEN_MAX`                 | `600`            | Sekunden, die die Box vor Pull, Start und Rollback auf fremde Docker-Läufe wartet. Danach Abbruch ohne Änderung. `0` schaltet das Warten ab.                               |
| `DOCKER_WARTEN_INTERVALL`           | `5`              | Sekunden zwischen zwei Abfragen beim Warten auf fremde Docker-Läufe.                                                                                                       |
| `DB_DUMP_CMD`                       | leer             | Schreibt den Dump nach stdout. Läuft im Stack-Ordner. Leer heisst: keine DB, kein Backup, kein `--with-db`.                                                                |
| `DB_DUMP_ENDE`                      | `Dump completed` | Text der letzten Inhaltszeile des Dumps. Postgres: `PostgreSQL database dump complete`. MySQL: `Dump completed`.                                                           |
| `DB_RESTORE_CMD`                    | leer             | Liest den Dump von stdin. Nötig für `rollback --with-db`.                                                                                                                  |
| `MIGRATIONS_CMD`                    | leer             | Gibt in der letzten Zeile die Zahl anstehender Migrationen aus. Sieht `DEPLOY_REF`. Leer heisst: unbekannt, also Dump. Scheitert er, bricht der Deploy ab.                 |
| `MIGRATE_CMD`                       | leer             | Migration nach `docker compose up -d`. Leer, wenn das Image beim Start selbst migriert (adboard).                                                                          |
| `QUIESCE_CMD`, `RESUME_CMD`         | leer             | Worker anhalten und wieder starten. Läuft bei Deploy und Rollback.                                                                                                         |
| `NACH_UP_CMD`                       | leer             | Läuft nach dem Health-Wait, z. B. ein Nachzieh-Sync. Ein Fehler ist nur eine Warnung.                                                                                      |
| `SMOKE_CHECKS`                      | leer             | `"METHODE PFAD CODE"`, getrennt durch `\|`, z. B. `"GET / 200\|GET /up 200"`. Leer heisst: kein Smoke-Test, nur eine Warnung.                                              |
| `TAG_ZIEL`                          | leer             | Ziel im Prod-Tag, z. B. `klarplan`. Nur `a-z`, `0-9` und `-`, sonst Abbruch vor dem Deploy. Leer heisst: Tag ohne Ziel.                                                    |

Alle Befehle laufen auf der Box im Stack-Ordner mit `bash -euo pipefail`. Die bash liest keine Startdateien: weder `~/.bashrc` noch `/etc/bash.bashrc` noch `BASH_ENV`.
Braucht ein Befehl etwas daraus, setzt er es selbst.
Sie sehen `DEPLOY_BASIS` (gleich dem Stack-Ordner), `DEPLOY_UMGEBUNG`, `DEPLOY_RELEASE` und `DEPLOY_REF` (`<IMAGE>@<digest>` des Image, das gerade startet).

## Umgebungsvariablen

| Variable                   | Bedeutung                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `DEPLOY_CONF`              | Konfiguration relativ zum Repo, Standard `deploy.conf`. Siehe «Ein Repo mit mehreren Images» in `deploy/image/README.md`. |
| `DEPLOY_NOTFALL`           | Grund für einen lokalen Lauf. Ohne den Grund laufen `deploy` und `rollback` nur auf dem Runner (`GITHUB_ACTIONS=true`).   |
| `QUALITY_DEPLOY_OVERRIDE`  | Notweg von deploy-check selbst: Das Gate darf mit Begründung rot sein.                                                    |
| `DEPLOY_SPERRE_BRECHEN`    | `1` übernimmt eine liegengebliebene Sperre sofort. Nur setzen, wenn sicher kein Lauf mehr läuft.                          |
| `DEPLOY_ZUSTAND_FREIGEBEN` | `1` gibt einen offenen Zustand nach Prüfung frei, siehe «Abbruch».                                                        |
| `QUALITY_DIR`              | Pfad zum quality-Paket. Sonst sucht `bin/deploy` in `vendor/` und `node_modules/` und lädt sonst von GitHub.              |
| `QUALITY`                  | Befehl für das Gate. Standard ist `bin/quality` des Pakets.                                                               |
| `DEPLOY_TS`                | fester Zeitstempel der Release-ID. Nur für Tests.                                                                         |
| `DEPLOY_MEMINFO`           | Datei statt `/proc/meminfo` für die Speicher-Prüfung. Nur für Tests.                                                      |

## Knopf in GitHub

`deploy/vorlagen/deploy.yml` gilt unverändert für beide Profile. Eingaben, Bestätigung und Notweg beschreibt `deploy/README.md`.
Der Runner braucht für dieses Profil kein Docker und keinen GHCR-Zugang. Die Box zieht das Image mit ihrem eigenen Lesezugang.
`bin/deploy` lädt die Bibliothek zur SHA im Lockfile. Kennt dieser quality-Stand das Profil `image` nicht, bricht `bin/deploy` mit dieser Meldung ab. Hebe dann quality an.

## Rollback

```
bin/deploy rollback production                       # voriger Digest
bin/deploy rollback production <release-id>          # Digest eines benannten Release
bin/deploy rollback production <release-id> --with-db
```

Der Rollback schreibt den Digest des Release in die `.env`, zieht ihn und startet die Dienste neu. Danach folgen Health-Wait, Digest-Prüfung und Smoke-Test.
Der Code-Rollback ist der Normalfall. Eine Migration muss darum mit dem Code des Vorstands verträglich sein.
`--with-db` warnt vorher und spielt den jüngsten Dump ein, der entstand, während `<release-id>` lief.
Nach einem Abbruch im Umschalten nimmt `rollback` ohne ID das alte Release aus dem offenen Zustand.
Bricht ein Rollback selbst ab, bleibt sein Ziel im offenen Zustand. Ein neuer `rollback` ohne ID nimmt wieder dieses Ziel.
`rollback <id> --with-db` geht auch, wenn `<id>` schon läuft. So spielt er nach einem Auto-Rollback den Dump von vor dem roten Deploy ein.

## Abbruch

| Abbruch in                                   | Zustand                                                                       | Was tun                                                                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Preflight, Gate, Artefakt, Stage, Backup     | Container unverändert; neues Image liegt evtl. auf der Box                    | Ursache beheben, neu deployen.                                                              |
| Umschalten rot (Health, Digest, compose)     | Auto-Rollback auf den vorigen Digest, Exit 1                                  | Ursache beheben. Logs: `docker compose logs --tail 50 <dienst>`.                            |
| Smoke-Test rot                               | Auto-Rollback auf den vorigen Digest, Exit 1                                  | Ursache beheben. Beim ersten Deploy gibt es nur den Stand `<ts>-vorher`.                    |
| SSH-Verbindung im Umschalten weg (Code 255)  | offen: Das Umschalten läuft auf der Box vielleicht weiter. Die Sperre bleibt. | `status` und Log in `.deploy/log/` prüfen. Danach `rollback` mit `DEPLOY_SPERRE_BRECHEN=1`. |
| Sperre liegt                                 | zweiter Lauf bricht ab                                                        | warten. Lief der erste Lauf sicher nicht mehr: `DEPLOY_SPERRE_BRECHEN=1`.                   |
| Fremder Docker-Lauf über `DOCKER_WARTEN_MAX` | Container unverändert, Release-Eintrag verworfen, kein Auto-Rollback          | Den fremden Lauf abwarten oder prüfen, neu deployen.                                        |

### Fremde Docker-Läufe

Auf einer Box laufen oft mehrere Stacks. Parallele `docker pull` lösen dort einen containerd-Race aus.
Die Sperre `.deploy/lock` gilt nur je Stack. Der Deploy-Runner nimmt einen Deploy und einen Rollback gleichzeitig.
Rollbacks laufen auf einem eigenen Runner (Label `deploy-rollback`). Ein Rollback kann darum parallel zu einem Deploy auf derselben Box laufen.
Cron, Handläufe und Skripte anderer Stacks sieht der Runner nicht.
Vor `artefakt`, `stage`, `umschalten` und `rollback` sucht die Box darum mit `pgrep` fremde Docker-Läufe.
Es zählen `docker pull`, `docker build` sowie `docker compose pull`, `build`, `up` und `create`.
`docker compose exec` (z. B. `pg_dump`), `logs` und `ps` zählen nicht.
Die Box wartet höchstens `DOCKER_WARTEN_MAX` Sekunden. Danach bricht sie ohne Änderung ab.
Vor dem Umschalten endet die Box dann mit Code 3. Die Runner-Seite macht keinen Auto-Rollback.

Ein offener Zustand blockiert den nächsten `deploy`. Eine Migration bleibt nach jedem Auto-Rollback in der DB. Die Meldung sagt das.
Das Umschalten läuft auf der Box mit `trap '' HUP PIPE` und schreibt zuerst in eine Logdatei. Ein Ende der SSH-Verbindung bricht es nicht ab.

## Sicherheit

- Die Bibliothek nutzt nur den SSH-Alias. Host-Key-Prüfung und Schlüssel regelt `~/.ssh/config` des Runners.
- Kein `ssh -t`, keine Rückfrage über SSH, kein `ssh-keyscan`.
- Die Box prüft Digest und Label revision. Ein Tag allein entscheidet nie, was läuft.
- quality ist öffentlich. Hosts, Logins, IPs und Pfade der Ziele stehen nur in `deploy.conf` des jeweiligen Repos. Ein Wächter-Test prüft `deploy/` darauf.

## Ein Repo mit mehreren Images

Ein Monorepo baut mehrere Images, z. B. `servers/<name>/Dockerfile` → `ghcr.io/<org>/<name>`. Alle laufen im selben Stack.
Das Repo hält dann eine Konfiguration je Image, z. B. `deploy/<name>.conf`. Jede Datei hat ihr eigenes `IMAGE`, `DIGEST_VAR`, `SMOKE_CHECKS` und ihre Hooks.
`DEPLOY_CONF` wählt die Datei für einen Lauf:

```
DEPLOY_CONF=deploy/gads-mcp.conf bin/deploy check staging
```

- `DEPLOY_CONF` ist ein Pfad relativ zum Repo. Ein absoluter Pfad, ein Segment `..` oder eine fehlende Datei enden mit Exit 2. Leer oder `deploy.conf` heisst: Standard.
- `bin/deploy` liest `PROFIL` aus dieser Datei. Die Box bekommt sie als `deploy.conf` in das Lauf-Verzeichnis.
- Der Zustand ist je Image getrennt: `<STACK>/.deploy/<name>/`. Deploy und Rollback eines Image ändern nur seine Zeile in der `.env` und nur seine Dienste.
- Die Sperre gilt je Stack. Zwei Images im selben Stack deployen nacheinander, nie gleichzeitig.
- Der Prod-Tag nennt das Image: `deploy/production/<name>/<id>`.
- Geht dasselbe Image auf mehrere Boxen, nennt `TAG_ZIEL` die Box im Tag: `deploy/production/<ziel>/<name>/<id>`. Ohne `TAG_ZIEL` bleibt der Tag wie oben.
- Ohne `DEPLOY_CONF` gilt `deploy.conf` wie bisher. Repos mit einem Image ändern nichts.

### Knopf

Der Knopf bekommt eine Eingabe für das Image. Ergänze in der Kopie von `deploy/vorlagen/deploy.yml` die Eingabe `server`:

```yaml
on:
  workflow_dispatch:
    inputs:
      server:
        description: 'Server'
        type: choice
        options: [gads-mcp, meta-mcp]
        required: true
```

Setz im Schritt `bin/deploy` zusätzlich `DEPLOY_CONF`:

```yaml
- name: bin/deploy
  env:
    DEPLOY_CONF: deploy/${{ inputs.server }}.conf
```

Dateiname, Auslöser und Ref bleiben gleich. Der Job-Start-Hook des Deploy-Runners prüft nur diese drei und lässt den Workflow darum zu.
`concurrency` der Vorlage gilt je Umgebung. Zwei Server warten so aufeinander. Das passt zur Sperre je Stack.
`bin/deploy` prüft den Pfad selbst. Eine Eingabe mit `..` bricht ab, bevor die Bibliothek lädt.

### Pflicht-Checks einer Matrix

Baut ein Workflow alle Images als Matrix, heisst jeder Job bei GitHub `<job> (<wert>)`, z. B. `build (gads-mcp)`.
`quality deploy-check` vergleicht Namen exakt. In `deploy.required_checks` gehört darum der volle Name, je Image ein Eintrag:

```yaml
deploy:
  required_checks:
    - build (gads-mcp)
    - build (meta-mcp)
```

Das Gate beurteilt den Commit, nicht das Image. Ein roter Build eines Image sperrt darum den Deploy aller Images aus diesem Commit.
Baut der Workflow nur geänderte Images (Pfadfilter), fehlt der Check der übrigen. `deploy-check` meldet ihn dann als «fehlt» und blockiert.
Für diesen Fall gehört ein Sammel-Job in den Workflow, z. B. `build-ok` mit `needs: build`. Nur `build-ok` steht dann in `deploy.required_checks`.

## Ein Repo umstellen

1. Kopiere `deploy/vorlagen/bin-deploy` nach `bin/deploy` und mach die Datei ausführbar.
2. Kopiere `deploy/vorlagen/deploy-image.conf` nach `deploy.conf` und setze die Werte des Repos.
3. Kopiere `deploy/vorlagen/deploy.yml` und `deploy/vorlagen/build-image.yml` nach `.github/workflows/`. Trag den Job `build` in `deploy.required_checks` ein.
4. Stell die Compose-Datei auf `image: <IMAGE>@${<DIGEST_VAR>:?…}` um. Gleiche sie auf der Box ab.
5. Prüfe mit `bin/deploy check staging` und `bin/deploy deploy staging --dry-run`.
6. Schreib `DEPLOYMENT.md` nach dem Muster von `mautic.standout.ch`.

## Tests

`lib/deploy-image.test.mjs` und `lib/deploy-vorlagen.test.mjs` laufen mit `npm test`.
Sie deployen gegen einen lokalen Stack-Ordner (`ZIEL=lokal`) mit einem Fake-docker (`lib/deploy-test-docker.sh`). Hosts heissen `*.example.test` oder `localhost`.
