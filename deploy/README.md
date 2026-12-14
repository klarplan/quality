# Deploy-Bibliothek, Profil «Verzeichnis»

Die Bibliothek deployt ein Repo nach dem Deploy-Standard der Standout-Repos.
Das Profil «Verzeichnis» gilt für Sites und Apps ohne Docker: Laravel, Craft CMS und Mautic auf Shared Hosting oder einem VPS.
Den Standard beschreibt `doc/deploy-standard.md` im Repo agent-desk. Den Deploy-Runner beschreibt `doc/deploy-runner.md`.
Das Profil «Image» für Docker-Compose-Stacks beschreibt `deploy/image/README.md`.
`bin/deploy` liest das Profil aus `PROFIL` in `deploy.conf`. Fehlt der Schlüssel, gilt `verzeichnis`.
Teile, die beide Profile brauchen, liegen in `deploy/gemeinsam/`: `lokal.sh` für den Runner, `ziel.sh` für das Ziel.

Ein Repo liefert nur drei Dateien. Die Logik steht hier im quality-Paket.

| Datei im Repo                  | Vorlage                       | Inhalt                                                 |
| ------------------------------ | ----------------------------- | ------------------------------------------------------ |
| `bin/deploy`                   | `deploy/vorlagen/bin-deploy`  | dünner Einstieg, findet oder lädt die Bibliothek       |
| `deploy.conf`                  | `deploy/vorlagen/deploy.conf` | Ziel, Pfade, Befehle, Smoke-Checks. Keine Geheimnisse. |
| `.github/workflows/deploy.yml` | `deploy/vorlagen/deploy.yml`  | Knopf in GitHub, ruft nur `bin/deploy` auf             |

## Befehle

```
bin/deploy check    <staging|production>                          # Preflight und Gate, ändert keine Instanz
bin/deploy deploy   <staging|production> [--dry-run]
bin/deploy rollback <staging|production> [<release-id>] [--with-db]
bin/deploy status   <staging|production>                          # laufendes Release, Releases, Backups
```

Exit-Code 0 heisst Erfolg, 1 heisst Fehler, 2 heisst falscher Aufruf.
`--dry-run` baut das Artefakt und zeigt den Unterschied zur laufenden Instanz. Er ändert nichts auf dem Ziel.

## Die neun Stufen von `deploy`

1. **Preflight:** Der Arbeitsbaum ist sauber. `HEAD` ist `origin/main` oder ein Tag auf origin. Auf dem Ziel prüft der Preflight Werkzeuge, Platz und offenen Zustand.
2. **Gate:** `quality deploy-check HEAD --wait 900`. Ohne `gh` fragt deploy-check die GitHub-API mit `curl` und `GH_TOKEN` unter `GITHUB_API_URL` (Standard `https://api.github.com`).
3. **Build:** `git archive` des geprüften Commits in ein Temp-Verzeichnis, dann `BUILD_LOKAL`. Der Arbeitsbaum geht nie mit. Dazu kommt das `RELEASE`-Manifest. Mit `QUELLE` exportiert der Build nur diesen Unterordner. Er ist dann die Wurzel des Release.
4. **Backup:** `DB_DUMP_CMD` schreibt nach `backups/<id>/db.sql.gz`. Scheitert der Dump oder fehlt `DB_DUMP_ENDE` in der letzten Inhaltszeile, bricht der Deploy ab. Die Prüfung liest die letzten Zeilen beim Schreiben mit und entpackt den Dump nicht ein zweites Mal. Mit `BACKUP_NUR_BEI_MIGRATION=1` läuft die Stufe erst nach der Prüfung, siehe «Backup nur vor einer Migration».
5. **Stage:** rsync mit `--link-dest` auf die laufende Instanz nach `releases/<id>/`. Danach `SHARED_PATHS`, `COPY_PATHS` und `BUILD_ZIEL`.
6. **Prüfung:** `RELEASE` passt zur ID, `VERIFY_CMD` ist grün, `MIGRATIONS_CMD` zeigt anstehende Migrationen. Ist `MIGRATIONS_CMD` rot oder fehlt die Zahl, bricht der Deploy ab.
7. **Umschalten:** `MIGRATIONS_CMD` zählt nochmals, rot bricht vor `QUIESCE_CMD` ab. Dann `QUIESCE_CMD`, Wartungsmodus nur bei anstehender Migration, Tausch, `MIGRATE_CMD`, `CACHE_CMD`, Wartung aus, `RESUME_CMD`. Danach räumt der Lauf alte Releases nach `KEEP_RELEASES` auf. Scheitert das Löschen, gibt es nur eine Warnung, siehe «Alte Releases löschen».
8. **Smoke-Test:** `SMOKE_CHECKS` gegen die URL der Umgebung. Bei Rot schaltet der Lauf auf das vorige Release zurück und endet mit Exit 1. Die Migration bleibt. Die Meldung sagt das, wenn `MIGRATE_CMD` gesetzt ist. Danach zeigt «voriges Release» wieder auf den Stand vor dem roten Deploy.
9. **Protokoll:** Das `RELEASE`-Manifest liegt im Release. Jeder Prod-Deploy setzt den Git-Tag `deploy/production/<id>` und pusht ihn.

