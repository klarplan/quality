# Deploy-Bibliothek Profil «Image» – Umsetzungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Das quality-Paket deployt ein Repo mit Docker-Compose-Stack nach dem Deploy-Standard: Image `:<sha>` aus GHCR per Digest, Health-Wait, Smoke-Test, Rollback auf den vorigen Digest.

**Architecture:** Wie das Profil «Verzeichnis»: `deploy/image/lib.sh` läuft auf dem Runner, `deploy/image/remote.sh` läuft auf der Box und wird je Lauf nach `<STACK>/.deploy/lauf/<lauf-id>/` kopiert. Gemeinsame Teile beider Profile wandern nach `deploy/gemeinsam/lokal.sh` (Runner) und `deploy/gemeinsam/ziel.sh` (Ziel). Tests laufen mit `ZIEL=lokal` und einem Fake-`docker` im `PATH`.

**Tech Stack:** bash 5, `docker compose` v2 auf der Box, python3 auf der Box (JSON lesen, wie `mcp-stack/scripts/deploy.sh`), Node-Tests mit `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-30-deploy-image-design.md`

## Global Constraints

- Keine Hosts, IPs, Logins oder Host-Keys in `deploy/` und in den Tests. Hosts in Tests heissen `localhost` oder `*.example.test`.
- Kein `ssh -t`, kein `ssh-keyscan`, keine Host-Key-Optionen. Nur der SSH-Alias aus `deploy.conf`.
- Temp-Dateien auf dem Runner unter `${RUNNER_TEMP:-${TMPDIR:-/tmp}}`, nie fest `/tmp`.
- Release-ID: `<JJJJMMTT-hhmmss>-<sha7>`, Zeit UTC; Pseudo-Release des Stands vor dem ersten Deploy: `<JJJJMMTT-hhmmss>-vorher`.
- Exit-Codes: 0 Erfolg, 1 Fehler, 2 falscher Aufruf.
- `KEEP_RELEASES` Standard 5, mindestens 2. `KEEP_BACKUPS` Standard 5. `HEALTH_TIMEOUT` Standard 120 s.
- Speichergrenze Box 1024 MB verfügbar, Plattengrenze 3000 MB frei (Werte aus `mcp-stack/scripts/deploy.sh`).
- Pull mit 3 Versuchen, Pause 10 s und 20 s (Muster adboard `deploy-cockpit.sh`).
- Kein `docker image prune` in der Bibliothek.
- Bestehende Tests `lib/deploy-verzeichnis.test.mjs` und `lib/deploy-vorlagen.test.mjs` bleiben grün, ohne inhaltliche Änderung ihrer Assertions.
- Texte, Kommentare und Commit-Messages auf Deutsch, ein Gedanke pro Satz.

## Review Focus

- `.env` der Box enthält weitere Zeilen und Kommentare (mcp-stack, connector-stack): Nur die Zeile `DIGEST_VAR=` ändert sich; fehlt sie, kommt sie dazu. Test in Task 3.
- Der Stack fährt Dienste mit fremden Images (Datenbank, andere Repos): Nur Dienste mit `IMAGE` werden gezogen und neu gestartet. Test in Task 3.
- SSH bricht während des Umschaltens ab: `umschalten` läuft über `geschuetzt` (`trap '' HUP PIPE`, Log-Datei) wie bei Verzeichnis; ein offener Zustand blockiert den nächsten Deploy. Test in Task 3 (offener Zustand blockiert).
- Erster Deploy auf einer Box, die schon einen Digest von Hand fährt (adboard heute): Der alte Digest wird Release `<ts>-vorher` und ist Ziel für Rollback. Test in Task 5.
- Altes quality-SHA im Lockfile eines Repos kennt `deploy/image` nicht: `bin/deploy` bricht mit klarer Meldung ab statt mit «Datei fehlt». Test in Task 6.

---

## Dateien

