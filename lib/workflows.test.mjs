// Prüft die eigenen CI-Workflows von quality unter .github/workflows/.
// Jede fremde Action steht auf einem Commit-SHA, nicht auf einem Tag.
// Ein Tag kann der Herausgeber verschieben. Ein SHA bleibt fest.
// Gleiche Regel wie für die Vorlagen in lib/deploy-vorlagen.test.mjs
// (Security-Audit N4 in adboard, 30.11.2026).
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const WORKFLOWS = fileURLToPath(new URL('../.github/workflows/', import.meta.url))
const DATEIEN = readdirSync(WORKFLOWS).filter((d) => /\.ya?ml$/.test(d))

test('.github/workflows/ enthält Workflows', () => {
  assert.ok(DATEIEN.length > 0, 'keine Workflow-Datei gefunden')
})

for (const datei of DATEIEN) {
  test(`${datei}: jede Action per Commit-SHA`, () => {
    const yml = readFileSync(join(WORKFLOWS, datei), 'utf8')
    const uses = [...yml.matchAll(/^\s*-?\s*uses: (\S+)/gm)].map((m) => m[1] ?? '')
    // Eine lokale Action (./…) liegt im Repo selbst und braucht keinen SHA.
    const fremd = uses.filter((u) => !u.startsWith('./'))
    for (const u of fremd) assert.match(u, /@[0-9a-f]{40}$/, u)
  })
}
