---
name: testsuite-tempo
description: Use when a test suite or the test step of a merge gate is slow, got slower, or varies strongly between runs, or when tests should run in parallel — PHPUnit, Pest, paratest, Vitest, pytest, pytest-xdist. Trigger, "Testsuite schneller", "Gate dauert zu lange", "Tests parallel", "langsamste Tests", "slow tests", "speed up tests".
---

# Testsuite schneller machen

**Grundsatz:** Behebe zuerst, worauf die Suite wartet. Verteile sie erst danach auf
mehrere Prozesse. Parallelität versteckt Wartezeit, sie behebt sie nicht. Sie bringt
ausserdem eine Abhängigkeit, geteilte Dateien und eine Ausnahme vom Gate mit.

## 1. Messen

Halte je Lauf vier Werte fest: Wanduhr, CPU-Zeit (user + sys), Last und Zahl der Tests.

```bash
sysctl -n vm.loadavg   # Linux: cat /proc/loadavg
/usr/bin/time -p php artisan test --log-junit=/tmp/vorher.xml
```

Zwei Zeiten ohne Last sind nicht vergleichbar. Dieselbe Suite kann auf einem belasteten
Rechner dreimal so lange dauern. Miss vorher und nachher auf ruhigem Rechner, dazu einmal
unter Last. Wird der Rechner nicht ruhig, vergleiche die CPU-Zeit und miss alten und neuen
Stand direkt nacheinander. Bewahre die JUnit-Datei auf: Sie ist die Testliste für Schritt 4.

| CPU-Zeit gegen Wanduhr                 | Bedeutung     | Nächster Schritt                      |
| -------------------------------------- | ------------- | ------------------------------------- |
| CPU deutlich kleiner, Rechner ruhig    | Tests warten  | Schritt 2, Wartezeit                  |
| CPU deutlich kleiner, Rechner belastet | unklar        | langsamste Klasse einzeln messen      |
| CPU fast gleich Wanduhr                | Tests rechnen | Schritt 2, Rechenzeit, dann Schritt 3 |

Die langsamste Klasse einzeln entscheidet den unklaren Fall. Braucht sie 30 s Wanduhr und
1 s CPU, wartet sie.

| Werkzeug | Langsamste Tests                       | Parallel                                                                                                            | Ein Test, ein Prozess                |
| -------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| PHPUnit  | `--log-junit=<datei>`, Attribut `time` | `php artisan test --parallel --processes=<n>` (Paket `brianium/paratest`), ohne Laravel `vendor/bin/paratest -p<n>` | `vendor/bin/phpunit --filter <name>` |
| Pest     | `--profile`                            | `--parallel --processes=<n>`                                                                                        | `--filter <name>`                    |
| Vitest   | `--reporter=json --outputFile=<datei>` | Standard, Grenze mit `--maxWorkers=<n>`                                                                             | `vitest run <datei> -t <name>`       |
| pytest   | `--durations=30`                       | `-n <n>` (Paket `pytest-xdist`)                                                                                     | `pytest <datei>::<test> -n 0`        |

## 2. Ursachen beheben

Behebe nur, was die Messung zeigt. Ändere keine Assertion. Miss nach jeder Änderung neu.

**Wartezeit**

- **Anfragen ohne Fake.** Der Code fängt den Fehler ab, der Test bleibt grün und wartet auf
  Namensauflösung und Wiederholung. Verbiete echte Anfragen für die ganze Suite:
  `Http::preventStrayRequests()` in `tests/TestCase.php`, `pytest-socket`, in Vitest ein
  `fetch`, das wirft.
  Prüf danach die Assertions, die Anfragen zählen oder ausschliessen. Laravel zeichnet eine
  verbotene Anfrage nicht auf: `assertNothingSent` und `assertSentCount` bleiben grün, wenn
  der Code die Ausnahme abfängt. Zeichne sie in `TestCase` auf (`Http::globalMiddleware` mit
  `Http::recordRequestResponsePair`) oder fake alle Ziele. Beweise es mit einer Mutation:
  Bau den Fehler ein, den der Test verhindern soll. Er muss rot werden.