| Datei                                                                        | Verantwortung                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy/gemeinsam/lokal.sh` (neu)                                            | Runner: `usage`, `args_lesen`, `notweg_pruefen`, `ziel`, `ziel_pfad`, `ziel_rsync`, `push_tools`, `preflight_lokal` (nur Git), `gate`, `ausloeser`, `smoke`, `protokoll`, `ascii`, `sperren`, `ziel_preflight` |
| `deploy/gemeinsam/ziel.sh` (neu)                                             | Ziel: `step/log/ok/warn/die`, `hook`, `id_gueltig`, `release_id_pruefen`, `all_but_newest`, `geschuetzt`, `SPERRE_MAX`, `fremde_sperre`, `cmd_sperren`, `cmd_freigeben`, `cmd_werkzeug_weg`                    |
| `deploy/verzeichnis/{deploy,lib,remote}.sh`                                  | nutzen die gemeinsamen Dateien; Verhalten unverändert                                                                                                                                                          |
| `deploy/image/deploy.sh` (neu)                                               | Einstieg                                                                                                                                                                                                       |
| `deploy/image/lib.sh` (neu)                                                  | Runner-Seite Image: `conf_laden`, `md5_von`, `release_schreiben`, `auto_rollback`, `rollback_befehl`, `main`                                                                                                   |
| `deploy/image/remote.sh` (neu)                                               | Box-Seite Image: `umgebung_setzen`, Befehle unten                                                                                                                                                              |
| `deploy/image/README.md` (neu)                                               | Doku Profil Image                                                                                                                                                                                              |
| `deploy/README.md`                                                           | Verweis auf beide Profile, `PROFIL` in bin-deploy                                                                                                                                                              |
| `deploy/vorlagen/bin-deploy`                                                 | liest `PROFIL`                                                                                                                                                                                                 |
| `deploy/vorlagen/deploy-image.conf`, `deploy/vorlagen/build-image.yml` (neu) | Vorlagen                                                                                                                                                                                                       |
| `lib/deploy-test-hilfe.mjs`                                                  | zusätzlich `fixtureImage()` und `DEPLOY_IMAGE_SH`                                                                                                                                                              |
| `lib/deploy-image.test.mjs` (neu)                                            | Tests Profil Image                                                                                                                                                                                             |
| `lib/deploy-vorlagen.test.mjs`                                               | Tests für bin-deploy-Profil, Image-Vorlagen, Wächter über `deploy/image`                                                                                                                                       |

## Zustand auf der Box (Profil Image)

```
<STACK>/                         Compose-Ordner, docker-compose.yml und .env von Hand gepflegt
<STACK>/.env                     Zeile <DIGEST_VAR>=sha256:… schreibt nur die Bibliothek
<STACK>/.deploy/lock/            Sperre je Stack
<STACK>/.deploy/lauf/<lauf-id>/  remote.sh, ziel.sh, deploy.conf, umgebung.env
<STACK>/.deploy/<name>/          <name> = Basisname von IMAGE
  releases/<id>                  Manifest: release, commit, image, digest, umgebung, zeit, ausloeser, gate
  aktuell, vorher, vorher-davor  je eine Release-ID
  umschalten                     neu=<id> alt=<id>, nur während des Umschaltens
  backups/<id>/db.sql.gz, live   Dump von vor dem Deploy von <id>; live = Release, das lief
  log/
