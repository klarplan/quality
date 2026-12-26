# quality

Gemeinsame Code-Quality-Werkzeuge für Standout-Projekte. Ein Repo, vier Rollen:
Composer-Paket, npm-Paket, Quelle der CI-Bausteine und — später — Claude-Code-Plugin.

Das Ziel ist, dass ein Projekt möglichst wenig eigene Quality-Konfiguration
enthält: idealerweise eine `quality.yml` mit fünf bis zehn Zeilen.

## Einbinden

PHP-Projekt (ohne Packagist, direkt aus Git):

```bash
composer config repositories.quality git https://github.com/klarplan/quality.git
composer require --dev standout/quality
composer require --dev larastan/larastan laravel/pint   # Werkzeuge des laravel-Stacks
```

Nimm den Typ `git`, nicht `vcs`. Mit `git` klont composer das Repo über
HTTPS und fragt die GitHub-API nie ab. Mit `vcs` fragt composer
`api.github.com` ab. Ohne Token erlaubt die API nur 60 Anfragen pro Stunde je
IP, und alle ddev-Container teilen sich diese IP. Ist das Limit erreicht,
weicht composer auf einen SSH-Klon aus. Im Container fehlt der Schlüssel, und
`composer update` bricht mit `git@github.com: Permission denied (publickey)`
ab.

Pint und PHPStan laufen im ddev-Container, wenn das Projekt eine
`.ddev/config.yaml` hat und ddev läuft. Sonst laufen sie auf dem Host. Fehlt
dort PHP und ddev ist gestoppt, meldet der Schritt `ddev start`. Läuft ddev
für einen anderen Checkout, nennt der Schritt dessen approot. Der Runner
startet ddev nie selbst.

Nutzt ddev Mutagen (`performance_mode: mutagen`), ruft der Runner vor dem
ersten Schritt im Container `ddev mutagen sync` auf. Nach einem schreibenden
Schritt wie `pint`, `prettier --write`, einem Skript des Projekts oder
`test_command` folgt ein zweiter Sync. Ohne Sync prüft der Container einen
alten Stand, und der Host sieht die Formatierung nicht. Scheitert ein Sync,
ist der Schritt rot und nennt `ddev mutagen reset`. Jeder weitere Schritt im
selben Projekt ist dann sofort rot, ohne neuen Sync. Ein Sync bricht nach
20 s ab, im Post-Edit-Hook nach 3 s. Eine Abfrage an ddev wie `describe`
bricht nach 10 s ab, im Post-Edit-Hook nach 2 s. Der Schritt meldet dann
«ddev antwortet nicht», und quality fragt ddev im selben Lauf nicht noch
einmal. Der Status «problems» aus `ddev describe` allein hält den Lauf nicht
an.

JS/TS-Projekt:

```bash
npm  install -D github:klarplan/quality#v0.2.58 prettier
pnpm add     -D github:klarplan/quality#v0.2.58 prettier
```

Python-Projekt — über npm, mit einer `package.json`, die nur dafür da ist:

```bash
npm install -D github:klarplan/quality#v0.2.58
pip  install ruff mypy pytest pip-audit
```

Das Paket ist ein npm- und ein Composer-Paket, kein pip-Paket. Ein reines
Python-Repo bekommt deshalb ein schlankes `package.json` mit dieser einen
Abhängigkeit. Das klingt nach Fremdkörper, ist aber der kleinere Preis: ein
drittes Veröffentlichungsformat müsste dieselbe Version an einer weiteren
Stelle führen, und genau daraus entsteht Drift. Die Werkzeuge selbst kommen
per pip, aus dem `.venv` der Komponente oder vom PATH — dort sucht der
Adapter in dieser Reihenfolge.

Das Paket registriert sich unter seinem eigenen Namen `@standout/quality` —
so lauten auch die Pfade in `extends` und `import`. Die Version gehört an den
Tag gepinnt: ein Repository ohne Angabe zieht `main`, und dann ändert sich das
Gate eines Projekts, ohne dass jemand dort etwas getan hat. Welcher Tag der
neueste ist, sagt `git ls-remote --tags`.

## Konfiguration

Eine `quality.yml` in der Repo-Wurzel beschreibt, woraus das Projekt besteht:

```yaml
version: 1
level: strict # standard | strict — steuert die Regelschärfe
baseline: true # Bestandsfehler eingefroren, geprüft wird neuer Code
components:
  - path: ads-cockpit/backend
    stack: laravel
    php: '8.3'
    phpstan_level: 5 # steigt per Ratchet; NICHT vom Profil abgeleitet
    required: [fmt, types, test]
  - path: ads-cockpit/frontend
    stack: react-ts
    required: [fmt, lint, types, test, build]
```

Bekannte Stacks: `laravel`, `php`, `react-ts`, `next-ts`, `node-ts`, `python`.

### Pflichtschritte: `required`

`required` nennt die Schritte, die eine Komponente zusagt. Ohne das Feld kann
eine Prüfung unbemerkt fehlen: ein Schritt ohne Werkzeug, Konfiguration oder
Tests endet sonst als «übersprungen» in einer grauen Zeile.

- Überspringt das Gate einen Schritt aus `required`, ist es rot. Die Zeile
  nennt den Grund des Skips, etwa «kein lint-Skript, oxlint oder eslint
  gefunden».
- Läuft in einem Gate kein einziger Schritt, ist es rot, auch ohne `required`.
  «0 Prüfungen bestanden» heisst: jedes Werkzeug fehlt.
- `--only`, `fix` und `fast` werten `required` nur für die Schritte, die sie
  ausführen. Ein Datei-Lauf ohne passende Datei bleibt grün. Das gilt auch für
  Dateien, die das Werkzeug ignoriert.
- Erlaubt sind nur Schritte, die der Stack kennt. `laravel` und `php` kennen
  `fmt`, `types` und `test`. `python` kennt zusätzlich `lint`. Die JS-Stacks
  kennen alle fünf: `fmt`, `lint`, `types`, `test` und `build`.
- Fehlt `node_modules` oder `vendor` ganz, ist der Schritt schon heute rot.
  `required` meldet diesen Fall nicht ein zweites Mal.

`quality audit` schlägt `required` aus den Schritten vor, die heute laufen.
`quality init` schreibt es. Eine fehlende Prüfung wird dabei nicht Pflicht: das
Gate wäre sonst sofort rot. Sie bleibt eine Lücke, die jemand bewusst schliesst.

Optional kommt ein `configs:`-Block dazu. Er beantwortet genau eine Frage: für
welche Konfiguration ist es Absicht, dass das Projekt eine eigene führt statt
der des Pakets.

```yaml
configs:
  prettier: own # begründet eigener Formatierungsstil
  # phpstan: own
  # tsconfig: own
  # ruff: own
```

`quality audit` prüft nämlich seit v0.2.0, ob die Konfigurationen des Pakets
überhaupt eingebunden sind — `phpstan.neon` per `includes:`, Prettier und
tsconfig per `@standout/quality/…` oder per Pfad auf die Composer-Installation
(`vendor/standout/quality/configs/…`, für Projekte ohne npm-Abhängigkeit),
`ruff.toml` per `extend =` auf denselben Pfad. Anlass war rankscan/application: das Projekt
führte das Gate ein, behielt seine bestehende `phpstan.neon` und band die
Paket-Basis nie ein. `quality init` sagte dazu nur „existiert bereits", also
liefen vier Wochen lang andere Regeln als gedacht. Wer bewusst abweicht, trägt
das hier ein — der Hinweis verschwindet dann dauerhaft, statt bei jedem Audit
erneut überlesen zu werden.

Ebenso optional ist ein `exclude:`-Block. Er nimmt einen Ordner aus dem
Audit, den `quality audit` über ein Manifest als Komponente erkennt, der aber
bewusst nicht ins Gate kommt:

```yaml
exclude:
  - path: ads-cockpit/browsershot
    reason: Nur package.json für das Prod-Image, kein Code. Dependabot beobachtet ihn.
```

- `path` ist relativ zur Repo-Wurzel und gilt für den Ordner und alles darunter.
- `reason` ist Pflicht. Ein Ausschluss ohne Grund ist ein Konfigurationsfehler.
- Eine Komponente aus `components:` darf nicht in einem ausgenommenen Ordner
  liegen. Das Gate prüft weiter nur `components:` und liest `exclude:` nicht.
- `quality audit` misst den Ordner nicht und schlägt ihn nicht vor, also auch
  `quality init` nicht. Der Bericht nennt ihn mit Grund unter «Ausgenommen».
- Ein neuer Eintrag zählt im Tamper-Check als Lockerung, wie ein neuer
  `configs`-Eintrag. Er braucht den Trailer
  `Quality-Exception(protected.changed): <Grund>`.

