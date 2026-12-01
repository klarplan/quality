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

// Jeder Job braucht timeout-minutes. Ohne Frist läuft ein Hänger bis zur
// GitHub-Grenze von 6 h. So hing die CI von quality ab 4f0fee7 (01.12.2026).
// Die Regel gilt auch für die Vorlagen unter examples/ und deploy/vorlagen/.
// Projekte kopieren sie, eine Lücke dort landet in jedem Projekt.
const ORTE = [
  WORKFLOWS,
  fileURLToPath(new URL('../examples/', import.meta.url)),
  fileURLToPath(new URL('../deploy/vorlagen/', import.meta.url)),
]

/**
 * Liefert je Job unter `jobs:` den Namen und seinen Textblock.
 * Liest nur die Einrückung, braucht darum keine YAML-Bibliothek.
 * @param {string} yml
 */
function jobs(yml) {
  const zeilen = yml.split('\n')
  const start = zeilen.findIndex((z) => /^jobs:\s*$/.test(z))
  if (start < 0) return []
  /** @type {{name: string, block: string[]}[]} */
  const liste = []
  for (const zeile of zeilen.slice(start + 1)) {
    if (/^\S/.test(zeile)) break
    const kopf = /^ {2}([\w-]+):\s*$/.exec(zeile)
    if (kopf) liste.push({ name: kopf[1] ?? '', block: [] })
    else liste.at(-1)?.block.push(zeile)
  }
  return liste
}

test('jobs erkennt Jobs und ihre Zeilen', () => {
  const yml =
    'on: push\njobs:\n  a:\n    runs-on: x\n  # Kommentar\n  b:\n    timeout-minutes: 5\nenv:\n  c: 1\n'
  const liste = jobs(yml)
  assert.deepEqual(
    liste.map((j) => j.name),
    ['a', 'b'],
  )
  assert.ok(liste[1]?.block.includes('    timeout-minutes: 5'))
})

for (const ort of ORTE) {
  for (const datei of readdirSync(ort).filter((d) => /\.ya?ml$/.test(d))) {
    const yml = readFileSync(join(ort, datei), 'utf8')
    for (const job of jobs(yml)) {
      // Ein Aufruf eines wiederverwendbaren Workflows (uses: auf Job-Ebene)
      // kennt timeout-minutes nicht. Die Frist steht dann im Ziel-Workflow.
      if (job.block.some((z) => /^ {4}uses:/.test(z))) continue
      test(`${join(ort, datei).replace(/.*\/quality[^/]*\//, '')}: Job ${job.name} hat timeout-minutes`, () => {
        assert.ok(
          job.block.some((z) => /^ {4}timeout-minutes: \d+/.test(z)),
          `Job ${job.name} ohne timeout-minutes`,
        )
      })
    }
  }
}
