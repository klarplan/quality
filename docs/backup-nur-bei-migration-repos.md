# BACKUP_NUR_BEI_MIGRATION: Liste je Repo

Stand: 01.12.2026, nur lesend erhoben.
Quellen: die Checkouts unter `~/projects`, `origin/main` der Repos, GitHub-Läufe und agent-desk `doc/deploy-standard.md`.

## Wann ein Repo den Schlüssel setzen darf

- `MIGRATIONS_CMD` meldet die echte Zahl offener Migrationen. Mindestens muss die Zahl genau dann grösser 0 sein, wenn die Migration etwas schreibt.
- Ein Fehler in `MIGRATIONS_CMD` darf nicht als 0 durchgehen.
- `BUILD_ZIEL` und `VERIFY_CMD` schreiben die DB nicht. Sie laufen mit dem Schlüssel vor dem Backup.

## Tabelle

| Repo                     | Profil / DB                              | `MIGRATIONS_CMD` echte Zahl?                                                                                | `BUILD_ZIEL` / `VERIFY_CMD` schreiben DB?  | Backup heute                                         | Urteil                                                 |
| ------------------------ | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------ |
| calcup                   | Verzeichnis / MariaDB (cyon)             | ja, aber `\|\| true` macht aus einem Fehler 0 (`deploy.conf:49`)                                            | nein / nein                                | ca. 1 s, 364 KB (Run 46449410601)                    | erst nach Härtung von `MIGRATIONS_CMD`. Nutzen ca. 1 s |
| standout.ch              | Verzeichnis / MySQL-kompatibel           | sinngemäss ja: zählt Bereiche, > 0 genau dann, wenn `craft up` schreibt. Bei Fehler 1 (`deploy.conf:70-72`) | nein / fast nein (Craft-Boot, siehe unten) | ca. 3 s, 8,3 MB (Run 46493763414)                    | ja. Nutzen ca. 3 s                                     |
| birlingo.de              | Verzeichnis / MySQL-kompatibel           | wie standout.ch (`deploy.conf:70-72`)                                                                       | nein / fast nein (wie standout.ch)         | ca. 3 s, 3 MB (Run 46514461597)                      | ja. Nutzen ca. 3 s                                     |
| mautic.standout.ch       | Verzeichnis / MySQL-kompatibel (cyon)    | ja: Doctrine-Zeile «New». Bei Fehler 1 (`deploy.conf:98-103`)                                               | nein / nein (nach Lesart der Befehle)      | ca. 2 s, 3,6 MB (Run 46497270946)                    | ja, mit Hinweis zu `plugins:reload`. Nutzen ca. 2 s    |
| mautic_birlingo          | Verzeichnis / MariaDB 10.11              | **nein**: meldet fest `echo 0` (`deploy.conf:113-116`)                                                      | nein / nein                                | 396 s (Messung), ca. 500 s, 872 MB (Run 46586530059) | **erst nach** Task «Migrationen über den Deploy-Knopf» |
| mautic-schaefershop      | Verzeichnis / MySQL oder MariaDB (offen) | **fehlt** (`deploy.conf:50`)                                                                                | – / nein                                   | ca. 1 s, 3 MB (Run 46515129815)                      | nein: Preflight bricht ab. Kein Nutzen                 |
| adboard                  | Image / Postgres                         | ja (`deploy.conf:51`)                                                                                       | im Profil Image nicht vorhanden            | ca. 30 s (`DEPLOYMENT.md:66`), bei 0 übersprungen    | schon eingebaut                                        |
| resplan                  | Image / MariaDB                          | ja (`deploy.conf:54`)                                                                                       | im Profil Image nicht vorhanden            | bei 0 übersprungen (Run 46588109631)                 | schon eingebaut                                        |
| mcp-servers (10 Dienste) | Image / keine DB                         | `echo 0`, richtig ohne DB                                                                                   | im Profil Image nicht vorhanden            | kein Dump                                            | nicht anwendbar                                        |
| 8 Connectoren            | Image / MySQL 8.4                        | ja (`origin/main:deploy.conf:43`)                                                                           | im Profil Image nicht vorhanden            | bei 0 übersprungen (ga4, Run 46539734444)            | schon eingebaut                                        |

## Hinweise je Repo

- **calcup:** `php85 artisan migrate:status --pending | grep -c Pending || true`. Fehlt die Migrationstabelle oder die DB-Verbindung, meldet der Befehl 0. Der Deploy zöge dann kein Backup. adboard und die Connectoren fangen den Fehler über `out="$(…)"` ab. Diese Form passt auch für calcup.
- **standout.ch, birlingo.de:** `craft help` und `craft exec` laden Craft. Ändert sich bei einem Plugin nur die Versionsnummer, schreibt Craft `plugins.version` in die DB (`vendor/craftcms/cms/src/services/Plugins.php`, ca. Zeile 258). Das ist ein kleiner Metadaten-Eintrag. Mit dem Schlüssel landet er schon im Dump. Ich halte das für unkritisch, geprüft ist es nicht.
- **mautic.standout.ch:** `CACHE_CMD` ruft `mautic:plugins:reload` auf. Das kann Schemaänderungen von Plugins ausführen. `doctrine:migrations:status` zählt sie nicht. Im Repo gibt es heute keine eigenen Plugin-Migrationen.
- **mautic_birlingo:** Das Repo ist das einzige mit langem Backup. Den Schlüssel darf es erst setzen, wenn `MIGRATIONS_CMD` die echte Zahl meldet. Der Branch `task/migrationen-uber-den-deploy-knopf-statt-` bringt dafür `ops/deploy/migrationen.sh zahl`.
- **mautic-schaefershop:** Die Plugin-Migrationen laufen in `plugins:reload`, nicht in `MIGRATE_CMD`. Der Dump dauert 1 s. Der Schlüssel lohnt sich nicht.

## Was offen ist

- Ob die Mautic-Konsole beim Start (`list`, `assets:generate`) die DB schreibt, ist nur aus den Befehlen abgeleitet, nicht gemessen.
- Die DB-Sorte von mautic-schaefershop ist offen.
- Die Backup-Dauern stammen aus einzelnen Läufen auf Production.

## Vorgeschlagene Folgetasks

Anlegen erst nach Renés OK. Jedes Repo setzt den Schlüssel in seinem eigenen Task.

1. **mautic_birlingo:** `BACKUP_NUR_BEI_MIGRATION=1` setzen, sobald `MIGRATIONS_CMD` auf `migrationen.sh zahl` umgestellt ist. Grund: Nur hier spart der Schlüssel Minuten, nämlich rund 400 bis 500 s je Deploy ohne Migration. Am besten im laufenden Task «Migrationen über den Deploy-Knopf» oder direkt danach.
2. **calcup:** `MIGRATIONS_CMD` so härten, dass ein Fehler abbricht und nicht 0 meldet. Grund: Das ist auch ohne Schlüssel richtig, weil die Zahl den Wartungsmodus steuert. Den Schlüssel danach optional setzen.
3. **standout.ch, birlingo.de, mautic.standout.ch:** kein eigener Task vorgeschlagen. Grund: Das Backup dauert 1 bis 3 s. Der Schlüssel brächte fast nichts und hebt die Absicherung gegen eine falsche Zahl auf.
