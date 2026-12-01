# Rollback-Runner mit Label `deploy-rollback`

## Zweck

Der Deploy-Runner nimmt genau einen Job gleichzeitig. GitHub verteilt wartende Jobs nicht in Reihenfolge.
Der Prod-Rollback adboard (Run 46529166655) wartete darum über 9 Minuten hinter drei später erstellten Jobs.
René hat am 01.12.2026 Option B entschieden: ein zweiter Runner nur für Rollbacks.
Ziel: Ein Rollback startet in unter 30 s, auch während ein Deploy läuft.

## Ansätze

- **A (gewählt):** `runner-loop.sh` parametrisieren, zweite Unit-Datei. Der bestehende Dienst ändert sich nicht. Kleinster Rollout.
- B: systemd-Template `deploy-runner@.service`. Benennt den laufenden Dienst um. Grösserer Rollout.
- C: Skripte kopieren. Doppelte Sicherheitslogik, verworfen.

## Umsetzung

| Datei                                          | Änderung                                                                                                      |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `runner/deploy/runner-loop.sh`                 | `RUNNER_USER`, `RUNNER_LABEL`, `RUN_DIR` mit Vorgabe `deploy`. `rolle_pruefen` lässt nur zwei Paare zu.       |
| `runner/deploy/deploy-runner-rollback.service` | Neu. `deploy-rb`, Label `deploy-rollback`, Verzeichnis `/opt/deploy-runner/run-rollback`.                     |
| `runner/deploy/rollback-schluessel.sh`         | Neu, als root. Kopiert `ziel-*`, `config`, `known_hosts` von `deploy` nach `deploy-rb` (0600, Ordner 0700).   |
| `runner/deploy/provision.sh`                   | User `deploy-rb`, zweiter Dienst, Aufruf von `rollback-schluessel.sh`, Rechte-Prüfung für beide User.         |
| `runner/deploy/job-started.sh`                 | Rolle aus `id -un`. `deploy-rb` verlangt `inputs.aktion == rollback`. Abweisung beendet nur den eigenen User. |
| `deploy/vorlagen/deploy.yml`                   | `runs-on: ${{ inputs.aktion == 'rollback' && 'deploy-rollback' \|\| 'deploy' }}`                              |

Entscheide im Detail:

- Die Rolle im Hook kommt aus dem echten User, nicht aus einer Variable. Ein Job kann sie so nicht fälschen.
- Der Runner `deploy` lässt `rollback` weiter zu. Die `deploy.yml` der Repos ohne Routing schicken Rollbacks bis zu ihrem Folgetask dorthin.
- `rollback-schluessel.sh` ist ein eigenes Skript. `provision.sh` startet die Dienste neu und bricht so einen laufenden Deploy ab.
- `concurrency` je Umgebung bleibt. Ein Rollback auf dieselbe Umgebung derselben Repo wartet weiter auf deren Deploy.
- Die GitHub-Doku («Context availability») erlaubt für `jobs.<job_id>.runs-on` die Kontexte `github, needs, strategy, matrix, vars, inputs`. Ein JIT-Label ist ein normales Label. Den Beleg im Betrieb liefert die Abnahme.

## Rollout (agent-desk-Task, nur mit Renés OK)

1. Neue quality-Version auf die VM `deploy-runner` bringen, als root `bash provision.sh` aus `runner/deploy`.
   Achtung: Der Lauf startet `deploy-runner` neu. Vorher prüfen, dass kein Deploy läuft.
2. `ziele.conf` muss für `deploy-rb` lesbar sein.
3. `sudo -u deploy -H bash /opt/deploy-runner/login-test.sh` und `sudo -u deploy-rb -H bash /opt/deploy-runner/login-test.sh`: alle Ziele OK.
4. In GitHub (Org standout-ch, Runner) erscheint ein zweiter Runner mit Label `deploy-rollback`.
5. Nach jedem späteren `ziel-schluessel.sh`: als root `bash /opt/deploy-runner/rollback-schluessel.sh`.

## Abnahme im Wegwerf-Repo

Vorbereitung: Wegwerf-Repo in standout-ch mit der neuen Vorlage als `.github/workflows/deploy.yml`.
Ein langer Deploy entsteht mit einem Ziel `lokal` und einem `BUILD_LOKAL` wie `sleep 300`.

1. **Rollback neben Deploy.** `aktion: deploy` starten. Sobald der Job läuft, in einem zweiten Repo (oder anderer Umgebung) `aktion: rollback` starten.
   - Erwartet: Der Rollback-Job startet in unter 30 s auf einem Runner `deploy-rollback-runner-*`.
   - Messen: `gh api repos/<org>/<repo>/actions/runs/<id>/jobs` → `started_at − created_at`.
   - Gleiche Umgebung derselben Repo wartet wegen `concurrency`. Das ist gewollt und kein Fehler.
2. **Abweisung trifft nur den eigenen Runner.** Auf `main` des Wegwerf-Repos `deploy.yml` kurz mit `runs-on: deploy-rollback` fest verdrahten. Dann `aktion: deploy` starten, während auf `deploy` ein langer Deploy läuft.
   - Erwartet: Job auf `deploy-rollback` abgewiesen, im Log «Rollback-Runner, Aktion: 'deploy'».
   - Erwartet: Im Journal `logger -t deploy-runner` steht «Lauf abgewiesen (deploy-rb)».
   - Erwartet: Der Deploy auf `deploy` läuft ohne Unterbruch zu Ende.
   - Danach: `deploy.yml` auf die Vorlage zurücksetzen.
3. **Speicher.** Während Schritt 1 `free -m` auf der VM beobachten. Die VM hat 1 vCPU, 2 GB RAM und 2 GB Swap.

## Nicht in diesem Task

- Keine Änderung auf der VM. Kein Deploy.
- `doc/deploy-runner.md` in agent-desk und die `deploy.yml` der Repos ziehen eigene Folgetasks nach.
