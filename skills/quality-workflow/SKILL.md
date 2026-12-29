---
name: quality-workflow
description: Use when implementing, changing or fixing code in a project that has a quality.yml — establishes the order of work (impact before change, tests before implementation, checks before completion) and the rules that must not be worked around.
---

# Arbeitsablauf in Projekten mit Quality-Gate

Dieses Projekt hat eine `quality.yml`. Damit gelten die folgenden Abläufe und
Regeln. Sie sind nicht als Empfehlung gemeint: die meisten davon werden
technisch geprüft, und der Prüfer läuft in CI, wo du ihn nicht abschalten kannst.

## Reihenfolge

**1. Vor der Änderung: Blast-Radius klären.**
Bevor du etwas änderst, beantworte für die betroffenen Symbole:

- Wer benutzt das? (`grep`, LSP-Referenzen — nicht raten)
- Sind Routen oder öffentliche API-Signaturen betroffen?
- Ändert sich das Datenbankschema? Braucht es eine Migration?
- Hängen Jobs, Queues, Events oder Commands daran?
- Ändert sich Konfiguration oder ENV?

Das Ergebnis gehört in den Plan. Es kostet zwei Minuten und erspart die
Klasse von Fehlern, die Tests nicht finden, weil niemand sie geschrieben hat.

**2. Tests zuerst oder parallel.** Nicht danach. Ein Test, der nach der
Implementierung entsteht, prüft, was der Code tut — nicht, was er soll.

**3. Implementieren.** Nach jedem Edit laufen Formatierung und Linter
automatisch. Fehler kommen als Meldung zurück; behebe sie, bevor du
weitermachst.

**4. Vor dem Task-Abschluss: `quality fast`.** Das läuft ohnehin automatisch
und blockiert den Abschluss, solange etwas rot ist. Läuft es dreimal
erfolglos, wird es durchgelassen — dann berichte dem Menschen, was rot bleibt,
statt es zu verschweigen.

**5. Wenn die Arbeit fertig ist: einmal `quality task --base main` und `/code-review` auf den Diff.**
`quality task` enthält die Testsuite jeder Komponente. Fahr sie darum nicht
zusätzlich, auch nicht mit dem Testbefehl des Projekts. Tests, die der Lauf
überspringt oder nicht kennt (zum Beispiel Tests von Deploy-Skripten), startest du
einmal separat.

Beim Implementieren und nach Fixes am fertigen Stand genügen die betroffenen Tests,
wenn das Gate vor `main` wieder alle fährt. In einem Projekt von agent-desk mit
`gate_nach_merge` genügt auch das volle Gate gleich nach dem Merge. Fährt das Gate
des Projekts nicht die ganze Suite oder hat das Projekt keines, läuft nach dem
letzten Fix nochmals ein ganzer Testlauf. Nach jedem Fix läuft auch der statische
Teil neu, bis er grün ist: `quality task --only fmt,lint,types,tamper --base main`.
`quality fast` sieht einen committeten Fix nicht.

In einer Session von agent-desk gilt zuerst die Regel «Ganzer Testlauf» in der
`WORKER.md`: Dort steht, wie der Lauf startet und was direkt vor der Anmeldung läuft.

Das Review läuft in einem eigenen Kontext, weil du auf deine eigene Arbeit
systematisch blind bist.

`--base main` nennt den Stand, von dem dein Zweig abzweigt. Der fmt-Schritt
blockiert dann nur für deinen eigenen Diff. Eine Formatierung, die auf `main`
längst behoben ist und die dein Zweig nur noch in der alten Fassung trägt,
erscheint als Hinweis statt als Fehler. Fasse sie nicht an: beim Merge
verschwindet sie von selbst, und eine Änderung daran erzeugt einen Konflikt.
Ohne `--base` prüft `task` die ganze Fläche hart — das ist der Normalfall
ausserhalb eines Worktrees.

## Was du nicht tust

Diese Liste ist kurz, weil jede Zeile darauf zählt. Alles hier wird vom
Tamper-Check im Diff erkannt und macht den CI-Lauf rot — im Pull Request wie
beim Push auf `main`.

- **Keine Suppressions einfügen.** Kein `@ts-ignore`, `@ts-expect-error`,
  `@phpstan-ignore`, `eslint-disable`, `oxlint-disable`. Wenn ein Prüfer
  meckert, ist der Code gemeint, nicht der Prüfer.
- **Keine Tests stilllegen, löschen oder abschwächen.** Kein `.skip`,
  `markTestSkipped`, `.only`, keine auskommentierten Testfälle, keine
  entfernten Assertions. Ein Test, der stört, hat meistens recht.
- **Keine Baseline erweitern.** `phpstan-baseline.neon` und
  `eslint-suppressions.json` frieren die Vergangenheit ein. Neue Fehler dort
  einzutragen heisst, das Problem in die Zukunft zu verschieben.
  Eine Baseline SCHRUMPFEN darfst du dagegen — und sollst du auch, siehe unten.
- **Keine Quality-Konfiguration anfassen.** `quality.yml`, `phpstan.neon`,
  Linter- und Formatter-Konfiguration, CI-Workflows und Hook-Einstellungen
  ändert der Mensch, nicht du. `quality.yml` SCHÄRFEN darfst du dagegen,
  siehe unten.
