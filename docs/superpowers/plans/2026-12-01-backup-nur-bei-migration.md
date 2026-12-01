# Backup nur bei anstehenden Migrationen — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Profil Verzeichnis zieht mit `BACKUP_NUR_BEI_MIGRATION=1` das Backup erst nach `verify` und nur bei anstehenden Migrationen. Beide Profile prüfen den Dump ohne zweites Entpacken.

**Architecture:** Runner-Seite `deploy/verzeichnis/lib.sh` verschiebt den Aufruf `ziel backup`. Ziel-Seite `cmd_backup` zählt selbst im Stage. Die gemeinsame Ziel-Datei `deploy/gemeinsam/ziel.sh` bekommt `dump_schreiben`, das beim Schreiben die letzten 20 Zeilen über eine Named Pipe mitnimmt.

**Tech Stack:** bash (≥ 3.2 lokal, 5 auf den Zielen), `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-01-backup-nur-bei-migration-design.md`

## Global Constraints

- Ohne `BACKUP_NUR_BEI_MIGRATION` bleibt das Verhalten im Profil Verzeichnis bitgenau wie heute.
- Kein `wait` auf Prozess-Substitution, keine bash-4-Funktionen (`mapfile`, `${x,,}`, `wait -n`) in Ziel-Code.
- gzip bekommt die Bytes des Dumps unverändert.
- Backup-Ordner 0700, Dateien 0600, auch bei umask 0002.
- Kein anderer Packer. Kein Deploy, keine Änderung in fremden Repos.
- Texte nach den Schreibregeln in CLAUDE.md (Deutsch, ein Gedanke pro Satz, Aktiv).

## Review Focus

- Dump endet ohne Zeilenumbruch nach der Marke: Prüfung muss grün sein (Test in Task 3).
- `MIGRATIONS_CMD` gibt Leerzeichen oder `\r` um die Zahl aus: gilt als Zahl (Test in Task 1).
- Dump-Kommando scheitert, bevor es etwas schreibt: kein Hänger an der Named Pipe, Abbruch mit «DB-Dump fehlgeschlagen» (Test in Task 3).
- Spätes Backup scheitert: Stage wird verworfen, laufende Instanz unverändert (Test in Task 1).
- Restliche Fifo- oder `ende`-Datei im Backup-Ordner nach Erfolg: darf nicht liegen bleiben (Assertion in Task 3).

---

### Task 1: F im Profil Verzeichnis

**Files:**

- Modify: `deploy/verzeichnis/lib.sh` (`main`, Fall `deploy`)
- Modify: `deploy/verzeichnis/remote.sh` (`cmd_backup`, `cmd_preflight`, neue `migrationen_zaehlen`)
- Test: `lib/deploy-verzeichnis.test.mjs`, neuer Block «Backup nur bei Migration»

**Interfaces:**

- Produces: `cmd_backup <id> [--nur-bei-migration]`. `migrationen_zaehlen <verzeichnis>` gibt eine Zahl aus oder endet mit `die`.

- [ ] **Step 1: Failing tests schreiben**

`DUMP='printf "daten\n-- Dump completed\n"'`, `conf` immer mit `DB_DUMP_CMD: DUMP`, `BACKUP_NUR_BEI_MIGRATION: '1'`.

- `Schlüssel, 0 Migrationen: kein Backup, Log nennt den Grund` — `MIGRATIONS_CMD: 'echo 0'`. Exit 0. `backups/` leer oder fehlt. stderr+stdout matcht `/keine anstehende Migration, kein Backup/`.
- `Schlüssel, 2 Migrationen: Backup nach der Prüfung` — `MIGRATIONS_CMD: 'echo 2'`. Exit 0. Ein Ordner in `backups/`. Im Log steht `Prüfung` vor `Backup`.
- `Schlüssel, Zahl mit Leerzeichen und CR gilt` — `MIGRATIONS_CMD: "printf ' 3 \\r\\n'"`. Exit 0, ein Backup.
- `Schlüssel, MIGRATIONS_CMD scheitert: Abbruch, Stage weg` — `MIGRATIONS_CMD: 'exit 4'`. Nach einem grünen Erst-Deploy (ohne Schlüssel-Wirkung: erster Lauf mit `echo 0`) ein zweiter Commit. Exit 1, stderr `/MIGRATIONS_CMD/`. `manifest(f.live).release` unverändert. `releases/` enthält nur die alte ID.
- `Schlüssel, MIGRATIONS_CMD ohne Zahl: Abbruch` — `MIGRATIONS_CMD: 'echo keine'`. Exit 1, stderr `/keine Zahl/`.
- `Schlüssel ohne MIGRATIONS_CMD: Abbruch im Preflight` — Exit 1, stderr `/BACKUP_NUR_BEI_MIGRATION braucht MIGRATIONS_CMD/`. `releases/` fehlt.
- `ohne Schlüssel: Backup vor dem Stage wie bisher` — `MIGRATIONS_CMD: 'echo 0'`, kein Schlüssel. Ein Backup. Im Log steht `Backup` vor `Stage`.