### Backup nur vor einer Migration

Mit `BACKUP_NUR_BEI_MIGRATION=1` zieht der Deploy das Backup erst nach der Prüfung (Stufe 6) und vor dem Umschalten.
Meldet `MIGRATIONS_CMD` im Stage 0, entfällt das Backup. Das Log sagt «keine anstehende Migration, kein Backup».
Ein Backup braucht so viel Zeit wie der Dump. Bei mautic_birlingo sind das rund 400 s je Deploy (Messung 01.12.2026).

- `MIGRATIONS_CMD` ist Pflicht. Fehlt er, bricht der Preflight ab.
- Scheitert `MIGRATIONS_CMD` oder gibt er keine Zahl aus, bricht der Deploy ab. Die laufende Instanz bleibt unverändert.
- Bis zum Umschalten ändert der Deploy weder die laufende Instanz noch die DB. Das gilt nur, wenn `BUILD_ZIEL` und `VERIFY_CMD` die DB nicht schreiben.
- Setz den Schlüssel nur, wenn `MIGRATIONS_CMD` die echte Zahl meldet. Meldet er immer 0, zieht der Deploy nie mehr einen Dump. Darum ist das Verhalten ein Schlüssel und kein Standard.
- `rollback --with-db` findet für ein Release ohne Backup keinen Dump. Die DB passt dann ohne Restore. Einen älteren Stand liefert nur das Backup ausserhalb des Deploys.

Die Liste je Repo steht in `docs/backup-nur-bei-migration-repos.md`.

Die Release-ID hat die Form `<JJJJMMTT-hhmmss>-<sha7>`, die Zeit in UTC.
Läuft beim ersten Deploy (`mv`) schon eine Instanz ohne `RELEASE`-Manifest, heisst sie danach `<JJJJMMTT-hhmmss>-vorher`. Sie fällt wie jedes Release unter `KEEP_RELEASES`.
Das `RELEASE`-Manifest hat die Zeilen `release`, `commit`, `umgebung`, `zeit`, `ausloeser` und `gate`.

### Build: gemischt

René hat am 30.11.2026 entschieden: Der Build läuft gemischt.
Der Deploy-Runner hat Node (über `actions/setup-node`), aber kein PHP, kein composer und kein sudo.
Die Node-Version steht in `.nvmrc` des Repos. Ohne `.nvmrc` nimmt `deploy.yml` Node 24.

- `BUILD_LOKAL` läuft auf dem Runner im Export von `git archive`. Typisch: `npm ci && npm run build`.
- `BUILD_ZIEL` läuft auf dem Ziel im Stage-Verzeichnis. Typisch: `composer install --no-dev`.