- **Echte Pausen.** Backoff, Drosselung, `sleep`, feste Timer. Nimm eine gefälschte Uhr oder
  setz die Konstante im Test herunter.
- **Sperren.** Eine offene Transaktion lässt den nächsten Zugriff bis zum Timeout warten.
- **Test-Server.** Prüf das Intervall, in dem sie ihr Ende bemerken.

**Rechenzeit**

- **App-Start je Test.** Laravel: Traits `WithCachedConfig` und `WithCachedRoutes`.
- **Passwort-Hash, Debugger, Coverage, Monitoring-Pakete.** `BCRYPT_ROUNDS=4`, Xdebug und
  pcov aus, Pulse, Telescope und Nightwatch aus.
- **Prozessstarts und grosse Fixtures.** Einmal je Lauf bauen und kopieren.
- **DOM-Umgebung.** jsdom nur in den Dateien, die ein DOM brauchen.

## 3. Parallelisieren

Miss den seriellen Lauf nach Schritt 2 neu. Bringt Parallelität auch unter Last kaum noch
etwas, lass den Lauf seriell und sag es.

1. **Paketversion prüfen.** `paratest` hängt an der Hauptversion von PHPUnit. Prüf im Diff
   der Lockdatei, dass sich kein anderes Paket ändert.
2. **Geteiltes suchen.** Feste Pfade in `storage/`, `/tmp` oder `resources/`, erzeugte
   Schlüssel, Ports, Redis, Prozesslisten, eine Datenbank ausserhalb des Speichers. Gib
   jedem Prozess eigenes (Prozess-ID, bei paratest `TEST_TOKEN`, bei
   pytest-xdist `PYTEST_XDIST_WORKER`) oder nimm eine Dateisperre.

   **Miss danach die angefassten Dateien. Die Messung ist Pflicht.** Die Suche findet keinen
   Pfad, den ein Framework oder eine Konfiguration zusammensetzt.

   Nimm für jede Messung einen frischen Checkout mit installierten Paketen, wie in der CI. Im
   benutzten Checkout liegen kompilierte Views und einmal erzeugte Schlüssel schon vor. Die
   Tests lesen sie dann nur, und die Messung bleibt leer. Lass die ganze Suite parallel laufen.
   Niemand arbeitet derweil im Checkout. Läuft das Gate in einem Container, führ alle drei
   Zeilen in einer Shell im Container aus, zum Beispiel mit `ddev ssh`.

   ```bash
   marke=$(mktemp)
   php artisan test --parallel --processes=<n>
   find . -newer "$marke" -not -path '*/.git/*'
   ```

   Übrig bleiben dürfen nur diese Treffer:

   - Ordner und Dateien je Prozess, mit der Kennung des Prozesses im Namen
   - eine Datei hinter einer Dateisperre, wenn jeder Zugriff im Code die Sperre nimmt
   - ein Log, in das alle nur anhängen
   - der Cache des Testwerkzeugs, bei Vitest `node_modules/.vite` und `node_modules/.vitest-cache`
   - der Elternordner eines erlaubten Treffers, wenn kein Test direkt darin eine andere Datei
     anlegt oder löscht. Prüf das im Code.

   Jeden anderen Treffer trennst du und misst neu. Filtere nicht mit `-type f`: Eine Datei, die
   ein Test anlegt und wieder löscht, zeigt sich nur am geänderten Ordner.

   Für eine kürzere Ausgabe halte den Cache aus dem Repo: `vendor/bin/paratest` mit
   `--cache-directory="$(mktemp -d)"`, pytest mit `PYTHONDONTWRITEBYTECODE=1` und
   `-p no:cacheprovider`. Diese Zusätze gelten nur für die Messung in der Shell. Schreib sie
   nicht in `test_command`: Das Gate startet den Befehl ohne Shell.

   Die Messung sieht nicht: Dateien ausserhalb des Repos (zum Beispiel `/tmp`), Ports, Redis,
   und welcher Prozess eine Datei angefasst hat. Dafür bleibt die Suche.

   Laravel: Ruf `Storage::fake` für jede benutzte Disk zentral in `tests/TestCase.php` auf.
   Sonst schreibt und löscht jeder Test ohne eigenen Fake auf der echten Disk. IDs beginnen in
   jedem Prozess bei 1, darum trifft ein Prozess den Ordner eines anderen.