- [ ] **Step 2: Tests laufen lassen, rot**

Run: `node --test --test-name-pattern="Schlüssel|ohne Schlüssel" lib/deploy-verzeichnis.test.mjs`
Expected: FAIL bei den Schlüssel-Tests.

- [ ] **Step 3: Implementieren**

- `remote.sh` `migrationen_zaehlen <dir>`: wie Image `cmd_migrationen`. `tail -n 1`, `tr -d '[:space:]'`, Regex `^[0-9]+$`. Fehler: `die "MIGRATIONS_CMD fehlgeschlagen"` bzw. `die "MIGRATIONS_CMD gibt keine Zahl aus, sondern '<x>'"`. `anstehende_migrationen` bleibt für die Anzeige unverändert.
- `cmd_backup`: Argument `--nur-bei-migration` nach der ID. Mit Argument zuerst `migrationen_zaehlen "$RELEASES/$id"`. Bei 0: `log "keine anstehende Migration, kein Backup (BACKUP_NUR_BEI_MIGRATION)"`, `return 0`. Sonst `log "anstehende Migrationen: <n>, Backup"`. Prüfung auf `DB_DUMP_CMD` leer bleibt vorn.
- `cmd_preflight`: `BACKUP_NUR_BEI_MIGRATION=1` und `MIGRATIONS_CMD` leer → `die "deploy.conf: BACKUP_NUR_BEI_MIGRATION braucht MIGRATIONS_CMD. Sonst zieht der Deploy nie ein Backup."`
- `lib.sh` `main`: `step "Backup"; ziel backup "$ID"` nur ohne Schlüssel an der alten Stelle. Mit Schlüssel nach `ziel verify`: `step "Backup"; ziel backup "$ID" --nur-bei-migration`.

- [ ] **Step 4: Tests grün**

Run: `node --test lib/deploy-verzeichnis.test.mjs`
Expected: alle PASS.

- [ ] **Step 5: Commit** `feat(deploy): Backup nur bei anstehender Migration (Profil Verzeichnis)`

### Task 2: Warten auf die pg_dump-Karte, `main` einmergen

- [ ] **Step 1:** `git log --oneline main | grep -c "Dump-Ende auf der letzten Inhaltszeile"` liefert 1. Sonst warten und René melden.
- [ ] **Step 2:** `git merge main` in den Task-Branch. Konflikte in `cmd_backup` lösen: Task-1-Logik plus `dump_ende_pruefen` der Karte.
- [ ] **Step 3:** `node --test lib/deploy-verzeichnis.test.mjs lib/deploy-image.test.mjs` grün.

### Task 3: B — Prüfung ohne zweites Entpacken, beide Profile

**Files:**

- Modify: `deploy/gemeinsam/ziel.sh` (`dump_inhaltsende` liest Klartext von stdin; neu `dump_schreiben`)
- Modify: `deploy/verzeichnis/remote.sh` und `deploy/image/remote.sh` (`cmd_backup`)
- Test: beide Testdateien

**Interfaces:**

- Consumes: `hook`, `die` aus `ziel.sh`; `dump_inhaltsende` der pg_dump-Karte.
- Produces: `dump_schreiben <hook-cwd> <dir> <ende>`. Schreibt `<dir>/db.sql.gz`. Exit 0 nur bei Exit 0 von Dump, tee, gzip und tail und gefundener Endmarke. Sonst `rm -rf <dir>` und `die` mit «DB-Dump fehlgeschlagen» oder «DB-Dump unvollständig: letzte Inhaltszeile ohne '<ende>': '<zeile>'». `dump_ende_pruefen` arbeitet danach auf Klartext.

- [ ] **Step 1: Failing tests schreiben (je Profil)**

- `Prüfung entpackt den Dump nicht` — Wrapper `gzip` in `<tmp>/bin`: bei `-d`/`-dc` schreibt er `ENTPACKT` nach stderr und endet mit 9, sonst `exec` auf das echte gzip. Lauf mit `PATH: <tmp>/bin:<alter PATH>`. Exit 0, kein `ENTPACKT`.
- `Dump mit Exit ≠ 0 nach der Marke: Abbruch` — `DB_DUMP_CMD: 'printf "x\n-- Dump completed\n"; exit 3'`. Exit 1, `/DB-Dump fehlgeschlagen/`, kein Ordner in `backups/`.
- `Dump scheitert ohne Ausgabe: kein Hänger` — `DB_DUMP_CMD: 'exit 5'`. Exit 1 in unter 20 s (`timeout` der Testfunktion).
- `Dump ohne Zeilenumbruch nach der Marke: grün` — `DB_DUMP_CMD: 'printf "x\n-- Dump completed"'`.
- `nach Erfolg nur db.sql.gz und live im Backup-Ordner` — `readdirSync` == `['db.sql.gz', 'live']`.
- `gzip -dc des Dumps gleicht der Ausgabe` — Vergleich Byte für Byte mit einer Ausgabe mit 50 Zeilen.
- Bestehende Tests: unvollständiger Dump, pg_dump-16.14-Ende und umask bleiben grün.

