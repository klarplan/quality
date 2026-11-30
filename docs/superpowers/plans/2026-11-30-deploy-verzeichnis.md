# Deploy-Bibliothek Profil «Verzeichnis» Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eine Bash-Bibliothek im quality-Paket deployt ein Repo nach dem Profil «Verzeichnis» mit neun Stufen und vier Befehlen.

**Architecture:** `deploy/verzeichnis/deploy.sh` läuft auf dem Runner (oder lokal im Notweg) und ruft `remote.sh` auf dem Ziel auf. Der Transport ist SSH über einen Alias oder `lokal` (Tests). Ein Repo liefert nur `deploy.conf` und ein dünnes `bin/deploy`.

**Tech Stack:** bash 3.2-kompatibel (macOS) und bash 5 (Linux), rsync ≥ 3.1, curl, jq, git; Tests mit `node:test` (Node 24).

**Spec:** `docs/superpowers/specs/2026-11-30-deploy-verzeichnis-design.md`

## Global Constraints

- quality ist öffentlich: keine echten Hosts, Logins, IPs, Pfade oder Host-Keys in `deploy/`. Tests nutzen `*.example.test` und `localhost`.
- Kein `ssh -t`, keine interaktive Rückfrage, kein `ssh-keyscan`, keine eigenen Host-Key-Optionen.
- Ausgeliefert wird `git archive`, nie der Arbeitsbaum.
- `KEEP_RELEASES` Standard 5 und zählt das laufende Release mit.
- Gate: `quality deploy-check HEAD --wait 900`.
- `deploy` und `rollback` ohne `GITHUB_ACTIONS=true` nur mit `DEPLOY_NOTFALL="<Grund>"`.
- Workflow-Vorlage: Dateiname `deploy.yml`, nur `workflow_dispatch`, `runs-on: [self-hosted, deploy]`.
- Texte und Kommentare nach den Schreibregeln in CLAUDE.md (Deutsch, kurze Sätze, aktiv).
- `shellcheck` auf alle Skripte ohne Befund.

## Review Focus

1. Abbruch zwischen den zwei `mv` (Neustart 03:00): nächster Lauf stellt `LIVE` wieder her (Test in Task 5).
2. Erster Deploy ohne laufende Instanz: Stage ohne `--link-dest`, kein Rollback-Ziel; roter Smoke meldet das klar (Test in Task 4).
3. Zwei Läufe gleichzeitig auf dieselbe Umgebung: der zweite bricht am Lock ab (Test in Task 5).
4. `rollback` auf eine unbekannte Release-ID: Abbruch, Ziel unverändert (Test in Task 4).
5. Leeres `DB_DUMP_CMD`: Backup und `--with-db` melden «keine DB» statt still zu scheitern (Test in Task 4).

---

## Verzeichnisse auf dem Ziel

```
BASIS/
  releases/<id>/        Release-Verzeichnisse (symlink: alle; mv: alle ausser dem laufenden)
  current -> releases/<id>   nur UMSCHALTEN=symlink
  shared/               Ziel der SHARED_PATHS
  backups/<id>/db.sql.gz
  .deploy/remote.sh, deploy.conf, umgebung.env, umschalten (Zustand), lock/, log/
LIVE                    nur UMSCHALTEN=mv: fester Pfad der laufenden Instanz
```

Release-ID: `<TS>-<sha7>`, `TS` = `date +%Y%m%d-%H%M%S` oder `DEPLOY_TS` (Tests).

## Umgebungsvariablen der Bibliothek

| Variable                                                                                    | Bedeutung                                             |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `DEPLOY_REPO`                                                                               | Wurzel des Repos, Standard `$PWD`                     |
| `DEPLOY_TS`                                                                                 | fester Zeitstempel (Tests)                            |
| `QUALITY`                                                                                   | Befehl für das Gate, Standard `<quality>/bin/quality` |
| `DEPLOY_NOTFALL`                                                                            | Grund für einen lokalen Lauf                          |
| `GITHUB_ACTIONS`, `GITHUB_ACTOR`, `GITHUB_SERVER_URL`, `GITHUB_REPOSITORY`, `GITHUB_RUN_ID` | Auslöser im Manifest                                  |