Anlass war adboard: der Audit schlug `ads-cockpit/browsershot` bei jedem Lauf
erneut als `node-ts`-Komponente vor. Einen Ausschluss gab es nur für
npm-Workspaces per `!`-Muster.

Zwei Konfigurationen werden nicht geprüft, weil ihr Werkzeug keine Vererbung
kennt: `pint.json` und `mypy.ini`. Beide können nur kopiert werden, und eine
Kopie lässt sich nicht von einer eigenen Konfiguration unterscheiden.

Das PHPStan-Level steht bewusst bei der Komponente und nicht im Profil. Würde
`strict` fix Level 8 bedeuten, startete ein gewachsenes Projekt mit vierstelligen
Baselines — eine Zahl, die niemand mehr abträgt. Das Profil bestimmt die
Schärfe der Regeln, das Level den heute erreichten Stand.

## Stufen

| Befehl          | Prüft                                                      | Wann                                      |
| --------------- | ---------------------------------------------------------- | ----------------------------------------- |
| `quality fix`   | Formatierung + Linter auf geänderte Dateien                | Editor-Hook nach jedem Edit               |
| `quality fast`  | zusätzlich Typprüfung                                      | Task-Abschluss, pre-commit (Ziel: < 30 s) |
| `quality task`  | alles ausser Build, inklusive Tests; ändert nichts am Code | vor dem Commit                            |
| `quality full`  | zusätzlich Build                                           | CI                                        |
| `quality audit` | Bestandsaufnahme, ändert nichts                            | vor dem Onboarding, danach periodisch     |
| `quality prune` | schrumpft die PHPStan-Baseline                             | wenn PHPStan `ignore.unmatched` meldet    |

`fix` und `fast` beschränken sich auf Dateien, die sich gegenüber `HEAD`
unterscheiden; `--all` prüft alles, `--files a,b` gibt sie explizit vor.
Ab `task` wird nur noch geprüft, nicht mehr geschrieben — was in CI rot wird,
soll dort nicht heimlich repariert werden.
`--check` schaltet auch `fix` und `fast` auf prüfendes Formatieren um. Der
Stop-Hook nutzt das.

### Wofür ein Zweig einsteht: `--base`

`--base <ref>` nennt den Stand, von dem dieser Zweig abzweigt. Der Bereich
`<ref>...HEAD` plus der uncommittete Stand ist die Arbeit dieses Zweigs. Alles
andere ist Bestand.

In `task` und `full` teilt der fmt-Schritt sich danach in zwei Läufe:

- Der erste prüft die Dateien des Zweigs. Er blockiert wie bisher.
- Der zweite prüft die ganze Komponente. Er meldet nur, zählt nicht in der
  Summe und ändert den Exit-Code nicht.

Der Anlass: ein Worktree zweigt von `main` ab. Danach landet auf `main` ein
Format-Fix. Der Zweig trägt die alte Fassung weiter, ohne sie angefasst zu
haben — und bekam dafür ein rotes Gate. Grün zu bekommen war es nur, indem
jemand fremde Arbeit anfasst, und genau das erzeugt einen Merge-Konflikt.

Ohne `--base` bleibt die ganze Fläche hart. quality rät die Basis nicht: eine
Schärfe, die davon abhängt, ob sich ein Branchname gerade auflösen lässt, wäre
keine Zusage. Eine CI ohne `--base` prüft deshalb so streng wie bisher.

`fix` und `fast` ignorieren `--base`. Sie prüfen den uncommitteten Stand; die
Frage nach dem Anteil eines Zweigs stellt sich dort nicht.

```bash
quality full --base "origin/$GITHUB_BASE_REF"   # Pull Request
quality task --base main                        # lokal im Worktree
```

Der Tamper-Check liest `--base` genauso: mit Basis der Bereich `base...HEAD`
plus der uncommittete Stand, ohne Basis der lokale Modus.

### Eine Stufe aufteilen: `--only`

`--only` sagt, was von einer Stufe übrig bleibt. Erlaubt sind die Schritte
`fmt`, `lint`, `types`, `test`, `build` — dazu `tamper` für den Nachlauf über
den Diff.

```bash
quality task --only fmt,lint,types    # der statische Teil, ohne Tests
quality full --only test,build        # der lange Teil
```

Gedacht für Repositories, deren CI Statik und Tests bewusst in **parallele
Jobs** trennt, damit ein Formatfehler nicht hinter einer langen Suite wartet.
Der Runner läuft mit `stopOnFail: false` — ein einzelner Job müsste sonst immer
alles abwarten, bevor er rot wird, und jeder grüne Lauf dauerte die Summe statt
das Maximum.

Zwei Dinge, die dabei leicht überraschen:

- **`--only` fügt nichts hinzu.** Es filtert die Schritte, die die Stufe ohnehin
  hätte. `quality fix --only test` läuft nicht, sondern meldet, dass nichts
  übrig bleibt (Exit 2) — eine Fehlbedienung soll nicht als grüner Lauf enden.
- **Ohne `tamper` in der Liste läuft der Tamper-Check nicht mit.** Das ist der
  Normalfall bei der Aufteilung: er gehört in CI als eigener Schritt mit
  `--base`, weil nur ein Pull Request einen Zielbranch hat.

Beispiel dafür in [`examples/ci-split-static-tests.yml`](examples/ci-split-static-tests.yml).

## Ein bestehendes Projekt aufnehmen

Das laufende Gate prüft immer nur Diffs. Ein gewachsenes Projekt braucht davor
eine Bestandsaufnahme — sonst rät man die Einstellungen, mit denen man startet.

```bash
quality audit                 # misst, ändert nichts, blockiert nie
quality audit --out audit.md  # zusätzlich als Datei
quality init                  # schreibt die vorgeschlagene Konfiguration
```

`audit` erkennt die Komponenten selbst und misst je Komponente: die
PHPStan-Fehlerzahl **je Level**, Typprüfung und Linter, Formatierung,
verwundbare Abhängigkeiten, vorhandene Suppressions und stillgelegte Tests.
Dazu einmal fürs ganze Repository: gitleaks über die **gesamte Git-Historie**.

Der Dependency-Audit läuft je Komponente, nicht je Repository. Das klingt nach
einem Detail, ist aber der Unterschied zwischen „`composer audit` ist grün" und
„das Frontend hatte vier offene Verwundbarkeiten" — genau so ist es bei adboard
passiert, bevor es dieses Werkzeug gab.

Eine Ausnahme sind npm- und Yarn-Workspaces. Nennt ein `package.json` das Feld
`workspaces`, ist jeder Workspace eine Komponente und die Wurzel keine. Muster
mit `!` schliessen aus. Das Lockfile liegt nur in der Workspace-Wurzel, und
`npm audit` misst dort immer den ganzen Workspace. Der Audit misst die
Abhängigkeiten deshalb einmal je Wurzel, unter «Repository». Für eine Wurzel
mit `yarn.lock` steht dort nur ein Hinweis: das Format von `yarn audit` liest
der Audit nicht. Anlass war mcp-servers: als Komponente `.` gelesen, meldete die
Typprüfung exit 1, weil die Wurzel keine `tsconfig.json` hat. Gemessen war damit
kein einziger Server. pnpm-Workspaces (`pnpm-workspace.yaml`) erkennt der Audit
noch nicht.

Welches Werkzeug misst, entscheidet das Lockfile: `composer audit`,
`npm audit` oder `pnpm audit`. Der Bericht nennt es dazu, weil die drei
verschiedene Abhängigkeitsbäume sehen. yarn fehlt bewusst — es schreibt ein
anderes Format, und der Bericht sagt das, statt eine Zahl zu erfinden.

Bei Python misst `pip-audit`. Es meldet als einziges der vier Werkzeuge
**keinen Schweregrad** — die PyPI Advisory Database führt keinen. Die Funde
stehen im Bericht deshalb unter „ohne Einstufung" statt geraten bei „niedrig".
Der Bericht schlägt bei „hoch" und „kritisch" Alarm; ein geratener Schweregrad
liesse diesen Alarm entweder ausfallen oder erfände ihn.

### Wie das Level zustande kommt

Der Audit sucht das höchste PHPStan-Level, auf dem das Projekt heute
fehlerfrei ist: erst Level 9, sonst binäre Suche. Das kostet vier bis sechs
Läufe statt zehn.

Gibt es kein fehlerfreies Level, gilt das höchste, dessen Fehlerzahl noch
unter 500 liegt — mit Baseline. Die Grenze ist bewusst da: eine Baseline mit
vierstelliger Fehlerzahl trägt niemand mehr ab, sie ist Kapitulation mit
Zwischenschritt. Ist schon Level 0 darüber, sagt der Bericht genau das.

