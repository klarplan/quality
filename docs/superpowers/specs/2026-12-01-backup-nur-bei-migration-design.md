# Deploy-Bibliothek: Backup nur bei anstehenden Migrationen, Prüfung ohne zweites Entpacken

## Context

Ein Deploy von mautic-birlingo blockiert den Deploy-Runner rund 8 Minuten. Das Backup braucht davon 396 s.
Der Dump selbst ist der Engpass (32 MB/s). Die Prüfung `gzip -dc | tail -n 1` entpackt den Dump ein zweites Mal (57 s).
René hat entschieden: Migrationen laufen im Deploy, vor jeder Migration bleibt ein geprüfter, voller Dump Pflicht.
Ziel: Deploys ohne Migration ziehen auf Wunsch kein Backup. Jede Prüfung spart das zweite Entpacken.

## Befunde aus dem Lesen

1. **Profil Image macht F schon heute, ohne Schlüssel.** `deploy/image/lib.sh:72-84` (`backup`) fragt `ziel migrationen`.
   Bei 0 überspringt es den Dump, bei «unbekannt» (-1, kein `MIGRATIONS_CMD`) dumpt es. Der Schritt läuft schon nach dem Stage.
   Für Image bleibt darum nur B und die Rollback-Meldung (Punkt 3).
2. **Die pg_dump-Karte ändert auch das Profil Verzeichnis.** Branch `task/deploy-bibliothek-image-pg-dump-endmarke` (Commit `bd06b5d`)
   bringt `dump_inhaltsende` und `dump_ende_pruefen` in `deploy/gemeinsam/ziel.sh` und nutzt sie in beiden `cmd_backup`.
   Die Karte läuft noch (Gate läuft). B baut darum in beiden Profilen auf ihr auf, nicht nur im Profil Image.
3. **Lokale Tests laufen mit bash 3.2** (macOS `/bin/bash`). `wait` auf eine Prozess-Substitution `>(…)` geht dort nicht.
4. **Verzeichnis: `anstehende_migrationen` schluckt Fehler** und meldet dann 0. Für die heutige Anzeige ist das harmlos.
   Für die Entscheidung «kein Backup» wäre es gefährlich.

## Design

### F — Profil Verzeichnis, neuer Schlüssel `BACKUP_NUR_BEI_MIGRATION=1`

- Ohne Schlüssel: Reihenfolge und Verhalten wie heute (build, Backup, stage, verify, umschalten).
- Mit Schlüssel: build, stage, verify, **Backup**, umschalten. `lib.sh` `main` ruft `ziel backup "$ID" --nur-bei-migration` nach `ziel verify`.
- `cmd_backup` auf dem Ziel zählt mit `MIGRATIONS_CMD` im Stage `releases/<id>`. Bei 0: kein Dump, Log «keine anstehende Migration, kein Backup (BACKUP_NUR_BEI_MIGRATION)».
- Strenge Zählung nur in diesem Pfad (wie Image `cmd_migrationen`): Scheitert `MIGRATIONS_CMD` oder liefert er keine Zahl, bricht der Deploy ab. Die laufende Instanz bleibt unverändert.
- Schlüssel ohne `MIGRATIONS_CMD`: Abbruch im Preflight mit klarer Meldung. Sonst zöge der Deploy nie einen Dump.
- Vermutung geprüft: Zwischen alter und neuer Backup-Stelle laufen nur rsync, `SHARED_PATHS`, `COPY_PATHS`, `BUILD_ZIEL` und `VERIFY_CMD` im Stage.
  Die laufende Instanz und die DB bleiben unverändert, solange `BUILD_ZIEL` und `VERIFY_CMD` die DB nicht schreiben. Diese Bedingung kommt in die README.
- Fehlschlag des späten Backups räumt den Stage über den bestehenden `aufraeumen`-Trap weg (`STAGE_ID` ist gesetzt).

### B — Prüfung ohne zweites Entpacken, beide Profile

- Neue Funktion in `deploy/gemeinsam/ziel.sh`, z. B. `dump_schreiben <hook-quelle> <dir>`:
  `mkfifo` im Backup-Ordner, `tail -n 20 <fifo >ende &`, dann `hook DB_DUMP_CMD … | tee fifo | gzip >db.sql.gz`, danach `wait` auf tail.
- gzip bekommt die Bytes unverändert. Kein awk im Datenstrom. Läuft mit bash 3.2.
- Exit-Code: pipefail über Dump, tee und gzip wie heute, zusätzlich der Exit von tail. Danach Endmarke wie in der pg_dump-Karte:
  `dump_inhaltsende` liest künftig Klartext (die 20 Zeilen) statt `.gz`. Leerzeilen, `--` und `\unrestrict …` am Ende zählen weiter nicht.
- Fifo und Hilfsdatei werden in jedem Fall entfernt. Der Ordner bleibt 0700, der Dump 0600.