Staging und Prod bekommen dieselben Quellen. `vendor/` entsteht aber je Ziel neu aus `composer.lock`.
`BUILD_ZIEL` darf Dateien aus dem Artefakt nicht an Ort und Stelle ändern. Unveränderte Dateien sind Hardlinks auf die laufende Instanz. Eine Änderung träfe beide.
Dasselbe gilt für die App selbst: Schreibt sie in eine Datei aus dem Artefakt, ändert sie auch die älteren Releases. Was die App schreibt, gehört nach `SHARED_PATHS`.
`composer install` schreibt nur unter `vendor/`. `vendor/` kommt nicht aus `git archive` und ist darum nie verlinkt.

## Verzeichnisse auf dem Ziel

```
<BASIS>/
  releases/<id>/              Releases (symlink: alle, mv: alle ausser dem laufenden)
  current -> releases/<id>    nur UMSCHALTEN=symlink
  shared/                     Ziel der SHARED_PATHS, bleibt über alle Releases
  backups/<id>/db.sql.gz      Dump von vor dem Deploy von <id>
  .deploy/                    Zustand (umschalten, vorher), Sperre (lock/), Logs (log/)
  .deploy/lauf/<lauf-id>/     remote.sh und deploy.conf eines Laufs, danach entfernt
<UMGEBUNG>_LIVE               nur UMSCHALTEN=mv: fester Pfad der laufenden Instanz
```

`<BASIS>` muss auf dem Ziel bestehen. Bei `UMSCHALTEN=symlink` braucht das Ziel ein `mv` mit `-T` (GNU) oder `-h` (BSD). BusyBox-`mv` hat beides nicht. Der Deploy bricht dann vor dem Tausch ab. Bei `UMSCHALTEN=mv` muss `<UMGEBUNG>_LIVE` auf demselben Dateisystem liegen wie `<BASIS>`. Sonst wäre `mv` kein Tausch, sondern eine Kopie.

Die Rechte setzt die Bibliothek selbst. Die umask der SSH-Sitzung gilt nicht, Ubuntu hat 0002.

| Ordner                 | Rechte                                | Grund                                                  |
| ---------------------- | ------------------------------------- | ------------------------------------------------------ |
| `backups/`, `<id>/`    | 0700, Dumps 0600                      | Der Dump enthält alle Kundendaten.                     |
| `.deploy/`             | 0700                                  | Zustand und Logs liest nur der Deploy-Benutzer.        |
| `releases/`, `shared/` | ohne Schreibrecht für Gruppe und Welt | Der Webserver liest, nur der Deploy-Benutzer schreibt. |

Jeder Deploy zieht diese Rechte nach, auch auf bestehenden Ordnern. Das Setgid-Bit bleibt stehen. Die Rechte im Release und in `shared/` darunter setzt das Repo, z. B. mit `BUILD_ZIEL`. Ein Geheimnis in `shared/` (z. B. `.my.cnf`) braucht darum einen eigenen Modus 0600.

## Schlüssel in `deploy.conf`

Die Datei ist ein Bash-Fragment. Werte mit Leerzeichen oder `$` stehen in einfachen Anführungszeichen.
Pflicht sind `<UMGEBUNG>_ZIEL`, `<UMGEBUNG>_BASIS` und `<UMGEBUNG>_URL` für die Umgebung des Laufs. Bei `UMSCHALTEN=mv` kommt `<UMGEBUNG>_LIVE` dazu.

