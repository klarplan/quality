# CLAUDE.md

quality ist das gemeinsame Quality-Gate der Standout-Projekte. Ein Repo erfüllt fünf Aufgaben: Composer-Paket, npm-Paket, Claude-Code-Plugin, Deploy-Bibliothek und Skripte für die Runner-VMs.
Der Code ist reines ESM für Node ab 24, dazu Bash in `deploy/` und `runner/`. Das Repo ist öffentlich.

Lies die Regeln, bevor du etwas vorschlägst oder änderst. Eine Änderung wirkt in jedem Repo, das quality einbindet. Betrifft ein Vorschlag eine gemeinsame Vorlage, nenn sie im Vorschlag.

@docs/regeln.md

## Befehle

```bash
npm ci                                        # einmal je Worktree, sonst fehlen prettier, oxlint und tsc
npm test                                      # alle Tests
node --test lib/gate.test.mjs                 # eine Testdatei
node bin/quality fix                          # Format und Linter der geänderten Dateien
node bin/quality task --base origin/main      # einmal am fertigen Stand, mit allen Tests
node bin/quality gate --build --secrets       # Gate wie im Board
node scripts/release.mjs <x.y.z>              # Versions-Commit, nur auf grünem main
```

## Wo steht was

| Thema                                                    | Ort                                                  |
| -------------------------------------------------------- | ---------------------------------------------------- |
| Einbinden, Stufen, Tamper-Check, Board-Gate, Release     | `README.md`                                          |
| CLI und Stufen                                           | `bin/quality.mjs`, `lib/`                            |
| Stack-Adapter                                            | `stacks/`                                            |
| Tamper-Check und Liste der geschützten Pfade             | `guards/`                                            |
| Hooks und Skills des Plugins                             | `hooks/`, `skills/`, `.claude-plugin/`               |
| Basiskonfiguration für PHPStan, prettier, tsconfig, ruff | `configs/`                                           |
| CI-Vorlagen zum Kopieren                                 | `examples/`                                          |
| Deploy, Profil «Verzeichnis» und Profil «Image»          | `deploy/README.md`, `deploy/image/README.md`         |
| Runner-VMs für CI und Deploy                             | `runner/`, `runner/deploy/`                          |
| Sandbox für den Skill `security-audit`                   | `security-audit/README.md`                           |
| Entwürfe und Pläne mit Renés Entscheiden                 | `docs/superpowers/specs/`, `docs/superpowers/plans/` |
| Ort und Rotation der Logs                                | `standard.toml`                                      |

## Verwandte Repos

Die Pfade gelten am Board-Rechner.

| Repo                                                                    | Beziehung                                                                                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `~/projects/agent-desk`                                                 | Ruft das Gate vor dem Push auf. Enthält Repo-Standard, Deploy-Standard, Runner-Doku und die Ziele des Deploy-Runners (`doc/`). |
| `~/projects/adboard`, `calcup`, `resplan`, `mcp-servers`, `connector/*` | Nutzen Gate und Deploy-Bibliothek.                                                                                             |
| `~/projects/rankscan/*`, `agent-desk-app`                               | Nutzen nur das Gate.                                                                                                           |

Weitere Repos nutzen das Paket. `quality.yml` zuoberst im Repo zeigt es an.