Zusätzlich zeigt er, wie sich die Fehler verteilen. Bei adboard stecken 164
der 429 Fehler in fünf von 61 Dateien — das entscheidet, ob eine Baseline
abtragbar ist, und steht in keiner Gesamtzahl.

**Wurde nicht gemessen, steht das im Vorschlag.** Fehlt PHPStan, schlägt der
Bericht trotzdem Level 5 mit Baseline vor, markiert die Zahl aber im YAML als
`# ungemessen`. Die Empfehlung wegzulassen wäre der gefährlichere Weg: die
Konfiguration liefe dann still auf dem Standardwert ohne Baseline.

`init` schreibt nur, was der Audit gemessen hat, und überschreibt nichts von
sich aus (`--force`, `--dry-run`, `--from audit.json`).

## JS-Stacks: Google Apps Script (`.gs`)

Die JS-Stacks (`react-ts`, `next-ts`, `node-ts`) prüfen auch `.gs`-Dateien.
Ein Apps-Script-Projekt läuft so als `node-ts`-Komponente. Die Komponente
braucht dafür zwei Einstellungen:

- prettier liest `.gs` über einen Override: `files: '*.gs'`, `parser: 'babel'`.
- eslint liest `.gs` über einen Block mit `files: ['**/*.gs']`.

Die Datei-Läufe (Editor-Hook, `quality fix`, `quality fast`) geben eine
geänderte `.gs`-Datei an prettier und an eslint. Drei Grenzen gelten:

- **Kein oxlint.** oxlint liest keine `.gs`-Dateien und kennt keine Option für
  weitere Endungen (geprüft mit 1.87.0). Mit `.gs` im Datei-Lauf ruft quality
  deshalb eslint auf, auch wenn oxlint daneben liegt. Fehlt eslint, ist der
  lint-Schritt rot und sagt das.
- **Kein tsc.** tsc liest keine `.gs`. Lass `types` aus `required` weg.
- **Kein Test-Lauf je Datei.** Tests laden `.gs` meist über `fs`.
  `vitest related` findet sie über den Import-Graphen nicht. Ohne `--files`
  fahren `quality task` und `quality full` die Tests über die ganze Komponente.
  Mit `--files` überspringt quality den Test-Schritt für eine `.gs`-Datei.
  Bleibt dann kein Schritt übrig, nennt die Meldung Schritt, Komponente und
  Datei: `test (connector): keine passende Datei unter Code.gs`.

## JS-Stacks: Tests im Datei-Lauf

`quality task --files …` und `quality full --files …` fahren mit vitest nur
die Tests, die von den genannten Dateien abhängen. quality ruft dafür
`vitest related --run <dateien>` auf. Ohne `--files` ruft quality
`vitest run` auf.

- **Kein `vitest run --related`.** Die Option gibt es in vitest nicht. Der
  Aufruf endet mit `CACError: Unknown option --related` und Exit 1. Bis
  quality 0.2.34 brach darum jeder Datei-Lauf mit Tests ab. Gemessen mit
  vitest 0.34.6, 1.6.1, 2.1.9, 3.2.7, 4.1.12 und 5.0.5.
- **Kein verwandter Test heisst grün.** Hängt kein Test von den Dateien ab,
  endet `vitest related` mit 0, ohne einen Test zu fahren. Der Schritt ist
  dann grün. Willst du alle Tests, lass `--files` weg.
- **Ein eigenes `test_command` bleibt unverändert.** quality hängt die Dateien
  dort nicht an.

## Python

Der Stack heisst `python` und benutzt drei Werkzeuge: `ruff` formatiert und
lintet, `mypy` prüft die Typen, `pytest` fährt die Tests. Ein Build-Schritt
entfällt.

Drei Dinge weichen von den anderen Stacks ab:

- **Der Adapter ruft kein Projekt-Skript auf.** Python kennt keine allgemein
  übliche Skript-Tabelle wie `package.json`. Ein Makefile-Ziel zu raten misst
  still das Falsche.
- **Werkzeuge dürfen im PATH liegen.** Gesucht wird `.venv/bin/<werkzeug>` in
  der Komponente, dann in der Repo-Wurzel, dann im PATH. Bei PHP und JS gibt
  es diesen letzten Schritt nicht — dort wäre ein global installiertes
  Werkzeug die falsche Version. `ruff` und `mypy` werden dagegen regelmässig
  per pipx oder Homebrew installiert, und ein venv ist keine Pflicht.
- **Ohne Konfiguration passiert fast nichts.** `ruff` prüft dann nur E4, E7,
  E9 und F; der Schritt sagt das im Lauf. `mypy` wird ganz übersprungen, statt
  ohne Strenge über alles zu laufen — inklusive `.venv`. Die Vorlagen dafür
  sind `configs/ruff.toml` (per `extend` einbinden) und `configs/mypy.ini`
  (kopieren).

`strict` bedeutet bei Python `mypy --strict`. Für gewachsenen, untypisierten
Bestand ist das der falsche Start: mypy kennt keine Baseline, mit der sich die
Fundzahl einfrieren liesse. Dort gilt `standard`, und die Strenge steigt, wenn
jemand die Annotationen nachzieht.

## Baseline schrumpfen: `quality prune`

Eine Baseline hat eine Richtung. Über ihrer Einbindung steht in den Projekten
die Regel «Bestandsfehler eingefroren — sie schrumpft, sie wächst nicht». Genau
diese erwünschte Richtung war bis v0.2.6 die teuerste: `phpstan-baseline.neon`
ist ein geschützter Pfad, und ein Agent, der Code verbessert und damit
Baseline-Einträge wertlos macht, konnte die toten Zeilen nicht entfernen. Der
Lauf wurde rot mit `ignore.unmatched`, obwohl kein echter Fehler offen war, und
das Aufräumen kostete einen menschlichen Eingriff.

```bash
quality prune             # entfernt die toten Einträge
quality prune --dry-run   # zeigt nur, was wegfiele
```

Das Kommando ruft PHPStan einmal über das ganze Projekt auf und liest aus dem
Bericht genau zwei Aussagen:

- `ignore.unmatched` — der Eintrag trifft nichts mehr. Er wird entfernt.
- `ignore.count` — der Zähler steht zu hoch. Er wird auf die tatsächliche Zahl
  gesenkt, nie angehoben.

Alles andere bleibt unangetastet. Geschrieben wird die Datei als Textfilter:
ganze Eintragsblöcke fallen weg, einzelne `count:`-Zeilen ändern sich, und jede
überlebende Zeile bleibt Byte für Byte stehen. Damit ist die Ausgabe
konstruktionsbedingt eine Teilmenge der Eingabe — das Werkzeug kann nur
schrumpfen, und der entstehende Diff trägt ausschliesslich Entfernungen.

Zwei Sicherungen sind wichtiger als die Bequemlichkeit:

**Ein gescheiterter Lauf schreibt nichts.** Meldet PHPStan einen internen
Abbruch oder liefert es kein JSON, bleibt die Baseline unverändert. Ein
abgebrochener Lauf würde lebende Einträge als tot ausweisen.

**Eine Ausnahme ausserhalb der Baseline wird nicht angefasst.** Steht ein
unerfüllter `ignoreErrors`-Eintrag direkt in der `phpstan.neon`, meldet das
Kommando ihn und rührt ihn nicht an. Diese Datei ist Gate-Konfiguration.

`reportUnmatchedIgnoredErrors: false` ist ausdrücklich keine Alternative und
steht deshalb nicht in der Basiskonfiguration. Es nimmt den Drift-Alarm weg,
und die Baseline veraltet dann still.

Nur PHPStan, mit Absicht. ESLint bringt das Schrumpfen seiner Suppressions
selbst am Linter mit, und der Linter gehört in diesem Framework dem Projekt.
Für die gitleaks-Baseline gibt es keine Entsprechung im Werkzeug. Für beide
Dateien existiert im Bestand heute keine einzige Instanz; der richtungsabhängige
Schutz unten deckt sie trotzdem ab.

## Tamper-Check

`quality tamper` sucht im Diff nach Handgriffen, die ein Gate _umgehen_ statt
es zu erfüllen. Das ist der Teil, der speziell für agentische Entwicklung
existiert: lokale Hooks lassen sich umgehen, dieser Check läuft in CI über den
fertigen Diff.