| Schlüssel                                   | Standard         | Bedeutung                                                                                                                                                                                                                                                   |
| ------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UMSCHALTEN`                                | `symlink`        | `symlink` (VPS): `<BASIS>/current` zeigt atomar auf das Release. `mv` (Shared Hosting): Das Release wird an `<UMGEBUNG>_LIVE` verschoben.                                                                                                                   |
| `STAGING_ZIEL`, `PRODUCTION_ZIEL`           | –                | SSH-Alias aus `~/.ssh/config` des Runners, z. B. ein Alias je Hoster. `lokal` heisst: kein SSH, nur für Tests.                                                                                                                                              |
| `STAGING_BASIS`, `PRODUCTION_BASIS`         | –                | Absoluter Pfad auf dem Ziel. Darunter liegen `releases/`, `shared/`, `backups/` und `.deploy/`.                                                                                                                                                             |
| `STAGING_URL`, `PRODUCTION_URL`             | –                | Öffentliche Adresse ohne `/` am Ende. Der Smoke-Test hängt die Pfade an.                                                                                                                                                                                    |
| `STAGING_LIVE`, `PRODUCTION_LIVE`           | –                | Nur bei `UMSCHALTEN=mv`: absoluter Pfad der laufenden Instanz, z. B. der Ordner unter dem Webroot.                                                                                                                                                          |
| `QUELLE`                                    | leer             | Unterordner als Wurzel des Release, z. B. `app`. Leer heisst: das ganze Repo. Fehlt der Ordner im Commit, bricht der Preflight ab. `BUILD_LOKAL` und alle Pfade relativ zum Release gelten ab diesem Ordner.                                                |
| `QUALITY_LOCK_DIR`                          | `.`              | Ordner relativ zum Repo mit Lockfile und `vendor/` oder `node_modules/`. Nur `bin/deploy` liest den Schlüssel.                                                                                                                                              |
| `KEEP_RELEASES`                             | `5`              | Zahl der Releases auf dem Ziel, das laufende mitgezählt. Mindestens 2.                                                                                                                                                                                      |
| `KEEP_BACKUPS`                              | `5`              | Zahl der DB-Backups auf dem Ziel.                                                                                                                                                                                                                           |
| `BUILD_LOKAL`                               | leer             | Befehl auf dem Runner im Export von `git archive`.                                                                                                                                                                                                          |
| `BUILD_ZIEL`                                | leer             | Befehl auf dem Ziel im Stage-Verzeichnis.                                                                                                                                                                                                                   |
| `SHARED_PATHS`                              | leer             | Pfade relativ zum Release, getrennt durch Leerzeichen. Jeder Pfad wird ein Symlink nach `<BASIS>/shared/`. Ein `/` am Ende heisst Verzeichnis, sonst Datei. Beim ersten Mal kopiert der Deploy den Inhalt aus der laufenden Instanz, sonst aus dem Release. |
| `COPY_PATHS`                                | leer             | Pfade, die der Deploy aus der laufenden Instanz ins Release kopiert. Für Dateien, die auf dem Server gepflegt werden, wie `config/local.php` bei Mautic.                                                                                                    |
| `RSYNC_EXCLUDES`                            | leer             | Muster für `rsync --exclude`, getrennt durch Leerzeichen.                                                                                                                                                                                                   |
| `DB_DUMP_CMD`                               | leer             | Schreibt den Dump nach stdout. Leer heisst: keine DB, kein Backup, kein `--with-db`.                                                                                                                                                                        |
| `DB_DUMP_ENDE`                              | `Dump completed` | Text, den die letzte Inhaltszeile des Dumps enthalten muss. Leerzeilen, `--` und `\unrestrict …` am Ende zählen nicht. `mysqldump` schreibt `-- Dump completed on …`.                                                                                       |
| `DB_RESTORE_CMD`                            | leer             | Liest den Dump von stdin. Nötig für `rollback --with-db`.                                                                                                                                                                                                   |
| `VERIFY_CMD`                                | leer             | Prüft den Stage, z. B. ob die App bootet. Rot bricht ab, die laufende Instanz bleibt.                                                                                                                                                                       |
| `MIGRATIONS_CMD`                            | leer             | Gibt in der letzten Zeile die Zahl anstehender Migrationen aus. Grösser 0 schaltet den Wartungsmodus ein. Rot oder ohne Zahl bricht den Deploy vor dem Tausch ab.                                                                                           |
| `BACKUP_NUR_BEI_MIGRATION`                  | leer             | `1`: Backup erst nach der Prüfung und nur bei anstehender Migration. Braucht `MIGRATIONS_CMD`. Siehe «Backup nur vor einer Migration».                                                                                                                      |
| `MIGRATE_CMD`                               | leer             | Migration in der neuen Instanz nach dem Tausch. Rot lässt den Wartungsmodus an und endet mit Exit 1.                                                                                                                                                        |
| `CACHE_CMD`                                 | leer             | Cache leeren und aufbauen nach der Migration.                                                                                                                                                                                                               |
| `MAINTENANCE_ON_CMD`, `MAINTENANCE_OFF_CMD` | leer             | Wartungsmodus an und aus. Läuft bei anstehender Migration und bei `rollback --with-db`. Siehe «Wartungsmodus».                                                                                                                                              |
| `QUIESCE_CMD`, `RESUME_CMD`                 | leer             | Crons und Worker anhalten und wieder starten. Läuft bei Deploy und Rollback.                                                                                                                                                                                |
| `RELEASE_LOESCHEN_CMD`                      | leer             | Löscht ein altes Release, wenn `rm -rf` scheitert. Läuft in `releases/`, `DEPLOY_RELEASE` nennt das Release. Siehe «Alte Releases löschen».                                                                                                                 |
| `SMOKE_CHECKS`                              | leer             | `"METHODE PFAD CODE"`, getrennt durch `\|`, z. B. `"GET / 200\|GET /login 200"`. Leer heisst: kein Smoke-Test, nur eine Warnung.                                                                                                                            |

Mit `QUELLE` bleibt `deploy.conf` in der Repo-Wurzel. `export-ignore` wirkt dann nur aus einer `.gitattributes` im Unterordner, nicht aus der in der Repo-Wurzel.
Alle Befehle (`*_CMD`, `BUILD_ZIEL`) laufen mit `bash -euo pipefail`. Die bash liest keine Startdateien: weder `~/.bashrc` noch `/etc/bash.bashrc` noch `BASH_ENV`.
Braucht ein Befehl etwas daraus, setzt er es selbst.
Auf dem Ziel sehen sie die Variablen `DEPLOY_BASIS`, `DEPLOY_UMGEBUNG` und `DEPLOY_RELEASE`.
`*_CMD` ausser `VERIFY_CMD` und `MIGRATIONS_CMD` laufen in der laufenden Instanz. `DB_DUMP_CMD` läuft dort auch, beim ersten Deploy in `<BASIS>`.

### Alte Releases löschen

Nach dem Umschalten löscht der Deploy die Releases über `KEEP_RELEASES` mit `rm -rf` als SSH-Benutzer.
Die App legt zur Laufzeit oft Ordner mit eigenen Rechten im Release an, z. B. `www-data` mit 0755 unter `var/cache/`.
Solche Ordner kann der SSH-Benutzer nicht leeren. Ein ACL-Eintrag hilft nicht, wenn die App die Maske auf `r-x` setzt.

- Scheitert `rm -rf`, läuft `RELEASE_LOESCHEN_CMD` im Ordner `releases/`. `DEPLOY_RELEASE` nennt das Release.
- Danach löscht `rm -rf` den Rest.
- Bleibt etwas liegen, meldet der Deploy eine Warnung. Smoke-Test und Tag laufen weiter, der Lauf bleibt grün.
- Der nächste Deploy versucht das Löschen wieder.
- Ohne `RELEASE_LOESCHEN_CMD` bleibt das Release liegen. Die Warnung nennt den Schlüssel.

Beispiel mit sudo: `RELEASE_LOESCHEN_CMD='sudo -n rm -rf -- "$DEPLOY_BASIS/releases/$DEPLOY_RELEASE"'`.
Erlaube dafür in sudoers nur diesen Befehl. Ohne sudo geht es als App-Benutzer, z. B. `sudo -n -u www-data rm -rf -- "$DEPLOY_RELEASE/var/cache"`. Den Rest löscht dann der Deploy.

### Wartungsmodus

Deploy und `rollback --with-db` schalten den Wartungsmodus gleich:

- `MAINTENANCE_ON_CMD` läuft vor dem Tausch in der alten Instanz. `DEPLOY_RELEASE` nennt das Ziel: beim Deploy das neue Release, beim Rollback das Release, auf das er zurückgeht.
- `MAINTENANCE_OFF_CMD` läuft nach dem Tausch in der Ziel-Instanz, nach `MIGRATE_CMD` bzw. nach dem Restore und nach `CACHE_CMD`.
- Liegt der Marker in der Instanz, muss `MAINTENANCE_ON_CMD` ihn darum auch in `$DEPLOY_BASIS/releases/$DEPLOY_RELEASE` anlegen. Vor dem Tausch liegt das Ziel dort, bei `mv` und bei `symlink`.
- Ein roter `MAINTENANCE_ON_CMD` bricht vor dem Tausch ab. `RESUME_CMD` läuft, kein Zustand bleibt offen.
- Ein roter `MIGRATE_CMD` oder ein roter Restore lässt den Wartungsmodus an. `MAINTENANCE_OFF_CMD` läuft dann nicht.
- `MAINTENANCE_OFF_CMD` läuft nur in der Ziel-Instanz. Ein Marker in der alten Instanz bleibt dort liegen. Ein späterer Rollback auf diese Instanz zeigt sonst die Wartungsseite. Entferne den Marker darum in allen Releases, in `MAINTENANCE_OFF_CMD` oder in `RESUME_CMD`.
- Ein Rollback ohne `--with-db` schaltet keinen Wartungsmodus.
- Läuft das Ziel schon, gibt es keinen Tausch. `MAINTENANCE_ON_CMD` läuft dann in der Ziel-Instanz selbst, `DEPLOY_RELEASE` nennt sie. Bei `mv` fehlt `releases/$DEPLOY_RELEASE`. Der Befehl muss darum auch im Arbeitsverzeichnis wirken und einen fehlenden Ordner überspringen.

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

## Knopf in GitHub

`deploy/vorlagen/deploy.yml` gehört unverändert nach `.github/workflows/deploy.yml`.
Der Job-Start-Hook des Runners lässt nur diesen Dateinamen zu, nur `workflow_dispatch` und nur `refs/heads/main`.
`rollback` läuft auf einem eigenen Runner mit Label `deploy-rollback`. Er wartet so nicht hinter Deploys anderer Repos.
Dieser Runner weist jede andere Aktion ab. Alle anderen Aktionen laufen auf dem Runner mit Label `deploy`.

Die Eingaben sind `umgebung`, `aktion`, `release`, `mit_db` und `bestaetigung`.
`deploy` und `rollback` auf production brauchen `bestaetigung` = `production`.
`mit_db` gilt nur für `rollback` und braucht `bestaetigung` = `<umgebung>-mit-db`. Diese Eingabe ist die Warnung: Alle Daten seit dem Deploy gehen verloren.
Die Board-Regel bleibt: René gibt jeden Prod-Deploy frei.

Auf dem Runner fehlen `vendor/` und `node_modules/`. `bin/deploy` liest darum die SHA von `standout/quality` aus dem Lockfile.
`jq` liest `composer.lock` und `package-lock.json`, `sed` liest `pnpm-lock.yaml`. Es gilt das erste Lockfile mit einer SHA, in dieser Reihenfolge.
Danach lädt es `https://github.com/klarplan/quality/archive/<sha>.tar.gz`. Ein Branch-Name im Lockfile gilt nicht.
Liegen Lockfile und `vendor/` oder `node_modules/` in einem Unterordner, nennt `QUALITY_LOCK_DIR` den Ordner, z. B. `QUALITY_LOCK_DIR=ads-cockpit/backend`.