- [ ] **Step 2: rot** — `node --test lib/deploy-verzeichnis.test.mjs lib/deploy-image.test.mjs`, die neuen Tests scheitern (Wrapper meldet `ENTPACKT`).

- [ ] **Step 3: Implementieren**

Ablauf von `dump_schreiben` (bash 3.2):

```bash
fifo="$dir/.ende.fifo"; mkfifo -m 600 "$fifo"
tail -n 20 <"$fifo" >"$dir/.ende" & tpid=$!
ok=1; hook DB_DUMP_CMD "$cwd" | tee "$fifo" | gzip >"$dir/db.sql.gz" || ok=0
wait "$tpid" || ok=0
rm -f "$fifo"
```

Danach `dump_inhaltsende <"$dir/.ende"`, Marke prüfen, `.ende` löschen. Bei Fehlern `kill "$tpid"` vor `rm`. Beide `cmd_backup` rufen `dump_schreiben` statt der eigenen Pipe und Prüfung.

- [ ] **Step 4: grün** — beide Testdateien PASS, dazu `bash -n` und `shellcheck` über `deploy/` (über `node bin/quality gate`).

- [ ] **Step 5: Commit** `perf(deploy): Dump-Ende beim Schreiben prüfen, ohne zweites Entpacken`

### Task 4: Rollback-Meldung ohne Dump, beide Profile

**Files:** `deploy/verzeichnis/remote.sh` und `deploy/image/remote.sh` (`cmd_rollback`), beide Testdateien.

- [ ] **Step 1: Test** `rollback --with-db ohne Dump nennt den Grund` — Verzeichnis: Schlüssel, `MIGRATIONS_CMD: 'echo 0'`, `DB_RESTORE_CMD` gesetzt, zwei Deploys, Rollback auf das erste mit `--with-db`. Exit 1. stderr matcht `/ohne anstehende Migration/` und `/Backup ausserhalb des Deploys/`. Live unverändert. Image analog mit `MIGRATIONS_CMD: 'echo 0'`.
- [ ] **Step 2: rot.**
- [ ] **Step 3:** Meldung: «Kein Dump nach Release <id> in <BACKUPS>. Ein Deploy ohne anstehende Migration zieht kein Backup (Verzeichnis mit BACKUP_NUR_BEI_MIGRATION, Image immer). Die DB passt dann ohne Restore zu <id>. Einen älteren Stand liefert nur das Backup ausserhalb des Deploys.»
- [ ] **Step 4: grün.**
- [ ] **Step 5: Commit** `feat(deploy): Rollback --with-db nennt den Grund für einen fehlenden Dump`

### Task 5: Doku und Vorlage

**Files:** `deploy/README.md` (Stufen 4–6, Tabelle Schlüssel), `deploy/image/README.md` (Stufe 5: Prüfung ohne Entpacken), `deploy/vorlagen/deploy.conf` (Schlüssel auskommentiert, mit Bedingung).

- [ ] **Step 1:** README: Schlüssel, neue Reihenfolge, Bedingung «`BUILD_ZIEL` und `VERIFY_CMD` schreiben die DB nicht», Grund für den Schlüssel statt Standard, Rollback-Folge.
- [ ] **Step 2:** `node --test lib/deploy-vorlagen.test.mjs` grün.
- [ ] **Step 3: Commit** `docs(deploy): BACKUP_NUR_BEI_MIGRATION und Prüfung beim Schreiben`

### Task 6: Liste je Repo

**Files:** Create `docs/backup-nur-bei-migration-repos.md`.

- [ ] **Step 1:** Repos aus agent-desk `doc/deploy-standard.md` (Abschnitt «Stand der Einführung») gegen die Checkouts unter `~/projects` prüfen, nur lesend.
- [ ] **Step 2:** Tabelle je Repo: Profil, DB-Art, `MIGRATIONS_CMD` mit Fundstelle und Urteil (echte Zahl ja/nein), `BUILD_ZIEL`/`VERIFY_CMD` schreiben DB ja/nein, Backup-Dauer aus Deploy-Logs (`gh run view --log`, wenn zugänglich), Vorschlag Folgetask.
- [ ] **Step 3: Commit** `docs: Liste der Repos für BACKUP_NUR_BEI_MIGRATION`

### Task 7: Abschluss

- [ ] `superpowers:verification-before-completion`. `node bin/quality gate` grün.
- [ ] Bericht an René: Dateien, Folgetask-Vorschläge, offene Punkte. Kein Tag, kein Push ohne OK.