Er meldet neu hinzugefügte Suppressions (`@ts-ignore`, `@phpstan-ignore`,
`eslint-disable`, `# type: ignore`, `# noqa` …), stillgelegte oder auf `.only`
verengte Tests — bei Python `@pytest.mark.skip` und `@pytest.mark.xfail` —, gelöschte
Testdateien, Änderungen an Baselines, Gate- und CI-Konfiguration sowie
Lockfile-Änderungen. Zur Gate-Konfiguration zählt seit 14.11.2026 auch
`scripts/gate.sh` in der Repo-Wurzel: das Board ruft das Skript vor dem Push
auf (rankscan, resplan, rankscan-website, rankscan-mautic). Ein Branch darf das
Skript nicht abschwächen, das ihn danach prüft. Der PreToolUse-Hook sperrt die
Datei deshalb wie die übrige Gate-Konfiguration. Test-Muster werden nur in Testdateien gesucht — eine
Funktion namens `skip()` im Produktivcode ist gewöhnlicher Code.

Seit dem Audit vom 14.11.2026 deckt der Check weitere Stellen ab:

- **Mehr Konfiguration.** Geschützt sind auch `phpstan.dist.neon`, `ruff.toml`,
  `mypy.ini`, `.eslintrc*` und `.oxlintrc.jsonc`. Der PreToolUse-Hook sperrt
  sie.
- **Nur gemeldet, nicht gesperrt:** `tsconfig*.json`, `vitest.config.*`,
  `phpunit.xml`, `pytest.ini`, `setup.cfg`, `tox.ini` und `.flake8`. Der
  Tamper-Check meldet eine Änderung als
  `protected.changed`. Der Hook lässt sie durch, weil ein Agent diese Dateien
  regelmässig legitim ändert.
  In `phpunit.xml` zählen Zeilen mit `<env>`, `<server>`, `<ini>`, `<const>`
  und Kommentare nicht: sie setzen Umgebungswerte und wählen keinen Test ab.
- **Gate-Felder in Manifesten.** `package.json`, `composer.json` und
  `pyproject.toml` lassen sich nicht als ganze Datei schützen: jede neue
  Abhängigkeit wäre ein Fund. Der Check vergleicht deshalb beide Fassungen und
  meldet nur diese Felder:
  - `package.json` und `composer.json`: ein bestehendes Skript, das sich ändert
    oder verschwindet. Das Gate ruft `lint`, `test` und `build` auf. Ein neues
    Skript zählt nicht, ausser es heisst `pre<name>` zu einem vorhandenen
    Skript: npm führt es vor `<name>` aus. Die Regel heisst
    `gate.script-changed` und blockiert auch lokal.
  - `package.json`: dazu `prettier`, `eslintConfig`, `eslintIgnore`, `jest`,
    `mocha`, `c8` und `nyc` als `protected.changed`.
  - `pyproject.toml`: die Teilbäume `tool.ruff`, `tool.mypy` und
    `tool.pytest` als `protected.changed`. Ein eigener TOML-Leser
    (`lib/toml.mjs`) liest beide Fassungen. So zählen auch gepunktete
    Schlüssel wie `ruff.lint.ignore` unter `[tool]` und Köpfe wie
    `[tool."ruff"]`. Ein Umformatieren ohne neuen Wert meldet nicht.

  Eine neue Abhängigkeit oder ein Versionssprung meldet weiterhin nur die
  Lockfile-Regel.

- **Mehr Wege, einen Test stillzulegen.** `xit(`, `xdescribe(`, `it.skipIf`,
  `it.todo`, `describe.todo`, `test.fails`, bei node:test `{ skip: … }` und
  `{ todo: … }` auf der Zeile des Aufrufs sowie `t.skip()` und `t.todo()`, bei
  Pest `->todo()`, bei pytest `pytest.importorskip(`, bei unittest `skipIf`,
  `skipUnless` und `self.skipTest(`, dazu `it.concurrent.skip` und `test.fixme`.
  `@doesNotPerformAssertions` und `@group skip` standen schon im Muster, griffen
  aber nie. `->skip(10)` mit Zahl oder Variable ist der Query-Builder und zählt
  nicht.
- **Umbenannte Dateien.** Trägt eine Testdatei nach der Umbenennung das
  Testmuster nicht mehr, zählt das wie eine Löschung (`test.deleted`). Das gilt
  auch für `tests/FooTest.php.off` und für eine Testdatei, die nach `vendor/`
  oder in einen ignorierten Pfad wandert. Eine wegumbenannte Gate-Konfiguration
  wie `phpstan.neon.bak` meldet `protected.changed`.
- **Suppressions** auch in `.mts`, `.cts` und `.svelte`.

Drei Grenzen, offen benannt:

- Ein Test, dessen Assertion jemand gegen `expect(true).toBe(true)` tauscht,
  bleibt unbemerkt. Das fände nur eine Coverage- oder Mutationsmessung.
- `vite.config.*` ist nicht geschützt, auch wenn dort `test.exclude` stehen
  kann. Die Datei steuert vor allem den Build und ändert sich oft legitim.
- Der TOML-Leser für `pyproject.toml` ist bewusst eng. Ein Datum, mehrzeilige
  Strings oder Hex-Zahlen liest er nicht. Dann vergleicht der Check nur den
  Text der Abschnitte `[tool.ruff…]`, `[tool.mypy…]` und `[tool.pytest…]`, und
  gepunktete Schlüssel unter `[tool]` bleiben unbemerkt. `setup.cfg`, `tox.ini`
  und `.flake8` meldet der Check bei jeder Änderung, auch an Abschnitten
  ausserhalb der Werkzeuge.

Seit v0.2.0 zusätzlich zwei Dinge, die keine hinzugefügte Codezeile hinterlassen:

- **Netto entfernte Assertions** in einer Testdatei, die bleibt. Ein roter Test
  lässt sich grün machen, indem man entfernt, was er prüft — und das sieht im
  Diff nach Aufräumen aus. Gezählt wird je Datei die Differenz, ein
  Umformulieren ist deshalb kein Fund.
- **Erweiterte Prüf-Ausnahmen** in `.prettierignore` und `.eslintignore`. Eine
  Zeile dort nimmt Code aus der Prüfung, ohne im Code selbst eine Spur zu
  lassen. Ein `!`-Eintrag nimmt Code wieder auf und zählt nicht. Diese Dateien
  stehen bewusst NICHT unter den geschützten Pfaden: dieselbe Liste ist die
  Blockliste des PreToolUse-Hooks, und eine Positivliste wird legitim erweitert.

Dazu die **erweiterte Secret-Ausnahme** in `.gitleaks.toml` und
`gitleaks.toml`. Eine Allowlist dort nimmt Code aus dem Secret-Scan — dieselbe
Wirkung wie eine Ignore-Zeile, nur bei dem Werkzeug, das Geheimnisse sucht.
Gemeldet wird nur, was die Ausnahme weitet: eine hinzugefügte
`[[rules]]`-Sektion verschärft die Prüfung und zählt nicht, `targetRules` und
`condition = "AND"` grenzen eine Ausnahme ein. Die Konfiguration steht aus
demselben Grund wie die Ignore-Dateien nicht unter den geschützten Pfaden. Die
Baseline hinter `--baseline-path` dagegen schon: sie hält fest, welche Funde
als bekannt gelten — dieselbe Rolle wie `phpstan-baseline.neon`.

### Baselines: der Schutz kennt die Richtung

Seit v0.2.7 wird eine Änderung an einer Baseline nach ihrer Richtung bewertet.
Eine Zeile HINZUFÜGEN schwächt das Gate, eine LÖSCHEN stärkt es — beides gleich
zu behandeln machte den erwünschten Weg zum teuersten.

Eine Änderung an `phpstan-baseline.neon`, `eslint-suppressions.json` oder der
gitleaks-Baseline ist kein `protected.changed`, wenn sie zwei Bedingungen
erfüllt:

1. Jede hinzugefügte Zeile steht wörtlich auch unter den entfernten, und nicht
   häufiger. Damit kann kein Eintrag dazukommen: ein Baseline-Eintrag trägt
   immer seine eigene `message:`-Zeile, und die wäre neuer Text.
2. Die Summe der hinzugefügten `count:`-Werte übersteigt die der entfernten
   nicht. Zähler sind von Bedingung 1 ausgenommen, weil ein gesenkter Zähler
   zwangsläufig neuen Text bedeutet.

Alles andere an diesen Dateien bleibt gemeldet: ein hinzugefügter Eintrag, ein
angehobener Zähler, eine neu angelegte Baseline. Die übrigen geschützten Pfade
— CI-Workflow, `phpstan.neon`, Linter-Konfiguration — bleiben unverändert
streng. Bei diesen Dateien gibt es keine erwünschte Richtung: eine entfernte
Zeile kann auch eine Prüfung abschalten. Für `quality.yml` gilt eine eigene Regel, siehe
«quality.yml: schärfen ist kein Fund».

Die Grenze offen benannt: der Vergleich ist wörtlich. Wird eine Baseline
umformatiert — Tabs zu Leerzeichen, andere Anführungszeichen — gilt jede Zeile
als neu und die Regel meldet. Das ist Absicht, und `quality prune` erzeugt
keine Umformatierung.

