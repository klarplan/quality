# Deploy-Runner: mehrere Ziele je Repo

Stand 11.12.2026. Freigegeben von René über den Plan des Tasks.

## Anlass

mcp-servers deployt seit d4cdbf3 auf zwei Ziele. Die Knopf-Eingabe `ziel` wählt die Konfiguration:
`standout` nimmt `deploy/<server>.conf` (`PRODUCTION_ZIEL="lightsail-box"`), `klarplan` nimmt `deploy/klarplan/<server>.conf` (`PRODUCTION_ZIEL="klarplan-mcp-box"`).
Der Runner kannte nur ein Ziel je Repo. Ein Klarplan-Lauf bekam den Schlüssel von `lightsail-box` und fand den Alias `klarplan-mcp-box` nicht.

## Ziel und Grenzen

- Ein Repo darf mehrere Ziele haben.
- Ein Job bekommt nur den Schlüssel des einen Ziels, das er braucht.
- Repos mit einem Ziel verhalten sich wie bisher. Der Standout-Deploy von mcp-servers bleibt gleich.

## Ansätze

1. **Dritte Spalte «Wert» in `repo-ziele.conf` (gewählt).** Der Hook liest `inputs.ziel` aus dem Event und gibt den Wert mit. Der Loop wählt damit die Zeile. Der Knopf von mcp-servers bleibt gleich.
2. Knopf-Werte gleich den Alias-Namen. Spart die Spalte, ändert aber Knopf und `deploy.yml` von mcp-servers.
3. Alle Schlüssel des Repos freigeben. Einfach, gibt aber mehr frei als nötig.
4. Zweite Anfrage aus `bin/deploy` nach dem Checkout. Bricht die Regel «nur die erste Anfrage zählt».

Der Hook läuft vor dem Checkout. `PRODUCTION_ZIEL` ist dort nicht lesbar, nur das Event. Darum trägt der Knopf-Wert die Wahl.
Der Wert stammt vom Auslöser des Laufs. Das ist dieselbe Vertrauensstufe wie die übrigen Eingaben. Die erlaubten Ziele legt weiter `repo-ziele.conf` fest (root).

## Regeln

`repo-ziele.conf`: `repo|ziel` oder `repo|ziel|wert`, mehrere Zeilen je Repo erlaubt.

`repo_ziel <conf> <repo> [wert]` (`runner/deploy/schluessel-lib.sh`):

- Repo ohne Zeile: Exit 1.
- Genau eine Zeile ohne Wert: deren Ziel, egal welcher Wert kommt.
- Sonst: die eine Zeile, deren Wert gleich dem übergebenen Wert ist.
- Kein Wert, kein Treffer oder zwei Treffer: Exit 1.

Ablauf:

1. Der Hook schreibt `inputs.ziel` (falls gesetzt) nach `anfrage/ziel`, danach das Repo nach `anfrage/repo`.
2. Der Loop liest `anfrage/ziel` mit `wert_lesen`: reguläre Datei, kein Symlink, höchstens 200 Byte, eine Zeile, `^[a-z0-9-]{1,40}$`. Fehlt die Datei, ist der Wert leer.
3. Ein ungültiger Wert gibt nichts frei, auch bei einem Repo mit nur einem Ziel. Der Hook weist den Lauf dann ab.

## Verträglichkeit

- Neuer Loop, alte conf: mcp-servers hat eine Zeile ohne Wert und bekommt immer `lightsail-box`.
- Alter Loop, neue conf: `zeile_suchen` nimmt die erste Zeile, also `lightsail-box`.
- Fehlt `klarplan-mcp-box` in `ziele.conf`, gibt der Loop für Klarplan nichts frei. Standout-Läufe laufen weiter.

## Tests

`lib/runner-deploy-schluessel.test.mjs` (repo_ziel, wert_gueltig, wert_lesen, schluessel_freigeben, anfrage_warten mit zwei Zielen) und `lib/runner-deploy-hook.test.mjs` (Hook schreibt `anfrage/ziel`).