Ein Repo mit mehreren Images hält eine Konfiguration je Image. Die Umgebungsvariable `DEPLOY_CONF` wählt sie, z. B. `DEPLOY_CONF: deploy/${{ inputs.server }}.conf` im Schritt `bin/deploy`.
Das Beispiel mit der Eingabe `server` und die Pflicht-Checks einer Build-Matrix beschreibt «Ein Repo mit mehreren Images» in `deploy/image/README.md`.

## Notweg

Fällt GitHub oder der Runner aus, läuft `bin/deploy` lokal vom mini:

```
DEPLOY_NOTFALL="GitHub-Ausfall, Hotfix Login" bin/deploy deploy production
```

Das Gate läuft auch im Notweg. Der Grund steht im `RELEASE`-Manifest unter `ausloeser`.
Der lokale Rechner braucht dafür die SSH-Aliase aus `deploy.conf` in seiner eigenen `~/.ssh/config`.

## Rollback

```
bin/deploy rollback production                       # voriges Release, nur Code
bin/deploy rollback production <release-id>          # benanntes Release
bin/deploy rollback production <release-id> --with-db
```

Der Code-Rollback ist der Normalfall. Eine Migration muss darum mit dem Code des Vorstands verträglich sein.
`--with-db` warnt vorher und spielt den jüngsten Dump ein, der entstand, während `<release-id>` lief. Das ist der Stand direkt vor dem Deploy, der `<release-id>` abgelöst hat.
Fehlt dieser Dump, nennt die Meldung den häufigsten Grund: Der Deploy danach hatte keine anstehende Migration und zog kein Backup.
Mit `--with-db` läuft der Rollback so: `QUIESCE_CMD`, `MAINTENANCE_ON_CMD`, Tausch, `DB_RESTORE_CMD`, `CACHE_CMD`, `MAINTENANCE_OFF_CMD`, `RESUME_CMD`.
Während des Restore beantwortet so kein Code Anfragen auf einer halb eingespielten DB. Ohne `MAINTENANCE_ON_CMD` fehlt dieser Schutz.
Mit `--with-db` darf das Ziel schon laufen. Der Lauf tauscht dann nicht: `QUIESCE_CMD`, `MAINTENANCE_ON_CMD`, `DB_RESTORE_CMD`, `CACHE_CMD`, `MAINTENANCE_OFF_CMD`, `RESUME_CMD`.
So geht ein roter Restore ein zweites Mal, und nach einem Auto-Rollback kommt der Dump von vor dem roten Deploy zurück.
`DB_RESTORE_CMD` muss dafür einen halb eingespielten Stand überschreiben, z. B. mit `DROP TABLE` im Dump.
Ohne `--with-db` bricht ein Rollback auf das laufende Release ab.
Ohne ID nimmt `rollback` das vorige Release. Nach einem Abbruch im Umschalten nimmt es das alte Release aus `.deploy/umschalten`.
Die Release-ID muss die Form `JJJJMMTT-hhmmss-<sha7>` haben. Ein Release ohne passendes `RELEASE`-Manifest ist kein Ziel für den Rollback.
`status` zeigt die Release-IDs.