Der **PreToolUse-Hook macht diese Unterscheidung bewusst nicht mit.** Er lehnt
jede Änderung an einer Baseline weiter ab, nennt in der Begründung aber
`quality prune`. Der Grund: Für das Schrumpfen gibt es ein Werkzeug, das den
Analysator fragt, welche Einträge tot sind. Ein Hand-Edit kann das nicht
zusichern — «entfernt nur» heisst nicht «entfernt die richtigen». Ein
richtungsabhängiger Hook wäre ein zweiter, ungeprüfter Weg an derselben Datei.

### quality.yml: schärfen ist kein Fund

Eine Änderung an `quality.yml`, die das Gate nur schärft, ist kein
`protected.changed`. Der Hook lässt sie durch, und der Commit braucht keinen
Trailer. Anlass: Ein Agent sollte mit Renés OK `required` ergänzen und kam an
keiner der drei Sperren vorbei.

Hook und Tamper-Check fragen dieselbe Funktion, `configLoosenings` in
`guards/tamper.mjs`. Sie liest beide Fassungen über `validateConfig` und
vergleicht die effektiven Werte:

| Feld                           | Schärfen (kein Fund)                                      | Sonst Fund                            |
| ------------------------------ | --------------------------------------------------------- | ------------------------------------- |
| `version`                      | gleich                                                    | anders                                |
| `level`                        | gleich oder `standard` → `strict`                         | `strict` → `standard`                 |
| `baseline`                     | gleich oder `true` → `false`                              | `false` → `true`                      |
| `configs`                      | Einträge entfernt                                         | Eintrag hinzugefügt                   |
| `exclude`                      | Einträge entfernt, Grund geändert                         | neuer Pfad                            |
| `tamper.ignore`                | Teilmenge des alten                                       | neuer Pfad                            |
| Komponente (Schlüssel `path`)  | hinzugefügt, ohne `test_command` und unbekannte Schlüssel | entfernt, oder neu mit `test_command` |
| `stack`, `php`, `test_command` | gleich                                                    | geändert                              |
| `required`                     | Obermenge des alten                                       | Schritt entfernt                      |
| `phpstan_level` (effektiv)     | gleich oder höher                                         | niedriger                             |
| unbekannte Schlüssel           | gleich                                                    | geändert                              |

Eine Fassung, die sich nicht lesen lässt, gilt als Lockerung. Umbenennen,
Neuanlegen und Löschen bleiben Fund. Kommentare und Formatierung ändern
nichts. `quality.yml` kann sich nicht selbst über `tamper.ignore` aus der
Prüfung nehmen.

Anders als bei den Baselines kennt hier auch der Hook die Richtung. Für
`quality.yml` gibt es kein Werkzeug wie `quality prune`. Beim Schärfen ist
zudem jede Wahl sicher: schlimmstenfalls wird das Gate rot, und das sieht man.
Lockern entscheidet weiter der Mensch, mit `Quality-Exception(protected.changed):`.

Lokal (`quality tamper`) wird der uncommittete Stand geprüft, inklusive noch
nicht erfasster Dateien. In CI kommt der Vergleichsstand aus `--base`.

Mit `--base` prüft der Check zwei Teile getrennt:

- **Committet** (`base...HEAD`): alle Regeln. Ein Trailer im Commit und die
  Bot-Ausnahme gelten nur für diesen Teil.
- **Uncommittet** (HEAD gegen Arbeitsverzeichnis, samt neuer Dateien): die
  lokalen Regeln. Eine erweiterte Allowlist erscheint hier als Hinweis, eine
  neue Suppression blockiert. In CI (`CI` gesetzt, ausser `false` und `0`)
  entfällt dieser Teil. Dort laufen vorher Build und Tests, und deren Ausgabe
  hat kein Autor geschrieben.

Ein lokaler Lauf mit `--base` zeigt eine Änderung so schon vor dem Commit.
Vorher meldete er «keine Umgehungsmuster», und erst nach dem Commit wurde der
Check rot.

Ohne `--base` und mit sauberem Arbeitsverzeichnis gibt es nichts zu prüfen.
Der Check meldet dann «nichts geprüft» statt grün. In CI trifft dieser Fall
`quality full` ohne `--base`: dort prüft nur der eigene Tamper-Schritt mit
`--base`.

**Der Check läuft in CI bei beiden Ereignissen**, nicht nur beim Pull Request.
Das ist seit v0.2.5 so, und der Grund ist unser eigener Arbeitsablauf:
`cc --abschliessen` merged lokal und pusht `main`, ein Pull Request entsteht
dabei nicht. Ein Check, der nur PRs kennt, sieht den Normalfall nie.

- **Pull Request:** Basis ist der Zielbranch, `origin/${{ github.base_ref }}`.
- **Push auf `main`:** Basis ist der Stand vor dem Push,
  `github.event.before`.

Die Vorlagen in `examples/` setzen beides über eine `BASE`-Variable am Schritt.
Beim Push blockiert der Check nichts — der Push ist da schon passiert. Er macht
die Änderung sichtbar und färbt `main` rot.

**Im Push-Lauf zählt der letzte grüne Stand.** War der Lauf auf dem Stand vor
dem Push rot, liegt die rote Änderung vor `github.event.before`. Ein Vergleich
nur gegen diesen Stand sähe sie nicht mehr. Ein leerer Folge-Commit ohne
Trailer machte `main` dann grün (Befund vom 30.11.2026, seit v0.2.48 behoben).
Der Check fragt deshalb die GitHub-API nach den grünen Push-Läufen desselben
Workflows auf diesem Branch. Er vergleicht gegen den letzten Commit mit grünem
Lauf auf dem First-Parent-Pfad. Ein Trailer im erweiterten Bereich begründet
die Änderung, auch in einem leeren Folge-Commit.

Der Schritt braucht dafür `GITHUB_TOKEN` und am Job `permissions: actions: read`.
Fehlt die Auskunft oder gibt es in 200 Commits keinen grünen Stand, wird der
Check rot und nennt den Grund. `quality` erkennt den Push-Lauf an
`GITHUB_EVENT_NAME=push`.

**Upgrade auf v0.2.48 oder neuer:** Das Update ändert nur das Lockfile, nicht
deinen Workflow. Ergänze im Job mit dem Tamper-Schritt das Recht und am Schritt
das Token:

```yaml
jobs:
  quality:
    permissions:
      contents: read
      actions: read
    steps:
      - name: Tamper-Check
        env:
          GITHUB_TOKEN: ${{ github.token }}
```

Der Workflow ist ein geschützter Pfad. Der Commit braucht darum einen Trailer
`Quality-Exception(protected.changed): <Begründung>`. Jede Stufe mit
Tamper-Check (`fast`, `task`, `full`, `tamper`, `gate`) liest `.github/workflows/` und
gibt einen gelben Hinweis aus, wenn Recht oder Token fehlen. Der Exit-Code
bleibt dabei gleich.

Zwei Grenzen, ehrlich benannt: Beim allerersten Push eines Branches gibt es
keinen Stand davor (`github.event.before` ist dann der Null-SHA); der Check
überspringt sich mit einem Hinweis. Nach einem Force-Push auf `main` existiert
der Stand davor nicht mehr — dann bricht der Check mit einer Meldung ab und der
Lauf wird rot. Das ist Absicht: ein Force-Push auf `main` soll auffallen.

### Bot-Ausnahme: nur von GitHub signierte Bot-Commits

Ein Bot-Diff (Dependabot, Renovate) darf Lockfiles und CI-Workflows ändern.
Sonst wäre jeder Versions-PR rot. Der Git-Autor allein reicht dafür nicht: ihn
setzt jeder selbst, etwa mit `git commit --author='dependabot[bot] <…>'`. Der
Git-Autor ist deshalb nur die Vorbedingung. Danach fragt der Check für jeden
Commit im Bereich die GitHub-API (`GET /repos/{r}/commits/{sha}`). Jeder Commit
muss drei Bedingungen erfüllen:

- `verification.verified` ist wahr und `verification.reason` ist `valid`.
- Der Committer ist `web-flow`. Mit diesem Login signiert GitHub.
- `author.login` ist `dependabot[bot]` oder `renovate[bot]`.

Merge-Commits ohne eigene Änderung zählen nicht, wie bei der Vorbedingung.
Die Regel gilt im PR-Lauf und im Push-Lauf gleich. `GITHUB_ACTOR` und der
PR-Autor zählen nicht mehr: sie bestätigen den PR, nicht den einzelnen Commit.
Der Schritt braucht `GITHUB_TOKEN` mit `contents: read`.