---

### Task 1: deploy-check ohne gh

**Files:**

- Modify: `lib/deploy-check.mjs` (`ghApi`)
- Test: `lib/deploy-check.test.mjs`

**Interfaces:**

- Produces: `export function githubApi(path: string, opt?: { env?, exec? }): any`. Nimmt `gh api`. Fehlt `gh` (ENOENT) und ist `GH_TOKEN` oder `GITHUB_TOKEN` gesetzt, nimmt es `curl` gegen `https://api.github.com/<path>`. Fehler haben die Form `<message> (HTTP <code>)` wie bei gh, damit `isUnknownCommit` und `isPlanWithoutRulesets` weiter greifen.

- [ ] Step 1: Tests `githubApi: ohne gh nimmt curl mit Token`, `githubApi: ohne gh und ohne Token meldet beides`, `githubApi: HTTP 422 von curl endet als (HTTP 422)`. `exec` ist ein Fake, der für `gh` ENOENT wirft und für `curl` Body plus Statuszeile liefert.
- [ ] Step 2: `node --test lib/deploy-check.test.mjs` → FAIL (`githubApi` fehlt).
- [ ] Step 3: Implementieren. curl mit `-sS -H "Authorization: Bearer …" -H "Accept: application/vnd.github+json" -w '\n%{http_code}'`. Token nicht in die Befehlszeile: Header über `-H @-` von stdin.
- [ ] Step 4: Test → PASS. Step 5: Commit `feat(deploy-check): Rückfall auf curl, wenn gh fehlt`.

### Task 2: Gerüst, Konfiguration, Preflight, Gate, Notweg

**Files:**

- Create: `deploy/verzeichnis/deploy.sh`, `deploy/verzeichnis/lib.sh`, `deploy/verzeichnis/remote.sh` (nur `preflight`)
- Create: `deploy/test-hilfe.mjs` (Fixture), `deploy/verzeichnis.test.mjs`
- Modify: `package.json` (`files` + `deploy`, Test-Glob + `'deploy/*.test.mjs'`)

**Interfaces:**

- Produces (Bash): `deploy.sh <check|deploy|rollback|status> <staging|production> [<release-id>] [--with-db] [--dry-run]`. Exit 0 ok, 1 Fehler, 2 Aufruf falsch.
- Produces (lib.sh): `load_conf <umgebung>` setzt `ZIEL BASIS URL UMSCHALTEN LIVE KEEP_RELEASES …`; `ziel <subcmd> [args]` führt `remote.sh` aus (lokal: `bash`, sonst `ssh -o BatchMode=yes "$ZIEL"`); `ziel_rsync <args> <quelle> <pfad>`; `push_tools`.
- Produces (test-hilfe.mjs): `async fixture({ umschalten: 'mv'|'symlink' }) → { repo, basis, live, commit(files: Record<string,string>), run(args: string[], env?) → Promise<{code, stdout, stderr}>, server: { url, close() } }`. Repo hat `origin` als Bare-Repo, `deploy.conf` mit `ZIEL=lokal`, Fake-`quality` (Exit über Datei `gate-rot` im Fixture steuerbar). Der HTTP-Server antwortet mit dem Code aus der Datei `status` der laufenden Instanz.

