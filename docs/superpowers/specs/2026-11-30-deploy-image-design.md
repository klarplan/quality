# Design: Deploy-Bibliothek Profil «Image» (Schritt 3a)

Stand: 30.11.2026. Von René freigegeben am 30.11.2026 (Plan-Freigabe).

## Kontext

Im quality-Paket liegt nur das Profil «Verzeichnis» (`deploy/verzeichnis`, v0.2.43).
Ohne das Profil «Image» starten sechs Umstellungen nicht: adboard, resplan, mcp-stack, connector-stack.
Grundlage: `doc/deploy-standard.md` (agent-desk), Abschnitte 1–3 und 6, Entscheid 5.
Vorlagen: `mcp-stack/scripts/deploy.sh` (Dienste aus dem Stack, Digest-Prüfung, Health-Wait, Box-Vorflug)
und adboard `ads-cockpit/deploy/adboard-stack/deploy-cockpit.sh` (Digest in `.env`, Pull mit Retry).
Grenzen: kein Deploy, keine Änderung auf der Box, keine Hosts/Logins im Repo.

## Vorschlag zur offenen Frage «Wo wird das Image gebaut?»

Kernpunkt: Die Bibliothek baut kein Image. Sie verlangt nur `ghcr.io/<owner>/<image>:<sha>` mit Label
`org.opencontainers.image.revision=<sha>`. Der Ort des Builds blockiert Schritt 3a darum nicht.

| Weg                                                                                                                  | Trade-off                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A: Build-Workflow je Repo auf `ubuntu-latest`, Auslöser Push auf `main` (Muster `adboard-build.yml` ohne Deploy-Job) | kein eigener Server, x86 nativ, GHA-Cache; verbraucht Actions-Minuten (Free-Plan, 2000/Monat, Überlauf am 18.08.2026)                                                                            |
| B: Build-Job auf `quality-runner`                                                                                    | Docker ist dort; aber derselbe Host führt PR-Code mit `NOPASSWD:ALL` aus und könnte Build-Cache oder Daemon vergiften. Der Standard hat den Host für Schlüssel aus genau diesem Grund verworfen. |
| C: Rootless BuildKit auf `deploy-runner`                                                                             | ein Ort, kein root; aber 1 vCPU/2 GB, webpack hat dort schon OOM ausgelöst. Bräuchte CPX22.                                                                                                      |

Empfehlung: **A**. Der Build-Job steht in `deploy.required_checks`. So wartet das Gate (`deploy-check --wait 900`) auch auf das Image.
Unsicher: Den heutigen Minutenverbrauch der Org habe ich nicht gemessen. Schritt 3 misst ihn vor dem Einschalten.
Die Vorlage `deploy/vorlagen/build-image.yml` liefert diesen Workflow (Actions per SHA gepinnt, `--provenance=false`, Tag `:<sha>`, Label revision).

## Aufbau

Neue Dateien:

- `deploy/image/deploy.sh` – Einstieg, wie `deploy/verzeichnis/deploy.sh`.
- `deploy/image/lib.sh` – Runner-Seite: Stufen, Befehle.
- `deploy/image/remote.sh` – Box-Seite, pro Lauf nach `<STACK>/.deploy/lauf/<id>/` kopiert, danach entfernt (Muster Verzeichnis).
- `deploy/gemeinsam/lokal.sh` – aus `deploy/verzeichnis/lib.sh` herausgelöst: `args_lesen`, `notweg_pruefen`, `preflight_lokal` (Git-Teil), `gate`, `smoke`, `ausloeser`, `protokoll`, `ascii`.
  Verzeichnis sourct die Datei danach auch. Die bestehenden Verzeichnis-Tests müssen unverändert grün bleiben.
  Grund: Der Standard verwirft Kopien, weil sie auseinanderlaufen.
- `deploy/image/README.md` – Doku wie `deploy/README.md`; `deploy/README.md` verweist auf beide Profile.
- `deploy/vorlagen/deploy-image.conf`, `deploy/vorlagen/build-image.yml`.
- `lib/deploy-image.test.mjs`, Fixture-Erweiterung in `lib/deploy-test-hilfe.mjs`.

Geänderte Vorlagen:

- `deploy/vorlagen/bin-deploy` liest `PROFIL=image|verzeichnis` aus `deploy.conf` (Standard `verzeichnis`). Bestehende Kopien in calcup, standout, mautic laufen unverändert weiter.
- `deploy/vorlagen/deploy.yml` gilt für beide Profile. Eingaben und Ablauf sind gleich. Ein Test belegt das. (Meine Entscheidung: keine zweite, fast gleiche Datei.)

## `deploy.conf` (Profil Image)

| Schlüssel                                       | Bedeutung                                                                                                              |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `PROFIL=image`                                  | wählt die Bibliothek                                                                                                   |
| `<UMG>_ZIEL`, `<UMG>_STACK`, `<UMG>_URL`        | SSH-Alias, Compose-Ordner auf der Box, Adresse für den Smoke-Test                                                      |
| `IMAGE`                                         | `ghcr.io/standout-ch/<name>`                                                                                           |
| `DIGEST_VAR`                                    | Variable in `<STACK>/.env`, die Compose liest (z. B. `ADBOARD_DIGEST`). Die Bibliothek ersetzt atomar nur diese Zeile. |
| `COMPOSE_LOKAL`                                 | optional: Compose-Datei im Repo; Preflight vergleicht sie per md5 mit der Box (Lehre mcp-stack 05.11.2026)             |
| `HEALTH_TIMEOUT`                                | Standard 120 s                                                                                                         |
| `KEEP_RELEASES`, `KEEP_BACKUPS`                 | Standard 5                                                                                                             |
| `DB_DUMP_CMD`, `DB_DUMP_ENDE`, `DB_RESTORE_CMD` | Dump nach stdout; Ende-Text: Postgres `PostgreSQL database dump complete`, MySQL `Dump completed`                      |
| `MIGRATIONS_CMD`                                | gibt Zahl anstehender Migrationen aus; sieht `DEPLOY_REF=<image>@<digest>`. Leer mit DB → Dump immer.                  |
| `MIGRATE_CMD`                                   | optional nach `up -d` (adboard migriert beim Start, dann leer)                                                         |
| `QUIESCE_CMD`, `RESUME_CMD`, `NACH_UP_CMD`      | Hooks; z. B. Log-Archiv (mcp-stack), Nachzieh-Sync (adboard)                                                           |
| `SMOKE_CHECKS`                                  | wie Verzeichnis                                                                                                        |

Die Dienste kommen aus `docker compose config` auf der Box (alle Dienste mit diesem Image), nie aus einer Liste. Lehre aus `meta-scheduler` am 18.08.2026.

## Die neun Stufen

1. **Preflight:** Git wie Verzeichnis. Box: docker, compose, Sperre, offener Zustand, Speicher ≥ 1 GB und Platte ≥ 3 GB (Werte aus mcp-stack), optional md5 der Compose-Datei.
2. **Gate:** `quality deploy-check HEAD --wait 900` (gemeinsam).
3. **Build/Artefakt:** Auf der Box `docker pull <image>:<sha>` mit 3 Versuchen (adboard). Digest aus `RepoDigests`, Label revision muss `<sha>` sein. Fehlt das Image: Abbruch mit Hinweis auf den Build-Workflow.
   Meine Entscheidung: Die Box löst Tag → Digest auf, nicht der Runner. Die Box hat den GHCR-Lesezugang schon. Der Runner bräuchte sonst je Paket eine Freigabe, bei mcp-stack für fremde Repos.