### Rollback `--with-db` (beide Profile)

- Findet `dump_fuer` keinen Dump, nennt die Meldung den Grund:
  «Kein Dump nach Release <id>. Ein Deploy ohne anstehende Migration zieht kein Backup (Verzeichnis mit BACKUP_NUR_BEI_MIGRATION, Image immer). Die DB passt dann ohne Restore zu <id>. Einen älteren Stand liefert nur das Backup ausserhalb des Deploys.»

## Reihenfolge der Umsetzung

1. Design-Doc `docs/superpowers/specs/2026-12-01-backup-nur-bei-migration-design.md`, dann Plan über `superpowers:writing-plans`.
2. F im Profil Verzeichnis mit TDD (`superpowers:test-driven-development`). Unabhängig von der pg_dump-Karte.
3. Warten auf den Merge der pg_dump-Karte nach `main`. Dann `main` in den Task-Branch mergen.
4. B in `deploy/gemeinsam/ziel.sh`, beide `cmd_backup` umstellen, mit TDD.
5. Rollback-Meldung in beiden `remote.sh` (`cmd_rollback`).
6. README `deploy/README.md`, `deploy/image/README.md`, Vorlage `deploy/vorlagen/deploy.conf` (Schlüssel auskommentiert, mit Bedingung).
7. Repo-Liste (lesend) als `docs/backup-nur-bei-migration-repos.md`: Repos aus agent-desk `doc/deploy-standard.md`, Stand selbst prüfen.
   Je Repo: Profil, DB-Art, ob `MIGRATIONS_CMD` die echte Zahl meldet (Fundstelle), ob `BUILD_ZIEL`/`VERIFY_CMD` die DB schreiben, Backup-Dauer aus Deploy-Logs.
   Folgetasks nur vorschlagen. Anlegen erst nach Renés OK.
8. `superpowers:verification-before-completion`, dann Meldung «bereit fürs Review». Release-Tag erst nach Renés OK.

## Kritische Dateien

- `deploy/verzeichnis/lib.sh` (`main`, Zeilen 202-213)
- `deploy/verzeichnis/remote.sh` (`cmd_backup` 350, `anstehende_migrationen` 298, `cmd_rollback` 450, `cmd_preflight`)
- `deploy/image/remote.sh` (`cmd_backup` 581, `cmd_rollback` ~700)
- `deploy/gemeinsam/ziel.sh` (neue Funktion, `dump_inhaltsende` nach Merge der pg_dump-Karte)
- Tests: `lib/deploy-verzeichnis.test.mjs`, `lib/deploy-image.test.mjs`, Hilfe `lib/deploy-test-hilfe.mjs`

## Tests

- Verzeichnis ohne Schlüssel: Backup wie heute vor dem Stage (bestehende Tests bleiben grün).
- Verzeichnis mit Schlüssel, `MIGRATIONS_CMD='echo 0'`: kein Ordner unter `backups/`, Log nennt den Grund, Deploy grün.
- Verzeichnis mit Schlüssel, `echo 2`: Backup entsteht, und zwar nach dem Stage (Reihenfolge im Log).
- Verzeichnis mit Schlüssel, `MIGRATIONS_CMD` scheitert oder liefert Text: Abbruch, laufende Instanz unverändert, Stage entfernt.
- Verzeichnis mit Schlüssel ohne `MIGRATIONS_CMD`: Abbruch im Preflight.
- Beide Profile: vollständiger Dump grün; Dump ohne Marke rot; Dump bricht mit Exit ≠ 0 ab (nach Teilausgabe mit Marke) rot; pg_dump-16.14-Ende grün.
- Beide Profile: Prüfung entpackt nicht (Test mit einem `gzip`-Wrapper im PATH, der `-d` meldet und scheitert).
- Rollback `--with-db` ohne Dump: Meldung nennt den Grund.
- Lauf: `node --test lib/deploy-verzeichnis.test.mjs lib/deploy-image.test.mjs lib/deploy-vorlagen.test.mjs`, danach `node bin/quality gate`.

## Grenzen

Kein Deploy, keine Änderung in fremden Repos, kein anderer Packer, kein Push oder Merge ohne Renés OK.

## Ansätze (verworfen)

- **Backup immer nach `verify`, ohne Schlüssel:** Ändert die Reihenfolge für alle Repos. Verworfen, weil ein `MIGRATIONS_CMD`, das immer 0 meldet, sonst nie mehr einen Dump zöge.
- **awk im Datenstrom für die Endmarke:** Ein Durchlauf, aber awk verändert unter Umständen Bytes (fehlender Zeilenumbruch am Ende). Der Dump selbst soll unverändert bleiben.
- **`tee >(tail …)` mit `wait`:** Braucht bash ≥ 4.4. Lokale Tests laufen mit bash 3.2. Darum die Named Pipe.

Freigabe René: Plan in der Session am 01.12.2026.
