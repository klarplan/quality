# DEPLOY_CONF: eine Konfiguration je Dienst — Umsetzungsplan

> **Für Worker:** Umsetzung nativ in dieser Session (`superpowers:executing-plans`, TDD je Task). Schritte mit `- [ ]`.

**Ziel:** Ein Repo hält mehrere Deploy-Konfigurationen. `DEPLOY_CONF` wählt eine davon pro Lauf.

**Architektur:** `conf_pfad` in `deploy/gemeinsam/lokal.sh` löst den Pfad auf und prüft ihn. `conf_laden` beider Profile ruft die Funktion. `push_tools` legt die Datei auf dem Ziel immer als `deploy.conf` ab. `remote.sh` bleibt unverändert.

**Technik:** bash 3.2 kompatibel, shellcheck, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-30-deploy-conf-je-dienst-design.md`

## Globale Vorgaben

- Standard ohne `DEPLOY_CONF`: Verhalten, Meldung und Exit-Code wie v0.2.44.
- `DEPLOY_CONF` absolut, mit Segment `..` oder fehlende Datei: Exit 2.
- Prod-Tag mit `DEPLOY_CONF` im Profil Image: `deploy/production/<NAME>/<id>`. Sonst `deploy/production/<id>`.
- Keine Änderung an `deploy/*/remote.sh` und `deploy/vorlagen/deploy.yml`.

## Review-Fokus

1. `DEPLOY_CONF=deploy.conf` explizit gesetzt: muss sich wie der Standard verhalten (Tag ohne `NAME/`). Test in Task 3.
2. `DEPLOY_CONF=./deploy/b.conf` mit `./`: gilt wie `deploy/b.conf`. Test in Task 2.
3. `DEPLOY_CONF=deploy/../x.conf` und `DEPLOY_CONF=..`: Exit 2. Test in Task 2 und 4.
4. Leere `DEPLOY_CONF=""`: gilt wie nicht gesetzt. Test in Task 2.
5. Rollback von B im Stack mit A: Container von A unverändert. Test in Task 2.

---

### Task 1: Fake-docker und Fixture für zwei Images

**Dateien:** `lib/deploy-test-docker.sh`, `lib/deploy-test-hilfe.mjs`

- Registry je Image: `registry/<name>/<tag>`. `bauen(tag, { image?: 'app' | 'b' })`.
- compose `config`, `pull`, `up` und `inspect` lesen die Variablen je Dienst aus `compose.json` und `.env`, nicht mehr aus `FAKE_DIGEST_VAR`/`FAKE_IMAGE`. Eine fehlende Variable meldet weiter `required variable <VAR> is missing a value`.
- `fixtureImage` legt immer zusätzlich `deploy/b.conf` an: `IMAGE=ghcr.io/example/b`, `DIGEST_VAR=B_DIGEST`, gleicher Stack. `compose.json` bekommt den Dienst `b-web`. `.env` bekommt `B_DIGEST=<v0 von b>`.
- Rückgabe zusätzlich: `envDigestVon(variable: string): string`.

- [ ] Alle bestehenden Tests in `lib/deploy-image.test.mjs` grün: `node --test lib/deploy-image.test.mjs`.
- [ ] Commit `test(deploy): Fake-docker kennt mehrere Images im Stack`.

### Task 2: `conf_pfad` und `push_tools`

**Dateien:** `deploy/gemeinsam/lokal.sh`, `deploy/image/lib.sh`, `deploy/verzeichnis/lib.sh`, Tests in `lib/deploy-image.test.mjs`, `lib/deploy-verzeichnis.test.mjs`

**Schnittstelle:** `conf_pfad` setzt `CONF` (absolut) und `CONF_EIGEN` (`1`, wenn `DEPLOY_CONF` nicht leer und nicht `deploy.conf` ist, sonst `0`). Erwartet `REPO`.

- [ ] Tests schreiben (rot):
  - `DEPLOY_CONF=deploy/b.conf: deploy ändert nur B` — `B_DIGEST` neu, `APP_DIGEST` gleich, `container('web')` gleich, `.deploy/b/releases` hat einen Eintrag, `.deploy/app/` fehlt.
  - `DEPLOY_CONF=./deploy/b.conf` wie oben, Exit 0.
  - `deploy A, dann deploy B: beide Release-Ordner getrennt`.
  - `rollback B ändert A nicht` — `APP_DIGEST` und `container('web')` gleich, `B_DIGEST` wieder alt.
  - `DEPLOY_CONF absolut, mit .. oder fehlend → Exit 2` — stderr nennt `DEPLOY_CONF`.
  - `DEPLOY_CONF leer gilt als Standard` — Exit 0, `APP_DIGEST` neu.
  - Verzeichnis-Profil: `DEPLOY_CONF=deploy/zwei.conf` liest die zweite Datei (Kopie von `deploy.conf` mit anderem `PRODUCTION_BASIS`), Standard unverändert.
- [ ] Rot laufen lassen.
- [ ] `conf_pfad` implementieren. Prüfmuster wie `quelle_normalisieren` in `deploy/verzeichnis/lib.sh`. Exit 2 über `printf '    FEHLER: …' >&2; exit 2`.
- [ ] `push_tools`: `cp "$CONF" "$tmp/lauf/$LAUF_ID/deploy.conf"`.
- [ ] Grün: `node --test lib/deploy-image.test.mjs lib/deploy-verzeichnis.test.mjs`.
- [ ] Commit `feat(deploy): DEPLOY_CONF wählt die Konfiguration`.

### Task 3: Prod-Tag mit Dienstnamen

**Dateien:** `deploy/gemeinsam/lokal.sh` (`protokoll`), `deploy/image/lib.sh` (`conf_laden`), Test in `lib/deploy-image.test.mjs`

**Schnittstelle:** `TAG_PRAEFIX` (Standard `deploy/production`). `conf_laden` im Profil Image setzt `deploy/production/$NAME`, wenn `CONF_EIGEN=1`.

- [ ] Tests (rot): `production mit DEPLOY_CONF setzt deploy/production/b/<id>`; `DEPLOY_CONF=deploy.conf setzt deploy/production/<id>`.
- [ ] Implementieren, grün, Commit `feat(deploy): Prod-Tag nennt den Dienst bei DEPLOY_CONF`.

### Task 4: `bin-deploy`

**Dateien:** `deploy/vorlagen/bin-deploy`, `lib/deploy-vorlagen.test.mjs` (`binDeployFixture` bekommt `env` und `confPfad`)

- [ ] Tests (rot): `DEPLOY_CONF=deploy/x.conf mit PROFIL=image wählt deploy/image ohne deploy.conf`; `gesetzte, fehlende DEPLOY_CONF → Exit 2`; `DEPLOY_CONF=../x.conf → Exit 2`; `DEPLOY_CONF=/tmp/x.conf → Exit 2`.
- [ ] `profil()` liest `${DEPLOY_CONF:-deploy.conf}` mit derselben Prüfung. Grün, Commit `feat(deploy): bin-deploy liest PROFIL aus DEPLOY_CONF`.

### Task 5: Doku

**Dateien:** `deploy/image/README.md`, `deploy/README.md`, Kommentarkopf `deploy/vorlagen/bin-deploy`

- [ ] `DEPLOY_CONF` in «Umgebungsvariablen» beider READMEs.
- [ ] Abschnitt «Ein Repo mit mehreren Images» in `deploy/image/README.md`: Dateien `deploy/<name>.conf`, Zustand je Image, Sperre je Stack, Prod-Tag, Knopf-Beispiel (`server`-Eingabe, `DEPLOY_CONF: deploy/${{ inputs.server }}.conf`), Pflicht-Checks einer Matrix (`build (<name>)`, ein roter Build sperrt alle, Pfadfilter → Sammel-Job). Kurzverweis in `deploy/README.md`.
- [ ] `node --test lib/deploy-vorlagen.test.mjs` grün (Wächter-Tests). Commit `docs(deploy): Ein Repo mit mehreren Images`.

### Task 6: Prüfen und Version

- [ ] `node bin/quality gate` grün.
- [ ] Version 0.2.45 nach dem Muster von `3f5acc7` (Mechanik in `lib/release.mjs` bzw. `package.json`). Tag lokal. Push nur nach Renés OK.