## Abbruch

Ein Lauf hält eine Sperre in `.deploy/lock`. Ein zweiter Lauf auf dieselbe Umgebung bricht ab.
Eine Sperre älter als 2 Stunden gilt als verwaist. Der nächste Lauf übernimmt sie mit einer Warnung.
Bricht der Runner im Umschalten ab, bleibt die Sperre liegen. Ein Rollback geht dann sofort mit `DEPLOY_SPERRE_BRECHEN=1`.
`status` und `check` reparieren keinen Zustand, solange ein anderer Lauf die Sperre hält.
Scheitert ein Lauf vor dem Umschalten, entfernt er seinen Stage aus `releases/`.

Das Umschalten läuft auf dem Ziel in einem Prozess, der ein Ende der SSH-Verbindung übersteht (Neustart des Runners um 03:00).
Vor dem Tausch schreibt er `.deploy/umschalten`, danach löscht er die Datei.

| Abbruch in                                     | Zustand                                                             | Was tun                                                                                                                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preflight, Gate, Build, Backup, Stage, Prüfung | laufende Instanz unverändert, evtl. ein Stage in `releases/`        | Ursache beheben, neu deployen. Alte Stages räumt `KEEP_RELEASES` weg.                                                                                                                                |
| zwischen den zwei `mv` (Profil `mv`)           | `LIVE` fehlt                                                        | Der nächste Lauf (auch `status`) stellt das alte Release wieder her.                                                                                                                                 |
| Migration oder Cache                           | neue Instanz läuft, Wartungsmodus evtl. an, Zustand offen           | `bin/deploy rollback <umgebung> <alte-id>`, nach Migration mit `--with-db`.                                                                                                                          |
| Restore bei `rollback --with-db`               | Ziel-Instanz läuft, Wartungsmodus an (falls gesetzt), Zustand offen | Ursache beheben, dann `bin/deploy rollback <umgebung> <id> --with-db` wiederholen. Immer mit ID: Ohne ID nimmt `rollback` das Release aus dem Zustand, nach dem ersten roten Restore das verlassene. |
| Smoke-Test rot                                 | Auto-Rollback auf das vorige Release, Exit 1                        | Ursache beheben. Beim ersten Deploy gibt es kein voriges Release. Lief eine Migration, holt `bin/deploy rollback <umgebung> <vorige-id> --with-db` die DB von vor dem Deploy.                        |
| Sperre liegt                                   | zweiter Lauf bricht ab                                              | warten, bis der erste Lauf endet. Lief er sicher nicht mehr: `DEPLOY_SPERRE_BRECHEN=1`                                                                                                               |