- [ ] Step 1: Tests: `preflight weist schmutzigen Arbeitsbaum ab` (Exit 1, stderr enthält `uncommittete Änderungen`, `basis/releases` fehlt), `preflight weist HEAD != origin/main ab`, `gate rot bricht ab, Ziel unverändert`, `deploy ohne GITHUB_ACTIONS und ohne DEPLOY_NOTFALL wird abgewiesen`, `check läuft lokal ohne DEPLOY_NOTFALL`, `unbekannte Umgebung → Exit 2`.
- [ ] Step 2: `node --test deploy/verzeichnis.test.mjs` → FAIL.
- [ ] Step 3: Implementieren. Pflichtschlüssel fehlen → `die "deploy.conf: <KEY> ist leer"`. Remote-Preflight: Werkzeuge (`rsync tar gzip`), Platz, `BASIS` beschreibbar.
- [ ] Step 4: PASS, `shellcheck deploy/verzeichnis/*.sh` ohne Befund. Step 5: Commit.

### Task 3: Build, Stage, Prüfung, Umschalten, Protokoll, status

**Files:**

- Modify: `deploy/verzeichnis/lib.sh`, `deploy/verzeichnis/remote.sh`, `deploy/verzeichnis/deploy.sh`
- Test: `deploy/verzeichnis.test.mjs`

**Interfaces:**

- Produces (remote.sh): `stage <id>` (SHARED_PATHS verlinken, COPY_PATHS kopieren, `BUILD_ZIEL`), `verify <id>`, `umschalten <id>`, `status`, `prune`. Datei `.deploy/vorher` hält die ID des vorigen Release.
- `RELEASE`-Manifest, Zeilen `schluessel=wert`: `release`, `commit`, `umgebung`, `zeit` (UTC ISO), `ausloeser`, `gate`.

- [ ] Step 1: Tests je Modus (`mv`, `symlink`): `deploy tauscht das Release`: laufende Instanz enthält neue Datei, `RELEASE` hat `commit=<sha>`, Arbeitsbaum-Datei, die nicht committet ist, fehlt im Release. `production setzt Tag deploy/production/<id> im origin`. `KEEP_RELEASES: nach 7 Deploys liegen 5 Releases` (`DEPLOY_TS` je Lauf). `status zeigt laufendes Release und Liste`. `BUILD_LOKAL läuft im Export, BUILD_ZIEL im Stage` (Befehle schreiben je eine Markerdatei).
- [ ] Step 2: FAIL.
- [ ] Step 3: Implementieren. Export: `git archive <sha> | tar -x -C <tmp>`. Stage: `rsync -a --delete --link-dest=<laufend>` (ohne laufende Instanz ohne `--link-dest`). Umschalten in einem Ziel-Prozess mit `trap '' HUP PIPE`, Ausgabe auch in `.deploy/log/<id>.log`. Symlink atomar: `ln -s releases/<id> current.neu` und `mv -f` mit `-T` (GNU) bzw. `-h` (BSD), erkannt per Probe. Wartungsmodus nur, wenn `MIGRATIONS_CMD` > 0 meldet.
- [ ] Step 4: PASS, shellcheck. Step 5: Commit.

### Task 4: Backup, Smoke-Test, Auto-Rollback, rollback

**Files:**

- Modify: `deploy/verzeichnis/*.sh`
- Test: `deploy/verzeichnis.test.mjs`

**Interfaces:**

- Produces (remote.sh): `backup <id>` (`DB_DUMP_CMD | gzip` nach `backups/<id>/db.sql.gz`, prüft `DB_DUMP_ENDE`), `rollback [<id>] [--with-db]`.

- [ ] Step 1: Tests: `roter Smoke-Test schaltet automatisch zurück` (Exit 1, laufende Instanz = vorige ID, stderr enthält `Auto-Rollback`). `roter Smoke-Test beim ersten Deploy meldet: kein voriges Release`. `rollback auf benanntes Release` (drei Deploys, `rollback production <id1>` → läuft id1). `rollback auf unbekannte ID bricht ab, Ziel unverändert`. `Backup bricht ab bei unvollständigem Dump` (Fake-Dump ohne Endzeile). `rollback --with-db warnt und spielt Dump ein` (Fake-Restore schreibt stdin in Datei; stderr enthält `Alle Daten seit dem Deploy gehen verloren`). `ohne DB_DUMP_CMD meldet --with-db: keine DB konfiguriert`.
- [ ] Step 2: FAIL. Step 3: Implementieren. Step 4: PASS, shellcheck. Step 5: Commit.