- **Den Ausnahme-Trailer setzt du nie von dir aus.** `Quality-Exception(<regel>):`
  braucht das OK des Menschen. Der Trailer existiert, damit eine bewusste
  Ausnahme sichtbar wird — ohne Freigabe ist er wertlos.
  In Projekten mit einem Manager von agent-desk darf der Manager zwei Regeln
  freigeben: `test.deleted` und `test.assertions-removed`. Dafür gelten zwei
  Bedingungen: Der vom Menschen freigegebene Plan entfernt die Funktion, und der
  Manager hat die Liste der entfernten Tests selbst gegen den Plan geprüft.
  Nenne ihm jeden Test und die Stelle im Plan. Jede andere Regel braucht das OK
  des Menschen.
- **Keine Abhängigkeit ohne Auftrag.** Neue Pakete brauchen eine Begründung
  und die Zustimmung des Menschen. Prüfe zuerst, ob das Projekt das Problem
  schon löst.

## Die Baseline schrumpfen: `quality prune`

Das ist die erste Ausnahme in der Liste oben, und sie ist ausdrücklich gewollt.

Verbesserst du Code, werden Baseline-Einträge wertlos. PHPStan meldet sie dann
als `ignore.unmatched`, und der Lauf wird rot, obwohl kein echter Fehler offen
ist. Das behebst du selbst:

```bash
quality prune --dry-run   # zeigt, welche Einträge wegfallen
quality prune             # entfernt sie
```

Drei Dinge dazu:

- **Editiere die Datei nie von Hand.** Der Hook lehnt das ab, und das ist
  richtig: das Kommando fragt den Analysator, WELCHE Einträge tot sind. Du
  kannst das nicht raten.
- **Der Lauf über die Shell ist kein Umweg um den Hook**, sondern der
  vorgesehene Weg. Das Kommando kann konstruktionsbedingt nur schrumpfen.
- **Du brauchst dafür keine Ausnahme.** Der Tamper-Check bewertet eine
  Baseline-Änderung nach ihrer Richtung: entfernt sie nur, ist sie kein Fund.
  `Quality-Exception(<regel>):` setzt du trotzdem nie von dir aus — du brauchst es
  hier einfach nicht mehr.

Meldet das Kommando eine unerfüllte Ausnahme AUSSERHALB der Baseline, steht sie
in der `phpstan.neon`. Die fasst du nicht an; sag es dem Menschen.

## quality.yml schärfen

Die zweite Ausnahme. Schärfen heisst: `required` ergänzen, `phpstan_level`
erhöhen, `level` auf `strict`, `baseline` auf `false`, `tamper.ignore` kürzen,
einen Eintrag aus `exclude:` entfernen, eine Komponente hinzufügen.

Einen Ordner in `exclude:` eintragen ist dagegen eine Lockerung. Schlägt
`quality audit` einen Ordner vor, der nicht ins Gate soll, entscheidet der
Mensch. Er trägt Pfad und Grund ein und setzt den Trailer.

- **Editiere die Datei direkt.** Der Hook rechnet den Inhalt nach deinem Edit
  aus und lässt ihn durch, wenn er nur schärft.
- **Du brauchst dafür keine Ausnahme.** Der Tamper-Check bewertet die Änderung
  nach derselben Regel. Setze keinen Trailer.
- **Mach eine Schärfung, die der Mensch will.** Ein neuer Pflichtschritt kann
  das Gate rot machen. Kläre das vorher.
- **Lockern bleibt beim Menschen.** Lehnt der Hook ab, nennt er jede Lockerung.
  Beschreibe sie dem Menschen. Umgehe den Hook nicht über die Shell.

## Wenn du an eine dieser Grenzen stösst

Nicht umgehen, sondern sagen. Formuliere konkret:

> Der Prüfer meldet X in Datei Y. Ich sehe zwei Wege: A behebt die Ursache und
> braucht Änderungen an Z, B wäre eine Ausnahme. Ich empfehle A. Wie möchtest
> du vorgehen?

Das ist immer besser als ein stiller Workaround — der kostet später ein
Vielfaches, weil niemand mehr weiss, dass er da ist.

## Ausgabe umleiten in ddev-Projekten

Leitest du die Ausgabe in eine Datei oder Pipe um, rufe `ddev exec composer …`
auf, nicht `ddev composer …`.

`ddev composer` puffert ohne Terminal die Ausgabe von Composer. Scheitert der
Lauf, verwirft ddev diese Ausgabe und meldet einen eigenen Exit-Code. Im Log
steht dann nur eine Zeile wie
`Composer [test] failed, composer command failed: exit status 2`. Die
fehlgeschlagenen Tests fehlen, und du musst die Suite ein zweites Mal laufen
lassen. `ddev exec composer test > log 2>&1` gibt die volle Ausgabe und den
echten Exit-Code weiter. Gemessen mit ddev v1.25.3.

## Befehle

| Befehl                     | Wann                                                                    |
| -------------------------- | ----------------------------------------------------------------------- |
| `quality fix`              | läuft automatisch nach jedem Edit                                       |
| `quality fast`             | vor Task-Abschluss (läuft automatisch)                                  |
| `quality task --base main` | einmal am fertigen Stand, mit ganzer Suite; `--base` im Worktree        |
| `quality tamper`           | zeigt, was am aktuellen Stand ein Gate umgehen würde                    |
| `quality prune`            | entfernt tote Einträge aus der PHPStan-Baseline (`--dry-run` zeigt nur) |
