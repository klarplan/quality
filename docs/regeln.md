# Regeln

Jede Regel nennt ihren Beleg. Widerspricht ein Auftrag einer Regel, frag vor dem Bau. Eine Abweichung entscheidet René.
«Entwurf» meint eine Datei in `docs/superpowers/specs/`.

## Gemeinsame Vorlagen

### Andere Repos kopieren von hier

Eine Kopie gehört zur quality-Version im Lockfile des Repos. Eine Änderung hier wirkt dort erst mit dem Paket-Update und einer neuen Kopie. Die Kopien sind am 26.12.2026 verglichen.

| Vorlage                                                | Kopie im Repo                       | Stand der Kopien                                                                                                |
| ------------------------------------------------------ | ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `deploy/vorlagen/bin-deploy`                           | `bin/deploy`                        | in jedem Repo mit `bin/deploy` gleich                                                                           |
| `deploy/vorlagen/deploy.yml`                           | `.github/workflows/deploy.yml`      | unverändert, ausser: `mcp-servers` weicht bewusst ab (Kopf der Datei), `resplan` nutzt andere Anführungszeichen |
| `deploy/vorlagen/build-image.yml`                      | `.github/workflows/build-image.yml` | je Repo angepasst                                                                                               |
| `deploy/vorlagen/deploy.conf`, `deploy-image.conf`     | `deploy.conf`                       | je Repo ausgefüllt                                                                                              |
| `examples/ci-*.yml`                                    | `.github/workflows/quality.yml`     | je Repo angepasst                                                                                               |
| `configs/pint.json`, `configs/mypy.ini`                | gleicher Name in der Komponente     | Kopie, weil beide Werkzeuge keine Vererbung kennen (README, «Konfiguration»)                                    |
| `configs/phpstan/base.neon`, `ruff.toml`, `tsconfig.*` | keine                               | per `includes` oder `extends` eingebunden, eine Änderung wirkt mit dem Paket-Update                             |
| `skills/`, `hooks/`                                    | keine                               | als Plugin verteilt. Eine neue Versionsnummer auf `main` erreicht alle Konten (README, «Claude-Code-Plugin»)    |

- `deploy.yml` bleibt für beide Profile dieselbe Datei und heisst im Repo genau so. Der Job-Start-Hook weist jeden anderen Namen ab. Beleg: `lib/deploy-vorlagen.test.mjs`, `runner/deploy/job-started.sh`.
- Ein neuer Schlüssel in `deploy.conf` steht auch in der README des Profils. Beleg: `lib/deploy-vorlagen.test.mjs`, Abschnitt «Doku».

### Verträge mit agent-desk

- **Gate:** Das Board ruft `quality gate` auf und setzt `CC_INTEGRATION_BASE`. Exit 0 heisst grün. Beleg: `lib/gate.mjs`, `bin/gate.test.mjs`; in agent-desk `cc/launcher.py`.
- **Stop-Hook:** Er erkennt die Session des Managers an der ersten Zeile der `WORKER.md`. Den Text schreibt agent-desk (`templates/koordination.md`, `templates/regie.md`): `# Manager-Instruktionen`, in älteren Dateien `# Koordinations-Instruktionen`. Ändert eine Seite die Zeile, muss die andere nachziehen. Beleg: `koordinationsSession()` in `hooks/stop-gate.mjs`.
- **Deploy-Runner:** `ziele.conf` und `repo-ziele.conf` liegen in agent-desk unter `doc/deploy-runner/`. Das Format bestimmt `runner/deploy/schluessel-lib.sh`. Beleg: Kopf dieser Datei.
- **Deploy-Standard:** Die neun Stufen und vier Befehle folgen `doc/deploy-standard.md` in agent-desk. Beleg: `deploy/README.md`.

## Pflicht

### Paket

- Der Runner läuft ohne Laufzeit-Abhängigkeit. Werkzeuge stehen nur in `devDependencies`. Eine Composer-Installation hat kein `node_modules`. Beleg: `package.json`, Kopf von `lib/yaml.mjs`.
- `quality.yml` und TOML lesen die eigenen Leser `lib/yaml.mjs` und `lib/toml.mjs`. Unbekannte Syntax lehnt der YAML-Leser ab, statt sie zu raten. Beleg: `lib/yaml.test.mjs`.
- Alle Manifeste nennen dieselbe Version. Beleg: `configs/configs.test.mjs`.
- CLI und Hooks enden nach einer Ausgabe mit `exitAfterFlush`. `process.exit()` allein verliert Text in einer Pipe. Beleg: `lib/exit.test.mjs`.
- `.mjs`-Dateien tragen ihre Typen als JSDoc, gemeinsame Formen liegen in `lib/types.mjs`. Beleg: `tsconfig.json`, README, «Entwicklung».
- PHPStan bekommt je Checkout einen eigenen Cache im System-Temp. Beleg: `lib/phpstan-cache.test.mjs`; René, 21.11.2026.

### Gate