Ein offener Zustand blockiert den nächsten `deploy`.
Der Ausweg ist `rollback` oder nach der Prüfung `DEPLOY_ZUSTAND_FREIGEBEN=1`.

## Sicherheit

- Die Bibliothek nutzt nur den SSH-Alias. Host-Key-Prüfung und Schlüssel regelt `~/.ssh/config` des Runners.
- Kein `ssh -t`, keine Rückfrage über SSH, kein `ssh-keyscan`. Die Schlüssel bei den Zielen haben `restrict`.
- quality ist öffentlich. Hosts, Logins, IPs und Pfade der Ziele stehen nur in `deploy.conf` des jeweiligen Repos. Ein Wächter-Test prüft `deploy/` darauf.
- Der Runner merkt sich nichts zwischen Läufen. Was die Bibliothek braucht, liegt auf dem Ziel.

## Ein Repo umstellen

1. Kopiere `deploy/vorlagen/bin-deploy` nach `bin/deploy` und mach die Datei ausführbar.
2. Kopiere `deploy/vorlagen/deploy.conf` und setze die Werte des Repos.
3. Kopiere `deploy/vorlagen/deploy.yml` nach `.github/workflows/deploy.yml`.
4. Leg `<BASIS>` auf dem Ziel an. Leg Geheimnisse wie `.env` oder `.my.cnf` in `<BASIS>/shared/` ab.
5. Prüfe mit `bin/deploy check staging` und `bin/deploy deploy staging --dry-run`.
6. Schreib `DEPLOYMENT.md` nach dem Muster von `mautic.standout.ch`.

## Tests

`lib/deploy-verzeichnis.test.mjs` und `lib/deploy-vorlagen.test.mjs` laufen mit `npm test`.
Sie deployen gegen ein lokales Zielverzeichnis (`ZIEL=lokal`) ohne SSH. Hosts heissen `*.example.test` oder `localhost`.