4. **Backup:** `MIGRATIONS_CMD` > 0 (oder leer) und `DB_DUMP_CMD` gesetzt → Dump nach `.deploy/<name>/backups/<id>/db.sql.gz`. Ohne `DB_DUMP_ENDE` in der letzten Zeile: Abbruch vor dem Start.
5. **Stage:** `docker compose pull <dienste>` mit dem neuen Digest in einer Temp-`.env`. Laufende Container bleiben.
6. **Prüfung:** Release-Eintrag `.deploy/<name>/releases/<id>` mit `release, commit, image, digest, umgebung, zeit, ausloeser, gate`. Anzeige der anstehenden Migrationen.
7. **Umschalten:** `.deploy/umschalten` schreiben, `QUIESCE_CMD`, `.env`-Zeile atomar tauschen, `docker compose up -d <dienste>`, `MIGRATE_CMD`, Health-Wait je Dienst, Digest-Prüfung je Container (mcp-stack Stufe 6), `RESUME_CMD`, `NACH_UP_CMD`. Läuft auf der Box mit `nohup`, übersteht Ende der SSH-Verbindung.
8. **Smoke-Test:** wie Verzeichnis. Rot oder Health rot → Auto-Rollback auf den vorigen Digest, erneut Health-Wait und Smoke, Exit 1. Migration bleibt; Meldung sagt das.
9. **Protokoll:** `.deploy/<name>/aktuell` und `vorher` zeigen auf Release-IDs. Prod setzt Git-Tag `deploy/production/<id>`.

Sperre `<STACK>/.deploy/lock`, je Stack (mcp-stack trägt mehrere Images). Verwaist nach 2 h, wie Verzeichnis.
Kein `docker image prune`. Rollback zieht den alten Digest bei Bedarf neu aus GHCR. (Meine Entscheidung, Aufräumen bleibt beim Repo.)

## Befehle

- `check` – Stufen 1, 2 und ob `:<sha>` in GHCR liegt. Ändert nichts.
- `deploy [--dry-run]` – Dry-Run: Stufen 1–3 und Anzeige alter/neuer Digest, Dienste.
- `rollback [<id>] [--with-db]` – Digest aus dem Release-Eintrag; `--with-db` warnt und spielt den Dump von vor dem ablösenden Deploy ein.
- `status` – laufender Digest je Dienst, Releases, Backups, offener Zustand.

## Tests (`lib/deploy-image.test.mjs`, ohne Box)

Fixture: `ZIEL=lokal`, Stack-Ordner im Temp-Verzeichnis, Fake-`docker` vorn im `PATH`.
Der Fake führt ein Aufrufprotokoll. Er liest «Registry» (Tag → Digest, Label) und Health je Digest aus Dateien.
Der HTTP-Server des Smoke-Tests antwortet je nach Digest in `.env` mit 200 oder 500.

Fälle:

- Preflight: schmutziger Baum, HEAD ≠ origin/main, wenig Speicher, Compose-md5 weicht ab.
- Gate rot → Box unverändert.
- Image fehlt in GHCR; Label revision falsch → Abbruch vor dem Start.
- Pull per Digest: `.env` hat neuen Digest, andere Zeilen bleiben, nur Dienste dieses Images neu.
- Health-Wait: healthy; Timeout → Auto-Rollback; Dienst ohne Healthcheck → Warnung.
- Dump: anstehende Migration → Dump, vollständig geprüft; Dump ohne Ende → Abbruch, kein `up`; keine Migration → kein Dump.
- Smoke rot → Auto-Rollback auf vorigen Digest, Exit 1.
- Rollback auf vorigen Digest; benanntes Release; `--with-db` spielt den richtigen Dump ein.
- Sperre, `KEEP_RELEASES`, `status`, `check` ändert nichts, Notweg ohne `DEPLOY_NOTFALL`.
- Vorlagen: `bin-deploy` wählt das Profil; `deploy.yml` passt zu beiden; Wächter-Test auf Hosts deckt `deploy/image` ab.

## Vorgehen

1. Spec nach `docs/superpowers/specs/2026-11-30-deploy-image-design.md`, dann `superpowers:writing-plans`.
2. TDD (`superpowers:test-driven-development`): erst `deploy/gemeinsam/lokal.sh` herauslösen, Verzeichnis-Tests grün; dann Image-Tests rot, dann Code.
3. Bekannte Fallen aus `doc/deploy-runner.md`: Temp unter `RUNNER_TEMP`, nicht `/tmp`.

## Prüfung

- `npm test` (alle Deploy-Tests), `shellcheck` auf `deploy/**/*.sh`.
- `node bin/quality gate --build --secrets` vor «bereit fürs Review».
- `superpowers:verification-before-completion`.

## Nicht in diesem Task

- Umstellung von adboard (Schritt 3) und Schritt 4; Build-Workflow in den Repos einschalten.
- Staging-Instanzen, Box-Änderungen, Image-Aufräumen auf der Box.