### Task 5: Abbruch-Sicherheit

**Files:** `deploy/verzeichnis/remote.sh`, Test in `deploy/verzeichnis.test.mjs`

- [ ] Step 1: Tests: `halber Tausch (mv) wird beim nächsten Lauf repariert`: Fixture legt `.deploy/umschalten` mit `neu=<b> alt=<a>` an, `LIVE` fehlt, `releases/<a>` liegt da → nächster `status` oder `deploy` stellt `LIVE` aus `<a>` her und meldet es. `offener Zustand mit vorhandener LIVE bricht deploy ab mit Hinweis auf rollback`. `zweiter Lauf bricht am Lock ab` (`.deploy/lock` liegt schon, Exit 1, Meldung nennt Lock).
- [ ] Step 2–5: FAIL, implementieren (Lock per `mkdir`, Freigabe per `trap EXIT` im Ziel-Prozess), PASS, Commit.

### Task 6: Vorlagen und Wächter

**Files:**

- Create: `deploy/vorlagen/bin-deploy`, `deploy/vorlagen/deploy.conf`, `deploy/vorlagen/deploy.yml`, `deploy/vorlagen.test.mjs`
- Modify: `quality.yml` (`tamper.ignore` + `deploy/vorlagen/`)

**Interfaces:**

- `bin-deploy` sucht die Bibliothek in `$QUALITY_DIR`, `vendor/standout/quality`, `node_modules/@standout/quality`. Sonst liest es die SHA von `standout/quality` aus `composer.lock` (`source.reference`, Rückfall `dist.reference`) bzw. `@standout/quality` aus `package-lock.json` (`resolved` mit `#<sha>`) per `jq` und lädt `https://github.com/klarplan/quality/archive/<sha>.tar.gz` nach `${TMPDIR}`. Die SHA muss 40 Hex-Zeichen haben.

- [ ] Step 1: Tests: `deploy.yml hat nur workflow_dispatch`, `runs-on ist [self-hosted, deploy]`, `Eingaben umgebung, aktion, bestaetigung`, `production ohne bestaetigung=production bricht ab` (Prüf-Schritt mit bash ausführen wie in `lib/ci-vorlagen.test.mjs`), `bin-deploy findet die SHA in composer.lock` (Download per Fake-`curl` im PATH), `bin-deploy lehnt SHA mit falschem Format ab`, `deploy.conf-Vorlage lädt mit load_conf ohne Fehler`. Wächter `deploy/ enthält keine IPv4 und keinen Login user@host ausser *.example.test` (Muster wie `lib/runner-deploy-ziele.test.mjs`).
- [ ] Step 2–5: FAIL, implementieren, PASS, Commit.

### Task 7: Doku

**Files:** Create `deploy/README.md`; Test in `deploy/vorlagen.test.mjs`

- [ ] Step 1: Test `README beschreibt jeden Schlüssel der deploy.conf-Vorlage` (jeder `KEY=` der Vorlage kommt als `` `KEY` `` im README vor).
- [ ] Step 2: FAIL. Step 3: README: Vertrag, neun Stufen, Verzeichnisse, alle Schlüssel mit Standard, Build gemischt, Workflow, Notweg, Rollback, Abbruch-Tabelle, Einbindung in ein Repo. Step 4: PASS. Step 5: Commit.

### Task 8: Abschluss

- [ ] `npm test` grün.
- [ ] Gate im Hintergrund: `npm ci --no-audit --no-fund --loglevel=error && node bin/quality gate --build --secrets` grün.
- [ ] `git archive HEAD | tar -t | grep '^deploy/'` zeigt die Bibliothek.