Fehlt die Bestätigung, entfällt die Ausnahme. Der Check nennt dann den Grund,
zum Beispiel «GITHUB_TOKEN fehlt» oder den Commit ohne Signatur. Ein Bot-Diff
wird rot statt still grün.

**Warum die Signatur trägt.** Login, Committer und E-Mail lassen sich frei
setzen. GitHub leitet `author.login` aus der E-Mail ab und nennt bei einer
gefälschten Adresse also Dependabot. GitHub signiert einen Commit aber nur,
wenn der Autor auch der ist, der ihn erzeugt. Ein Experiment vom 2026-10-26 in
einem Wegwerf-Repository hat das bestätigt:

| Weg                                                   | `author.login`      | Committer           | verified |
| ----------------------------------------------------- | ------------------- | ------------------- | -------- |
| Echter Dependabot-Commit                              | dependabot[bot]     | web-flow            | ja       |
| Contents-API mit User-Token, Autor Dependabot         | dependabot[bot]     | Mensch              | nein     |
| dito, Committer «GitHub <noreply@github.com>» gesetzt | dependabot[bot]     | web-flow            | nein     |
| Workflow mit `GITHUB_TOKEN`, Autor Dependabot         | dependabot[bot]     | github-actions[bot] | nein     |
| Workflow mit `GITHUB_TOKEN`, ohne Autor               | github-actions[bot] | web-flow            | ja       |

Die letzte Zeile erklärt die feste Liste der Bots. Einen signierten Commit von
`github-actions[bot]` erzeugt jeder, der einen Workflow pushen darf.

**Grenzen:**

- **Renovate** signiert nur mit `platformCommit: enabled`. Ohne diese
  Einstellung entfällt die Ausnahme, und jeder Renovate-PR wird rot. Heute
  nutzt kein Konsument Renovate.
- Ändert ein Mensch etwas auf einem Bot-PR, wird der Check rot. Das ist
  gewollt. Den Commit des Menschen begründet ein `Quality-Exception`-Trailer.
- Pro Commit kommt ein API-Aufruf dazu. Bot-PRs haben meist einen Commit.

### Das Werkzeug kommt aus der Basis

Ein PR kann mit seinem Lockfile die quality-Version austauschen, die ihn
selbst prüft. Die Vorlagen in `examples/` laden das Werkzeug deshalb aus dem
Stand der Basis: Sie lesen die Version aus dem Lockfile der Basis und klonen
quality in genau dieser Version. quality hat keine Laufzeit-Abhängigkeiten,
der Klon genügt. Findet der Schritt keine Version im Lockfile der Basis, bricht
er ab. Ein Rückfall auf die Version aus dem PR hebelte den Schutz aus.

Auch hier bleibt eine Grenze. Bei `pull_request` stammt der Workflow selbst aus
dem PR. Ein PR kann den Tamper-Schritt also umschreiben. Der Check meldet die
Änderung am Workflow als `protected.changed`, solange er noch läuft. Vollständig
schützt erst die Branch-Regel: Tamper-Check als Required Check und ein
Code-Owner-Review für `.github/workflows/`.

Jeder Treffer lässt sich mit einem Commit-Trailer durchwinken:

```
Quality-Exception(test.skipped): Test hängt an einem externen Dienst, Ticket #123
```

Die Treffer verschwinden dadurch nicht aus der Ausgabe — sie blockieren nur
nicht mehr.

Der Trailer nennt die Regel, die er entschuldigt, in Klammern. Mehrere Regeln
trennt ein Komma. Der Name vor dem Punkt steht für die ganze Familie:

```
Quality-Exception(dependency.changed): axios 1.8 behebt CVE-2026-1234
Quality-Exception(dependency.changed, test.skipped): Ticket #123
Quality-Exception(suppression): Typen der Bibliothek fehlen
```

Die Ausgabe des Checks nennt die Regel je Treffer in eckigen Klammern und
schlägt den passenden Trailer vor. Ein Trailer mit Regel entschuldigt nur Funde
dieser Regel. Der Anlass: jede Lockfile-Änderung braucht einen Trailer, und der
entschuldigte bisher auch eine Suppression im selben Bereich.

Ein Trailer ohne Regel (`Quality-Exception: <Grund>`) zählt nicht. Er liess
früher jeden Fund durch, also mehr als gemeint. Der Check nennt einen solchen
Trailer und blockiert weiter.

**Die Grenze ehrlich benannt:** Ein Agent kann diesen Trailer selbst setzen.
Der Mechanismus macht Umgehung nicht unmöglich, sondern _unübersehbar_ — sie
steht dann als Begründung in der Commit-Historie statt still im Code. Das ist
der eigentliche Unterschied zu einem beiläufigen `@ts-ignore`.

**Wer die Ausnahme freigibt:** Ein Agent setzt den Trailer nie von sich aus. Er
braucht das OK des Menschen. In Projekten mit einem Manager von agent-desk darf
der Manager `test.deleted` und `test.assertions-removed` freigeben. Dafür gelten
zwei Bedingungen: Der vom Menschen freigegebene Plan entfernt die Funktion, und
der Manager hat die Liste der entfernten Tests selbst gegen den Plan geprüft.
Der Check sieht nicht, wer freigegeben hat. Die Regel steht darum im Skill
`quality-workflow`.

## Claude-Code-Plugin