```

---

### Task 1: Gemeinsame Teile herauslösen

**Files:**

- Create: `deploy/gemeinsam/lokal.sh`, `deploy/gemeinsam/ziel.sh`
- Modify: `deploy/verzeichnis/deploy.sh`, `deploy/verzeichnis/lib.sh`, `deploy/verzeichnis/remote.sh`
- Test: bestehende `lib/deploy-verzeichnis.test.mjs`, `lib/deploy-vorlagen.test.mjs`

**Interfaces:**

- Produces: alle Funktionen aus der Tabelle «Dateien» mit unveränderter Signatur. Neu: `push_tools` kopiert zusätzlich `$QUALITY_ROOT/deploy/gemeinsam/ziel.sh` ins Lauf-Verzeichnis. `remote.sh` jedes Profils lädt beim direkten Aufruf `"$HIER/ziel.sh"`; beim `source` durch `deploy.sh` lädt `deploy.sh` vorher `deploy/gemeinsam/ziel.sh`.
- `preflight_lokal` setzt `COMMIT` und ruft `quelle_pruefen` nicht mehr. Verzeichnis-`main` ruft `quelle_pruefen` direkt danach.
- `hook` setzt `DEPLOY_BASIS="$BASIS"`, `DEPLOY_UMGEBUNG`, `DEPLOY_RELEASE` und reicht `DEPLOY_REF` durch, wenn gesetzt.

- [ ] **Step 1:** Basis prüfen: `node --test lib/deploy-verzeichnis.test.mjs lib/deploy-vorlagen.test.mjs` → alle grün. Zahl der Tests notieren.
- [ ] **Step 2:** Funktionen verschieben, Quelldateien laden lassen. Reihenfolge in `deploy/verzeichnis/deploy.sh`: `gemeinsam/ziel.sh`, `remote.sh`, `gemeinsam/lokal.sh`, `lib.sh`.
- [ ] **Step 3:** `node --test lib/deploy-verzeichnis.test.mjs lib/deploy-vorlagen.test.mjs` → gleiche Zahl, alle grün. `shellcheck -x deploy/**/*.sh` → keine Meldung.
- [ ] **Step 4:** Commit `refactor(deploy): gemeinsame Teile beider Profile nach deploy/gemeinsam`.

### Task 2: Fixture, Fake-docker, `check` im Profil Image

**Files:**

- Create: `deploy/image/deploy.sh`, `deploy/image/lib.sh`, `deploy/image/remote.sh`, `lib/deploy-image.test.mjs`
- Modify: `lib/deploy-test-hilfe.mjs`

**Interfaces:**

- Produces (Test-Hilfe): `export const DEPLOY_IMAGE_SH`; `export async function fixtureImage(opt?: { conf?: Record<string,string> })` gibt zurück: `{ tmp, repo, stack, state, url, gateRot, git, commit, run, close, bauen(sha, {digest?, revision?}), health(digest, 'healthy'|'unhealthy'|'none'), smokeCode(digest, code), envZeilen(), dockerLog(), lauf(...) }`.
  - `bauen` legt `registry/<sha>` mit `digest=` und `revision=` an (Standard: `revision=sha`, Digest `sha256:` + 64 Hex aus der SHA abgeleitet).
  - Der Smoke-Server liest `DIGEST_VAR` aus `<stack>/.env` und antwortet mit `smoke/<digest>` (Standard 200).
  - Start-Zustand: `<stack>/.env` mit `ANDERE=bleibt` und `APP_DIGEST=<digest v0>`, `compose.json` mit Diensten `web`, `worker` (Image `ghcr.io/example/app@${APP_DIGEST}`) und `db` (Image `postgres:16`).
  - conf: `PROFIL=image`, `IMAGE=ghcr.io/example/app`, `DIGEST_VAR=APP_DIGEST`, `*_ZIEL=lokal`, `*_STACK=<stack>`, `*_URL=<url>`, `HEALTH_TIMEOUT=2`, `HEALTH_INTERVALL=0`, `PULL_PAUSE=0`, `SMOKE_CHECKS=GET / 200`.
  - Env im Lauf: `PATH=<fake-bin>:$PATH`, `DEPLOY_MEMINFO=<tmp>/meminfo` mit `MemAvailable: 4000000 kB`.
- Fake `docker` (bash, schreibt jede Zeile nach `docker.log`): `compose config --format json`, `compose [--env-file F] pull <svc…>`, `compose up -d <svc…>` (setzt `container/<svc>` = aktueller Digest aus `.env`), `compose ps -q <svc>`, `pull <img>:<tag>`, `image inspect <img>:<tag>` (JSON mit `RepoDigests` und `Config.Labels`), `inspect <cid>` (JSON mit `Config.Image`, `State.Status`, optional `State.Health.Status`).
- Produces (Box): `remote.sh preflight [--zustand-freigeben] [--compose-md5 <md5>]`, `remote.sh artefakt <sha>` (letzte Zeile stdout: Digest), `remote.sh dienste` (Dienste mit `IMAGE`, durch Leerzeichen).
- Box-`umgebung_setzen <umg>`: Pflicht `<PRAEFIX>_ZIEL`, `_STACK`, `_URL`, `IMAGE`, `DIGEST_VAR`; setzt `STACK`, `BASIS=$STACK`, `NAME=${IMAGE##*/}`, `STATE=$STACK/.deploy`, `IMG_STATE=$STATE/$NAME`, `RELEASES`, `BACKUPS`.
- Runner: `md5_von <datei>` mit `md5sum`, sonst `md5 -q`.

- [ ] **Step 1: Failing Tests** in `lib/deploy-image.test.mjs`:
  - `check: grün ohne Änderung` → Exit 0, stdout enthält `deploy-check: grün` und den Digest von HEAD, `docker.log` ohne `up`, `envZeilen()` unverändert.
  - `preflight weist schmutzigen Arbeitsbaum ab` / `HEAD != origin/main` → Exit 1, wie Verzeichnis.
  - `gate rot → kein docker-Aufruf ausser Preflight` → Exit 1, `docker.log` ohne `pull`.
  - `Image :<sha> fehlt in GHCR` → Exit 1, stderr `/Image .*:<sha> fehlt/` und `/Build-Workflow/`.
  - `Label revision passt nicht` → `bauen(sha, {revision: 'f'.repeat(40)})`, Exit 1, stderr `/revision/`.
  - `wenig Speicher bricht ab` → meminfo `MemAvailable: 500000 kB`, Exit 1, stderr `/Speicher/`.
  - `Compose-Datei weicht ab` → conf `COMPOSE_LOKAL=docker-compose.yml`, Datei im Repo anders als `<stack>/docker-compose.yml`, Exit 1, stderr `/Compose-Datei/`.
  - `deploy ohne GITHUB_ACTIONS und ohne DEPLOY_NOTFALL` → Exit 1, `/DEPLOY_NOTFALL/`.
  - `fehlendes DIGEST_VAR` → Exit 1, stderr `/DIGEST_VAR/`.
- [ ] **Step 2:** `node --test lib/deploy-image.test.mjs` → FAIL (`deploy/image/deploy.sh` fehlt).
- [ ] **Step 3:** Fixture, Fake und `check` umsetzen. `artefakt` zieht `<IMAGE>:<sha>` mit 3 Versuchen (`PULL_PAUSE` Standard 10, Pause = Versuch × `PULL_PAUSE`) und prüft `RepoDigests` gegen `IMAGE@` sowie Label `org.opencontainers.image.revision`. Speicher aus `${DEPLOY_MEMINFO:-/proc/meminfo}`; fehlt die Datei, nur Warnung.
- [ ] **Step 4:** `node --test lib/deploy-image.test.mjs` → PASS.
- [ ] **Step 5:** Commit `feat(deploy): Profil Image, check mit Preflight, Gate und Artefakt`.

### Task 3: `deploy` – Stage, Umschalten, Health-Wait, Protokoll

**Files:**

- Modify: `deploy/image/lib.sh`, `deploy/image/remote.sh`, `lib/deploy-image.test.mjs`

**Interfaces:**

- Box-Befehle: `stage <id> <digest>` (Temp-Env = `.env` mit neuer Zeile, `docker compose --env-file <tmp> pull <dienste>`), `pruefung <id>` (liest Manifest von stdin nach `releases/<id>`, prüft `release=<id>`), `umschalten <id>`, `vorher`, `status`.
- `umschalten_kern <id>`: Zustand `umschalten`; `QUIESCE_CMD`; `.env` atomar (Temp im selben Ordner, `mv -f`), nur Zeile `DIGEST_VAR`; `docker compose up -d <dienste>`; `MIGRATE_CMD`; `health_warten <dienste>`; `digest_pruefen <dienste>`; `RESUME_CMD`; `NACH_UP_CMD` (Fehler nur Warnung); `aktuell`/`vorher`/`vorher-davor` wie Verzeichnis; `releases_aufraeumen` nach `KEEP_RELEASES`.
- Läuft kein Release mit gültiger ID, aber `.env` hat einen Digest: Pseudo-Release `<ts>-vorher` mit diesem Digest anlegen, bevor umgeschaltet wird.
- `health_warten`: je Dienst bis `HEALTH_TIMEOUT` alle `HEALTH_INTERVALL` s (Standard 4); ohne Healthcheck reicht `running` mit Warnung `kein Healthcheck`. Rot → `die "… wird nicht healthy"`, Zustand bleibt offen bis Auto-Rollback (Task 5).
- Runner-`main deploy`: preflight_lokal → ID → gate → push_tools → sperren → ziel_preflight → `ziel artefakt` → (Dry-Run: Digest alt/neu und Dienste zeigen, Ende) → `ziel stage` → `ziel migrationen`/Backup (Task 4) → `ziel pruefung < manifest` → `ziel umschalten` → smoke → protokoll.

- [ ] **Step 1: Failing Tests:**
  - `deploy zieht per Digest` → Exit 0; `envZeilen()` enthält `APP_DIGEST=<digest HEAD>` und `ANDERE=bleibt`; `docker.log` enthält `compose up -d web worker` und kein `db`; Manifest unter `state/app/releases/<id>` mit `digest=` und `commit=`.
  - `fehlende DIGEST_VAR-Zeile kommt dazu` → `.env` ohne `APP_DIGEST`, danach eine Zeile.
  - `Dienst ohne Healthcheck → Warnung, Deploy grün` → `health(d,'none')`, stderr `/kein Healthcheck/`.
  - `dry-run ändert nichts` → `.env` gleich, kein `up`, stdout zeigt alten und neuen Digest.
  - `Sperre: zweiter Lauf bricht ab` → `state/lock/info` mit frischem `seit`, Exit 1, `/Sperre/`.
  - `offener Zustand blockiert deploy` → `state/app/umschalten` anlegen, Exit 1, `/nicht abgeschlossen/`.
  - `KEEP_RELEASES=2 behält zwei Manifeste` → drei Deploys, `readdirSync(releases).length === 2`.
  - `production setzt Git-Tag deploy/production/<id>` → `git ls-remote --tags origin` enthält ihn.
- [ ] **Step 2:** `node --test lib/deploy-image.test.mjs` → neue Tests FAIL.
- [ ] **Step 3:** Umsetzen.
- [ ] **Step 4:** `node --test lib/deploy-image.test.mjs` → PASS.
- [ ] **Step 5:** Commit `feat(deploy): Profil Image, deploy mit Pull per Digest und Health-Wait`.

### Task 4: DB-Dump vor anstehender Migration

**Files:**

- Modify: `deploy/image/lib.sh`, `deploy/image/remote.sh`, `lib/deploy-image.test.mjs`

**Interfaces:**

- Box: `migrationen <id> <digest>` gibt die Zahl aus (`MIGRATIONS_CMD` mit `DEPLOY_REF=<IMAGE>@<digest>`, letzte Zeile; leer → `-1` = unbekannt). `backup <id>` wie Verzeichnis `cmd_backup`, Ziel `$BACKUPS/<id>/db.sql.gz`, Ende-Prüfung `DB_DUMP_ENDE` (Standard `Dump completed`), Datei `live` = laufendes Release.
- Runner: Backup nur, wenn `DB_DUMP_CMD` gesetzt und Zahl ≠ 0. Reihenfolge: Artefakt → Stage → Migrationen → Backup → Prüfung → Umschalten. (Abweichung von der Nummerierung im Standard: Die Zahl der Migrationen braucht das neue Image.)

- [ ] **Step 1: Failing Tests:**
  - `anstehende Migration → Dump vor up` → `MIGRATIONS_CMD='echo 2'`, `DB_DUMP_CMD='printf "x\n-- PostgreSQL database dump complete\n"'`, `DB_DUMP_ENDE='PostgreSQL database dump complete'`; `backups/<id>/db.sql.gz` existiert; in `docker.log` liegt kein `up` vor dem Dump (Dump-Befehl schreibt eine Marke ins Log).
  - `Dump ohne Ende-Zeile → Abbruch, kein up` → Exit 1, `/unvollständig/`, `docker.log` ohne `up`, `.env` unverändert.
  - `keine Migration → kein Dump` → `MIGRATIONS_CMD='echo 0'`, kein `backups/`.
  - `MIGRATIONS_CMD leer → Dump` → Dump existiert.
  - `MIGRATIONS_CMD sieht DEPLOY_REF` → `MIGRATIONS_CMD='echo "$DEPLOY_REF" > ref; echo 0'` im Stack, Inhalt `ghcr.io/example/app@<digest>`.
- [ ] **Step 2:** FAIL bestätigen.
- [ ] **Step 3:** Umsetzen.
- [ ] **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(deploy): Profil Image, DB-Dump vor anstehender Migration`.

### Task 5: Auto-Rollback, `rollback`, `status`

**Files:**

- Modify: `deploy/image/lib.sh`, `deploy/image/remote.sh`, `lib/deploy-image.test.mjs`

**Interfaces:**

- Box: `rollback [<id>] [--with-db] [--auto]` wie Verzeichnis `cmd_rollback`, aber Tausch = `.env`-Zeile auf `digest=` aus `releases/<id>`, `docker compose pull` und `up -d`, `health_warten`, `digest_pruefen`. `dump_fuer <id>` wie Verzeichnis. `--with-db` spielt den Dump nach `up -d` mit `DB_RESTORE_CMD` ein.
- Runner `auto_rollback`: nach rotem Smoke-Test oder rotem `umschalten` (Health oder Digest), wenn `vorher` existiert. Meldung nennt `MIGRATE_CMD`/Migration wie Verzeichnis. Exit 1.
- `status`: laufender Digest je Dienst, `aktuell`, Releases, Backups, offener Zustand, Platz.

- [ ] **Step 1: Failing Tests:**
  - `Smoke rot → Auto-Rollback auf vorigen Digest` → Deploy A grün, `smokeCode(dB, 500)`, Deploy B Exit 1, stderr `/Auto-Rollback/`, `.env` hat `dA`, `aktuell` = ID A.
  - `Health rot → Auto-Rollback` → `health(dB,'unhealthy')`, Exit 1, `.env` hat `dA`.
  - `erster Deploy: Stand von Hand wird <ts>-vorher und ist Rollback-Ziel` → nach Deploy A `vorher` endet auf `-vorher`; `rollback production` → `.env` hat Digest v0.
  - `rollback ohne ID nimmt den vorigen Digest` → nach A und B: `.env` = `dA`.
  - `rollback <id> nimmt den benannten Digest`.
  - `rollback --with-db spielt den Dump von vor dem ablösenden Deploy ein` → `DB_RESTORE_CMD='cat > restored'`, Inhalt = Dump vor Deploy B.
  - `rollback mit ungültiger ID → Exit 1` (`/Form JJJJMMTT/`).
  - `status zeigt laufenden Digest und Releases` → Exit 0, stdout enthält Digest und ID.
- [ ] **Step 2:** FAIL bestätigen.
- [ ] **Step 3:** Umsetzen.
- [ ] **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(deploy): Profil Image, Auto-Rollback und Rollback auf den vorigen Digest`.

### Task 6: Vorlagen und Doku

**Files:**

- Create: `deploy/vorlagen/deploy-image.conf`, `deploy/vorlagen/build-image.yml`, `deploy/image/README.md`
- Modify: `deploy/vorlagen/bin-deploy`, `deploy/README.md`, `lib/deploy-vorlagen.test.mjs`

**Interfaces:**

- `bin-deploy`: `profil()` liest `PROFIL` per `sed -n "s/^PROFIL=['\"]\{0,1\}\([a-z]*\).*/\1/p" deploy.conf`, Standard `verzeichnis`, nur `image|verzeichnis` erlaubt (sonst Exit 2). Die Suche prüft `$d/deploy/$PROFIL/deploy.sh`. Fehlt die Datei im geladenen quality-Stand: `die "quality <sha7> kennt das Profil $PROFIL nicht. Hebe quality im Lockfile an."`.
- `build-image.yml`: Auslöser `push` auf `main` und `workflow_dispatch`; `runs-on: ubuntu-latest`; Actions per SHA wie `adboard-build.yml` (checkout `3d3c42e5…` v7.0.1, login `8aa5831f…` v4.8.0, buildx `f87e5991…` v4.4.1, build-push `c3c9e263…` v7.4.0); `permissions: contents: read, packages: write`; `provenance: false`; Tag nur `${IMAGE}:${{ github.sha }}`; Label `org.opencontainers.image.revision=${{ github.sha }}`; `concurrency: build-${{ github.ref }}`, `cancel-in-progress: true`; Kommentar: Job-Name in `deploy.required_checks` eintragen.
- `deploy-image.conf`: alle Schlüssel aus der Spec mit erfundenen Werten (`*.example.test`), Beispiele für Postgres und MySQL als Kommentar.

- [ ] **Step 1: Failing Tests** in `lib/deploy-vorlagen.test.mjs`:
  - `bin-deploy wählt deploy/image bei PROFIL=image` (Archiv-Stub mit `deploy/image/deploy.sh`, das `echo image` ausgibt).
  - `bin-deploy ohne PROFIL nimmt verzeichnis`.
  - `bin-deploy: altes quality ohne Profil image → klare Meldung` (`/kennt das Profil image nicht/`).
  - `deploy-image.conf lädt für beide Umgebungen` (wie bestehender Test, mit `deploy/image/remote.sh`).
  - `build-image.yml: Tag nur :sha, provenance false, Actions per SHA`.
  - `README Image beschreibt jeden Schlüssel von deploy-image.conf`.
  - Wächter-Tests (IPv4/Login, ssh-Optionen) laufen über `deploy/image` und `deploy/gemeinsam` mit (Assertion: Dateiliste enthält `deploy/image/remote.sh`).
- [ ] **Step 2:** FAIL bestätigen.
- [ ] **Step 3:** Umsetzen. README Image nach Gliederung von `deploy/README.md`: Befehle, Stufen, Zustand, Schlüssel, Umgebungsvariablen, Knopf (gleiches `deploy.yml`), Build-Ort (Vorschlag A, unsicher: Minutenverbrauch nicht gemessen), Rollback, Abbruch, Sicherheit, Repo umstellen, Tests.
- [ ] **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(deploy): Vorlagen und Doku Profil Image`.

### Task 7: Abschlussprüfung

- [ ] **Step 1:** `npm test` → alle grün.
- [ ] **Step 2:** `shellcheck -x deploy/gemeinsam/*.sh deploy/verzeichnis/*.sh deploy/image/*.sh deploy/vorlagen/bin-deploy` → keine Meldung.
- [ ] **Step 3:** `node bin/quality gate --build --secrets` (im Hintergrund, kann > 10 min dauern) → grün.
- [ ] **Step 4:** `superpowers:verification-before-completion`, dann Bericht an René.