- Eine unklare Lage ist nie grün: offener Merge, unbekannte Basis, fehlende Pflicht-Checks. Beleg: `bin/gate.test.mjs`, `lib/deploy-check.test.mjs`.
- Im Gate läuft jeder Teil, auch nach einem roten Teil. Beleg: `bin/gate.test.mjs`.
- `quality gate` fährt die Stufe `task`. Den Build gibt es nur mit `--build`, den Secret-Scan nur mit `--secrets`. Beleg: René, 14.11.2026 (Entwurf `2026-11-14-quality-gate-design.md`).
- `deploy-check` zählt den Check `quality` immer mit, wenn die Ersatzliste aus `quality.yml` gilt. Beleg: `lib/deploy-check.test.mjs`; René (Entwurf `2026-11-24-deploy-check-pflicht-checks-aus-repo-design.md`).
- Hook und Tamper-Check fragen dieselbe Liste und dieselbe Funktion: `PROTECTED_PATHS` und `configLoosenings` in `guards/tamper.mjs`. Führ keine zweite Liste. Beleg: `hooks/protect-paths.mjs`.
- `quality.yml` schärfen braucht keinen Trailer, lockern braucht einen. Beleg: `guards/tamper-config.test.mjs`; René, 15.11.2026 (Entwurf `2026-11-15-quality-yml-schaerfen-design.md`).
- Der PostToolUse-Hook schweigt bei einer Lücke im Setup, der Stop-Hook meldet sie. Beleg: `hooks/post-edit.test.mjs`, `hooks/stop-gate.test.mjs`; René, 30.11.2026.

### Workflows und Vorlagen

- Jede fremde Action steht auf einem Commit-SHA. Beleg: `lib/workflows.test.mjs`, `lib/deploy-vorlagen.test.mjs`.
- Jeder Job hat `timeout-minutes`, auch in `examples/` und `deploy/vorlagen/`. Beleg: `lib/workflows.test.mjs`.

### Deploy und Runner

- Der Build läuft gemischt: Node auf dem Runner, composer auf dem Ziel. Beleg: René, 30.11.2026 (`deploy/README.md`, «Build: gemischt»).
- Ein Image baut der Workflow des Repos auf `ubuntu-latest`, nicht die Bibliothek und nicht `quality-runner`. Beleg: René, 30.11.2026 (`deploy/image/README.md`, «Wo das Image entsteht»).
- Vor jeder Migration steht ein voller, geprüfter Dump, wenn das Repo `DB_DUMP_CMD` setzt. Beleg: `lib/deploy-verzeichnis.test.mjs`, `lib/deploy-image.test.mjs`; René (Entwurf `2026-12-01-backup-nur-bei-migration-design.md`).
- Rollbacks laufen auf dem eigenen Runner mit Label `deploy-rollback`. Beleg: `lib/deploy-vorlagen.test.mjs`; René, 01.12.2026.
- Ein Job bekommt nur den Schlüssel des einen Ziels, das er braucht. Beleg: `lib/runner-deploy-schluessel.test.mjs`; Entwurf `2026-12-11-mehrere-ziele-je-repo-design.md`.
- Die SSH-Härtung ist in `runner/provision.sh` und `runner/deploy/provision.sh` gleich. Ändere beide zusammen. Beleg: `lib/runner-deploy-provision.test.mjs`.

## Verboten

- **Keine Adresse, kein Login und kein Host-Key eines echten Ziels.** Das Repo ist öffentlich. Beleg: `lib/runner-deploy-ziele.test.mjs`, `lib/deploy-vorlagen.test.mjs`.
- **Kein Versions-Commit von Hand.** Nur `scripts/release.mjs` hebt die Version, und nur auf grünem `main`. Beleg: `lib/release.test.mjs`; README, «Release von quality».
- **Kein Umgehen des Gates:** keine Suppression, kein stillgelegter oder gelöschter Test, keine grössere Baseline. Ein Agent setzt den Trailer `Quality-Exception(<regel>)` nie von sich aus, er braucht Renés OK. In Projekten mit Manager darf dieser `test.deleted` und `test.assertions-removed` freigeben, wenn Renés freigegebener Plan die Funktion entfernt und der Manager die Liste der entfernten Tests selbst gegen den Plan geprüft hat. Beleg: `guards/tamper.test.mjs`, `guards/tamper-trailer.test.mjs`, `skills/quality-workflow/SKILL.md`; René, 23.12.2026 (agent-desk `templates/regie.md`).
- **Kein `tmpDir` und kein `level` in `configs/phpstan/base.neon`.** Das Level kommt aus `quality.yml`. Beleg: `configs/configs.test.mjs`.
- **Keine Rückfrage, kein `ssh -t`, kein `ssh-keyscan` und keine Host-Key-Option in `deploy/`.** Beleg: `lib/deploy-vorlagen.test.mjs`.
- **Keine Datei aus `security-audit/` in der Verteilung.** Beleg: `lib/distribution.test.mjs`.
- **Kein Hook, der im Stop eine Datei ändert.** Der Stop-Hook prüft nur. Beleg: `hooks/stop-gate.test.mjs`.

## Vorbilder im Code

- Neuer Stack-Adapter: `stacks/python.mjs` mit `stacks/python.test.mjs`.
- Test für einen Abschnitt eines Bash-Skripts: `lib/runner-journald.test.mjs` schneidet den Abschnitt aus und führt ihn mit Ersatzbefehlen aus.
- Test der Deploy-Bibliothek ohne Server: `lib/deploy-test-hilfe.mjs`, für Docker `lib/deploy-test-docker.sh`.
- Prüfung einer CLI über den echten Prozess: `bin/gate.test.mjs`.
- Netz-Zugriff mit Prüfsumme und klarer Fehlermeldung: `ensureGitleaks()` in `lib/gitleaks.mjs`.
- Skill mit eigenen Skripten und Tests: `skills/code-audit/`.