Dasselbe Repo ist ein Claude-Code-Plugin. Es installiert drei Hooks und drei
Skills (Abschnitt [Skills](#skills)).

```
/plugin marketplace add klarplan/quality
/plugin install quality@standout
```

Aktualisieren nach einem Release, in der Shell:

```
claude plugin marketplace update standout
claude plugin update quality@standout
```

Claude Code holt den Stand vom Default-Branch `main`, nicht vom Git-Tag. Die
Versionsnummer liest es aus `.claude-plugin/plugin.json`. Ein neuer Commit
erreicht die Nutzer erst, wenn diese Nummer steigt. Laufende Sessions behalten
die alte Version. Starte sie neu oder rufe `/reload-plugins` auf. Wie ein
Release entsteht, steht unter [Release von quality](#release-von-quality).

| Hook        | Wann               | Was                                                                                                                                                                                                   |
| ----------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PreToolUse  | vor Edit/Write     | verweigert Schreibzugriff auf Baselines, Gate- und Linter-Konfiguration, CI-Workflows; bei einer Baseline nennt die Ablehnung `quality prune`. tsconfig und Test-Runner-Konfiguration sperrt er nicht |
| PostToolUse | nach jedem Edit    | formatiert und lintet **die eine** geänderte Datei, meldet Fundstellen zurück                                                                                                                         |
| Stop        | vor Task-Abschluss | führt `quality fast --check` aus und blockiert, solange etwas rot ist                                                                                                                                 |

Vier Eigenschaften sind dabei wichtiger als die Hooks selbst:

**Ohne `quality.yml` passiert nichts.** In Projekten ohne Gate beenden sich
alle drei Hooks sofort mit 0. Das Plugin darf global installiert sein, ohne
irgendwo im Weg zu stehen.

**Der Stop-Hook gibt nach drei Runden auf.** Danach fordert er den Agenten auf,
dem Menschen zu berichten, statt weiterzubasteln — und lässt beim nächsten
Versuch durch. Ein Gate, das endlos blockiert, verbrennt Kontext und provoziert
genau die Umgehungen, die es verhindern soll. Ein Timeout lässt ebenfalls
durch, weist aber darauf hin, dass der Stand ungeprüft ist.

**Der PostToolUse-Hook schweigt bei Lücken im Setup.** Fehlt dem Checkout
node_modules, vendor, .venv oder ein eigenes ddev-Projekt, betrifft das nicht
die bearbeitete Datei. Ein Worktree vor `./worktree-setup.sh` meldete sonst
nach jeder neuen Datei denselben Fehler. Der Hook ruft darum
`quality fix --allow-setup-gaps` auf und lässt durch. Der Stop-Hook meldet die
Lücke einmal am Ende. Eine Störung wie «ddev antwortet nicht» meldet der
PostToolUse-Hook weiter sofort.

**Der Stop-Hook ändert nichts und stört keine Integration.** Er formatiert
nur prüfend; die Meldung nennt `quality fix` als Reparaturweg. In zwei Lagen
hält er sich ganz heraus. Die erste ist eine laufende Integration: ein offener
Merge, Cherry-Pick, Revert oder Rebase. Dann gehören die uncommitteten Dateien
nicht der Session. Die zweite ist die Manager-Session von agent-desk,
erkennbar an der ersten Zeile der `WORKER.md`: `# Manager-Instruktionen`, in
älteren Dateien `# Koordinations-Instruktionen`. Sie integriert nur, und das
Gate von `cc --integrieren` prüft dort selbst. Formatierte der Hook während
dieses Gates, wertete agent-desk das Gate als rot, oder die Formatierung landete
unbemerkt im Merge-Commit.

**Die Meldungen der Werkzeuge kommen vollständig beim Agenten an**, nicht nur
die Information, dass etwas rot ist. „oxlint fehlgeschlagen" kann niemand
beheben; `src/a.ts:3:9: 'x' is declared but never used` schon.

### Skills

| Skill              | Wofür                                                                                |
| ------------------ | ------------------------------------------------------------------------------------ |
| `quality-workflow` | Arbeitsablauf und Grenzen in Projekten mit `quality.yml`                             |
| `sichtpruefung`    | Seite headless auf Überlauf prüfen, PNGs je Breite und Farbschema                    |
| `code-audit`       | Code-Audit mit dem Workflow-Tool, als Delta oder voll, mit Bericht und Behebungsplan |
| `testsuite-tempo`  | Langsame Testsuite messen, Ursachen beheben, sicher auf parallele Läufe umstellen    |

`code-audit` liest die Projektschicht `.claude/code-audit.yml`. Fehlt sie,
gelten Standardwerte. Die Schlüssel und die Schritte stehen in
`skills/code-audit/SKILL.md`, das Design in
`docs/superpowers/specs/2026-12-02-code-audit-design.md`.

### Lokal weicher als in CI

Zwei Tamper-Regeln — geänderte Gate-Konfiguration und geänderte Lockfiles —
melden lokal nur, ohne zu blockieren. Ein geändertes Skript in `package.json`
oder `composer.json` gehört nicht dazu: `gate.script-changed` blockiert auch
lokal. Sie beschreiben Arbeit, die vom Menschen
kommt, und lokal gibt es noch keinen Commit, in dem eine Ausnahme stehen
könnte: ein Projekt käme sonst nicht einmal durch sein eigenes Onboarding, weil
das Anlegen der `quality.yml` das Gate schliesst. In CI zählen beide Regeln
normal. Was Agentenverhalten betrifft — Suppressions, stillgelegte oder
gelöschte Tests — blockiert auch lokal.

## CI

Unter `examples/` liegen zwei Vorlagen zum Kopieren nach
`.github/workflows/quality.yml`. Sie sind bewusst dünn — die Logik steckt im
Paket, nicht im YAML, damit ein Framework-Update über `composer update` wirkt
statt über eine Workflow-Version.

Zwei Dinge sind dabei wesentlich: `fetch-depth: 0` beim Checkout, sonst fehlt
dem Tamper-Check die Vergleichsbasis; und `if: always()` bei den nachgelagerten
Schritten, damit ein PR in einer Runde alles erfährt statt in zweien.

Ein Punkt hängt am Runner-Typ statt am YAML: **PHPStans Cache liegt im
System-Temp**, je Checkout in einem eigenen Ordner `phpstan-<hash>`. Unter
Linux ist das `/tmp/phpstan-<hash>`, unter macOS der Ordner aus `$TMPDIR`.
quality setzt dafür `TMPDIR` für PHPStan auf diesen Ordner. Bis 2.3.5
speicherte PHPStan im Cache absolute Pfade in den Phar des Checkouts, der ihn
schrieb. Mit einem gemeinsamen Cache brach PHPStan deshalb ab, sobald das Board
einen anderen Worktree gelöscht hatte (phpstan/phpstan#15607). PHPStan 2.3.6
behebt diesen Fehler. Der eigene Cache bleibt trotzdem: Er trennt parallele
Läufe, und ein Fehler im Cache trifft nur einen Checkout. Caches gelöschter
Checkouts räumt quality beim nächsten Lauf weg. Ein neuer Worktree startet kalt. Auf `ubuntu-latest` ist der System-Temp bei jedem Lauf leer,
die Analyse läuft also immer kalt — in rankscan/application 86s statt 6s. Dort
lohnt `actions/cache` auf diesen Pfad; der Block steht auskommentiert in beiden
Vorlagen. Auf einem self-hosted Runner ist er überflüssig, und ein
projektlokales `tmpDir` in `phpstan.neon` verhindert den warmen Cache sogar —
beim Wechsel gehört es entfernt.

Die Vorlagen laufen unverändert auf einem self-hosted Runner — nur `runs-on`
ändert sich auf `[self-hosted, linux]`. Das kostet null Actions-Minuten, auch
in privaten Repos. Die Grenzen: nur private Repos, und ein Ausfall heisst
hängend statt rot. Die Skripte zum Einrichten liegen unter
[`runner/`](runner/). Die Betriebsdoku der Runner-VM liegt nicht in diesem
öffentlichen Repo.

## Board-Gate: `quality gate`

Das Board (`cc --abschliessen`, `cc --integrieren`) ruft vor dem Push den
Gate-Befehl aus `~/.cc/projects.toml` auf. `quality gate` bündelt, was dabei in
jedem Projekt gleich ist:

```bash
quality gate [--base <ref>] [--build] [--secrets]
```

1. **Basis:** `--base`, sonst `CC_INTEGRATION_BASE`, sonst `origin/main`. Das
   Board setzt `CC_INTEGRATION_BASE` auf den Commit von `main` vor dem Merge.
   Die Zeile `Basis: …` am Anfang nennt die Basis, mit der das Gate prüft.
2. **Abbruch mit Exit 2:** bei einem offenen Merge (`MERGE_HEAD`) und bei einer
   Basis, die kein Commit ist. Das Board committet den Merge vor dem Gate. Ein
   offener Merge entsteht nur von Hand: Committe ihn und starte das Gate erneut.
3. **Stufe:** `quality task --base <basis>`, mit `--build` `quality full`. Der
   Tamper-Check läuft in der Stufe mit.
   `--only`, `--files` und `--all` gibt es für `gate` nicht. Mit ihnen
   meldete das Gate grün, obwohl Tests oder Tamper-Check nicht liefen.
4. **Secret-Scan (`--secrets`):** gitleaks 8.30.1 über die Commits
   `HEAD --not <basis>`. Ist HEAD ein Merge-Commit, prüft ein zweiter Lauf
   dessen kombinierten Diff. Dort steht, was beim Lösen von Konflikten
   dazukam. Liegt `.gitleaks.toml` im Repo, nehmen beide Läufe sie als
   Konfiguration.
5. **Ergebnis:** Jeder Teil läuft, auch nach einem roten Teil. Am Ende steht
   «Gate grün» oder die Liste der roten Teile. Exit 0 nur, wenn alles grün ist.

gitleaks kommt aus dem Paket, nicht vom Projekt. Version und Prüfsummen für
macOS (arm64, x64) und Linux (arm64, x64) stehen in `lib/gitleaks.mjs`. Der
erste Lauf lädt das Archiv von GitHub, prüft die Prüfsumme und legt die Datei
unter `${XDG_CACHE_HOME:-~/.cache}/standout-quality/gitleaks-8.30.1/` ab. Bei
falscher Prüfsumme bleibt nichts liegen, und der Secret-Scan ist rot.

Nicht im Kommando: die Installation der Abhängigkeiten und Extras eines
Projekts, etwa Tests von Deploy-Skripten. Das Muster für jedes Projekt ist
darum **Installation + Extras + `quality gate`**.

### Vorlagen für den Gate-Befehl

PHP mit composer, ohne Extras (Registerzeile):

```toml
gate = "cd backend && composer install --no-interaction --prefer-dist --no-progress -q && vendor/bin/quality gate --secrets"
```

Node mit npm (Registerzeile):

```toml
gate = "npm ci --no-audit --no-fund --loglevel=error && npx quality gate --secrets"
```

Python mit venv (Registerzeile):

```toml
gate = "{ test -x .venv/bin/python || python3 -m venv .venv; } && .venv/bin/pip install -q -r requirements-dev.txt && npx quality gate --secrets"
```

Mit Extras oder ddev gehört der Ablauf in `scripts/gate.sh`. Die Registerzeile
lautet dann `gate = "bash scripts/gate.sh"`:

```bash
#!/usr/bin/env bash
# Board-Gate: Installation, Extras, quality gate. Jeder Teil läuft.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

ddev exec composer install --no-interaction --no-progress --quiet || exit 1
ddev exec npm ci --no-audit --no-fund --loglevel=error || exit 1

rot=0
bash scripts/test-deploy-gate.sh || rot=1

# Die Host-Shell setzt die Basis ein, bevor ddev den Befehl im Container startet.
ddev exec vendor/bin/quality gate --secrets \
  --base "${CC_INTEGRATION_BASE:-$(git rev-parse origin/main)}" || rot=1
exit $rot
```

Im ddev-Container sieht `quality gate` die Variable `CC_INTEGRATION_BASE` des
Hosts nicht. Gib die Basis darum mit `--base` mit. `scripts/gate.sh` ist ein
geschützter Pfad. Eine Änderung daran braucht einen Trailer
`Quality-Exception(protected.changed):` von René.

## Vor dem Deploy: `quality deploy-check`

Das CI-Gate allein hält kein Deploy auf. `cc --abschliessen` pusht direkt auf
`main`, der CI-Lauf startet erst danach. Ein Deploy-Skript, das nicht nachfragt,
liefert deshalb auch einen roten oder noch laufenden Stand aus. So lief es bis
zum 14.10.2026 in adboard, resplan, calcup und rankscan.

`quality deploy-check` fragt GitHub, ob auf dem Commit alle Pflicht-Checks grün
sind:

```bash
quality deploy-check              # HEAD
quality deploy-check origin/main  # ein anderer Ref
quality deploy-check --wait 900   # auf laufende Checks warten, höchstens 15 Minuten
```

- **Welche Checks zählen**, sagen Branch Protection und Rulesets des
  Standardbranches. Bindet die Protection einen Check an eine App, zählt nur
  ein Lauf dieser App.
- **Ohne Branch Protection** gilt die Ersatzliste aus `quality.yml` (siehe
  unten). Das betrifft private Repos im GitHub-Plan «free».
- **Nur `success` ist grün.** `skipped` und `neutral` zählen nicht: ein
  übersprungenes Gate hat nichts geprüft. Nach einem Re-Run zählt der jüngste Lauf.
- **Exit-Codes:** `0` grün, `1` blockiert (rot, läuft, fehlt), `2` keine Aussage
  möglich (kein `gh`, kein Login, kein Netz, keine Pflicht-Checks). Jede
  Unklarheit blockiert.
- **Ein ungepushter Commit** hat keinen Lauf und endet mit «fehlt».
- **Auf stdout** steht genau eine Zeile, etwa
  `deploy-check: grün <sha> quality,tests`. Ein Deploy-Skript übernimmt sie ins
  Log oder in eine Tag-Nachricht.

### Ersatzliste in `quality.yml`

Private Repos im GitHub-Plan «free» haben weder Branch Protection noch
Rulesets. Die API antwortet auf Rulesets mit HTTP 403 «Upgrade to GitHub Pro».
Für diesen Fall führt das Projekt die Pflicht-Checks selbst:

```yaml
deploy:
  required_checks: [quality, audit]
```

- **Die Liste gilt nur, wenn GitHub keine Pflicht-Checks liefert.** Liefert
  die API welche, gelten nur diese.
- **Die Liste kommt aus dem Ziel-Commit**, nicht aus dem Arbeitsbaum. Eine
  lokale Änderung umgeht das Gate nicht.
- **`quality` zählt immer mit**, auch wenn die Liste ihn nicht nennt. In diesem
  Job läuft der Tamper-Check. Der Job darf darum nicht anders heissen.
- **Nur Läufe von GitHub Actions zählen.** Einen Commit-Status gleichen Namens
  kann jeder mit Schreibrecht setzen.
- **Einen Check streichen ist eine Lockerung.** Der Tamper-Check meldet es,
  und der Commit braucht `Quality-Exception(protected.changed): <Grund>`.
  Einen Check ergänzen schärft und braucht nichts.
- **Fehlt die Liste oder ist sie ungültig,** endet `deploy-check` mit Exit `2`.

Für den Notfall gibt es einen Override, nur mit Begründung:

```bash
QUALITY_DEPLOY_OVERRIDE="Hotfix Login, Runner ausgefallen" ./scripts/deploy.sh
```

Die Prüfung läuft trotzdem und meldet ihr Ergebnis. Danach lässt sie durch und
schreibt `deploy-check: override <sha> — <Begründung>`. Ein leerer Wert zählt
nicht. Wie der Aufruf in ein Deploy-Skript gehört, zeigt
[`examples/deploy-gate.sh`](examples/deploy-gate.sh).

## Release von quality

Ein Release-Commit entsteht nur auf einem `main` mit grüner CI. Das
Claude-Code-Plugin holt `main`, sobald die Version in `plugin.json` steigt. Ein
roter Release-Commit ginge so direkt in die Hooks aller Konten. Am 13.11.2026
lag 0.2.29 auf einem roten `main` und wurde verworfen. Der Fehler trat nur
unter Linux auf, lokal war alles grün.

Erzeuge den Versions-Commit deshalb nur mit dem Skript, nie von Hand:

```bash
git switch main && git pull --ff-only
node scripts/release.mjs <x.y.z>
```

Das Skript bricht ab und ändert keine Datei, wenn eine Bedingung fehlt:

- Das Arbeitsverzeichnis ist sauber.
- Ausgecheckt ist der Branch `main`.
- HEAD ist gleich `origin/main`. Das Skript holt dafür vorher `origin/main`.
- Die neue Version ist höher als die in `package.json`.
- `deploy-check` meldet für HEAD grün (Exit 0).

Danach hebt es die Version in `package.json`, `package-lock.json`,
`.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` und in den
Pins dieser README. Es committet `build: Version <x.y.z>`. Die Zeile von
`deploy-check` steht in der Commit-Message.

Das Skript setzt keinen Tag und pusht nicht. Ergänze die Commit-Message um den
Inhalt des Releases (`git commit --amend`). Pushe dann `main` und setze den Tag
`v<x.y.z>`. Ist `main` rot, bring zuerst den Fix auf `main`. Warte, bis die CI
grün ist, und starte das Skript neu.

Für den Notfall gilt derselbe Override wie beim Deploy:
`QUALITY_DEPLOY_OVERRIDE="<Begründung>" node scripts/release.mjs <x.y.z>`. Die
Override-Zeile mit Begründung steht dann in der Commit-Message.

## Was das Framework NICHT vereinheitlicht

Den **Linter im JS-Stack**: existiert ein `lint`-Skript, wird es aufgerufen.
adboard nutzt oxlint, resplan `eslint-config-next` — beides bleibt. Das Skript
läuft mit dem Paketmanager des Projekts; welcher das ist, sagt das Feld
`packageManager` im package.json, sonst das Lockfile. Unter `level: strict`
hängt das Gate die passende Option an (`--max-warnings=0` für eslint,
`--deny-warnings` für oxlint). `next lint` und `expo lint` zählen als eslint.
Setzt ein `expo lint`-Skript `--max-warnings 0` schon selbst, hängt das Gate
nichts an: expo verwirft die Option, wenn sie doppelt kommt. Erkennt das Gate
den Linter im Skript nicht, bleibt das Skript unverändert und der Schritt
meldet, dass strict hier nicht greift.

Den **Formatierungsstil**: `configs/prettier.config.js` ist ein Startwert für
neue Projekte. Bestehende Projekte passen ihn an ihren Stil an, bevor sie
einmalig durchformatieren. Konsistenz innerhalb eines Projekts zählt;
projektübergreifend zählt sie nicht genug, um dafür halbe Codebasen anzufassen.

**`.git/info/exclude`** gilt auch für prettier. prettier liest selbst nur
`.gitignore` und `.prettierignore`. Das Gate fragt git nach den ungetrackten
Dateien, die `info/exclude` ausschliesst, und nimmt sie aus der Prüfung. Ein
ganz ausgeschlossener Ordner zählt dabei als ein Eintrag, auch ein grosses
`node_modules`. So braucht die `WORKER.md` des Boards in keinem Projekt eine
Zeile in `.prettierignore`. Scheitert der Abgleich, nennt der fmt-Schritt den
Grund als Hinweis.

## Entwicklung

```bash
npm ci
node bin/quality full
```

Das Repo prüft sich mit seinem eigenen Gate. `full` führt prettier, oxlint,
tsc und die Tests aus. Ohne `npm ci` fehlen die drei Werkzeuge, und das Gate
überspringt ihre Schritte. Die CI führt `npm ci` deshalb vor dem Gate aus.

- **Typen:** tsc prüft die `.mjs`-Dateien über `checkJs` mit
  `tsconfig.strict.json`. Die Typen stehen als JSDoc im Code; gemeinsame
  Formen liegen in `lib/types.mjs`.
- **CLI:** Der Code steht in `bin/quality.mjs`. `bin/quality` ist nur der
  Starter ohne Endung, denn tsc und oxlint erkennen Dateien ohne Endung nicht.
- **Build:** Der Schritt entfällt. Das Paket ist reines ESM, Node führt es
  ohne Übersetzung aus.

Die Werkzeuge sind devDependencies. Der Runner selbst kommt ohne
Laufzeit-Abhängigkeiten aus — bei einer Composer-Installation liegt kein
`node_modules` daneben. Deshalb auch der eigene, bewusst eng begrenzte
YAML-Leser in `lib/yaml.mjs`.