3. **Prozesszahl messen.** Miss seriell und mehrere Zahlen, je zweimal. Nimm die kleinste,
   die höchstens 10 % langsamer ist als die beste. Bleib höchstens bei der Kernzahl des kleinsten Runners,
   der denselben Befehl ausführt. Teilen sich mehrere Projekte
   den Rechner, nimm höchstens die Hälfte seiner Kerne.

## 4. Bedingungen für die Umstellung

Stell das Gate erst um, wenn alle Punkte belegt sind. Fehlt einer, bleibt der serielle Lauf.
Die Korrekturen aus Schritt 2 brauchen diese Liste nicht: Sie gehen als eigener Commit mit
einem grünen Gate voraus.

**Lokal, bevor du nach dem OK fragst:**

- [ ] Die Messung der angefassten Dateien (Schritt 3, Punkt 2) am Stand, den du umstellst.
      Ihre Ausgabe zeigt nur, was dort erlaubt ist.
- [ ] Zehn grüne Läufe hintereinander, davon drei unter erzeugter Last. Ein roter Lauf setzt
      die Zählung auf null, und du suchst seine Ursache. Zehn grüne Läufe beweisen nicht, dass
      es keine Kollision gibt.
- [ ] Dieselben Tests wie vorher, verglichen über die Namen aus JUnit, nicht nur über die Zahl.
- [ ] Ein absichtlich roter Test endet mit dem neuen Befehl mit einem Exit-Code ungleich 0.
- [ ] Ein einzelner Test läuft weiter ohne Parallelität.

**Auf dem Branch, nach dem OK und vor dem Merge:**

- [ ] Derselbe rote Test macht das ganze Gate rot. Danach entfernst du ihn.
- [ ] Die CI ist auf dem Branch grün.

**Der Befehl steht in `quality.yml`.** Eine Änderung an `test_command` und an der Lockdatei
meldet der Tamper-Check als `protected.changed` und `dependency.changed`. Leg dem Menschen
den Befehl, die Messung und den Wortlaut beider Trailer vor. Erst nach seinem OK kommt
`Quality-Exception(<regel>): <Grund>` in den Commit. Der Hook sperrt
`quality.yml` für dich: Du bereitest den Patch vor, der Mensch wendet ihn an, du committest
mit den freigegebenen Trailern.

Ändert sich nach den zehn Läufen die Testumgebung, zum Beispiel `TestCase.php`, misst
du die angefassten Dateien neu und zählst neu.

## 5. Festhalten

Schreib in die Doku des Projekts: Aufrufe, Prozesszahl mit Grund, was geteilt ist, und diese
Tabelle.

| Stand | Prozesse | Wanduhr | CPU | Last | Tests |
| ----- | -------: | ------: | --: | ---: | ----: |

In den Bericht gehören auch jeder rote Lauf und jede Schätzung, als solche benannt.

## Grenzen

- **Kein Test verschwindet ohne Vorlage.** Lohnt sich Kürzen, legst du eine Liste vor: Test,
  Grund, Ersparnis. Ähnliche Tests kosten meist fast nichts.
- **Kein `skip` und kein automatisches Wiederholen.** Ein Test, der nur parallel rot wird,
  zeigt geteilten Zustand. Finde ihn oder bleib seriell.
- **Keine Ausnahme vom Gate ohne OK.** Auch nicht, wenn die Änderung gewollt ist und die
  Zeit drängt.
