/**
 * Prüft die Workflows eines Projekts auf die Rechte des Tamper-Checks.
 *
 * Seit v0.2.48 fragt `quality tamper` im Push-Lauf die GitHub-API nach dem
 * letzten grünen Lauf (`lastGreenBase` in guards/tamper-git.mjs). Dafür
 * braucht der Job `permissions: actions: read` und der Schritt `GITHUB_TOKEN`.
 * Ein Update von quality ändert beim Konsumenten nur das Lockfile. Fehlt das
 * Recht, wird erst der Push-Lauf auf main rot (acht Connector-Repos am
 * 01.12.2026). Diese Prüfung meldet die Lücke vorher, im lokalen Gate.
 *
 * Sie liest nur die Einrückung und braucht darum keine YAML-Bibliothek.
 * lib/yaml.mjs lehnt mehrzeilige Blöcke wie `run: |` ab.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** @typedef {{ datei: string, job: string, text: string }} Hinweis */

const TAMPER = /\bquality(\.mjs)?["']?\s+tamper\b/
const RECHT = /\bactions:\s*(read|write)\b/
const ALLE = /^(read-all|write-all)\b/
const TOKEN = /^\s*GITHUB_TOKEN:/

/** @param {string} zeile */
const einzug = (zeile) => zeile.length - zeile.trimStart().length

/** @param {string} zeile */
const leer = (zeile) => /^\s*(#.*)?$/.test(zeile)

/**
 * Liefert je Job unter `jobs:` den Namen und seinen Textblock.
 * @param {string} yml
 */
export function jobs(yml) {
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

/**
 * Sucht einen Schlüssel auf einer Einrückung.
 * Liefert den Wert hinter dem Doppelpunkt und die Zeilen darunter.
 * @param {string[]} zeilen
 * @param {number} tiefe Einrückung des Schlüssels
 * @param {string} schluessel
 * @returns {{ wert: string, kinder: string[] } | null}
 */
function abschnitt(zeilen, tiefe, schluessel) {
  const kopf = new RegExp(`^ {${tiefe}}${schluessel}:\\s*(.*)$`)
  const i = zeilen.findIndex((z) => kopf.test(z))
  if (i < 0) return null
  const wert = (kopf.exec(zeilen[i] ?? '')?.[1] ?? '').replace(/\s+#.*$/, '')
  const kinder = []
  for (const zeile of zeilen.slice(i + 1)) {
    if (leer(zeile)) continue
    if (einzug(zeile) <= tiefe) break
    kinder.push(zeile)
  }
  return { wert, kinder }
}

/**
 * Löst ein Push auf den Workflow aus?
 * @param {string[]} zeilen
 */
function hatPush(zeilen) {
  const on = abschnitt(zeilen, 0, '"?on"?')
  if (!on) return false
  if (on.wert) return /\bpush\b/.test(on.wert)
  return on.kinder.some((z) => /^\s*(-\s*)?push\b/.test(z) && !z.trimStart().startsWith('#'))
}

/**
 * Bewertet einen permissions-Abschnitt.
 * @param {{ wert: string, kinder: string[] }} rechte
 */
function gibtActions(rechte) {
  if (ALLE.test(rechte.wert) || RECHT.test(rechte.wert)) return true
  return rechte.kinder.some((z) => !z.trimStart().startsWith('#') && RECHT.test(z))
}

/**
 * Hat ein env-Abschnitt GITHUB_TOKEN?
 * @param {{ wert: string, kinder: string[] } | null} env
 */
function hatToken(env) {
  if (!env) return false
  return /\bGITHUB_TOKEN:/.test(env.wert) || env.kinder.some((z) => TOKEN.test(z))
}

/**
 * Die Zeilen des Schritts, in dem Zeile `i` steht.
 * @param {string[]} block
 * @param {number} i
 */
function schritt(block, i) {
  let start = i
  while (start > 0 && !/^\s*- /.test(block[start] ?? '')) start--
  const tiefe = einzug(block[start] ?? '')
  const ende = block.findIndex((z, j) => j > start && !leer(z) && einzug(z) <= tiefe)
  return block.slice(start, ende < 0 ? undefined : ende)
}

/**
 * Prüft die Workflows unter `root/dir`.
 * Fehlt das Verzeichnis oder eine Datei ist nicht lesbar, gibt es keinen Hinweis.
 * @param {string} root
 * @param {string} [dir]
 * @returns {Hinweis[]}
 */
export function pruefeWorkflowRechte(root, dir = '.github/workflows') {
  const ort = join(root, dir)
  if (!existsSync(ort)) return []
  /** @type {Hinweis[]} */
  const hinweise = []
  for (const name of readdirSync(ort)
    .filter((d) => /\.ya?ml$/.test(d))
    .sort()) {
    let yml
    try {
      yml = readFileSync(join(ort, name), 'utf8')
    } catch {
      continue
    }
    const zeilen = yml.split('\n')
    if (!hatPush(zeilen)) continue
    const datei = `${dir}/${name}`
    const oben = abschnitt(zeilen, 0, 'permissions')
    const obenToken = hatToken(abschnitt(zeilen, 0, 'env'))
    for (const job of jobs(yml)) {
      const i = job.block.findIndex((z) => !z.trimStart().startsWith('#') && TAMPER.test(z))
      if (i < 0) continue
      const rechte = abschnitt(job.block, 4, 'permissions') ?? oben
      if (!rechte) {
        hinweise.push({
          datei,
          job: job.name,
          text:
            'Tamper-Check ohne "permissions: actions: read". Ohne permissions-Block ' +
            'hängt das Recht von der Repo-Einstellung für GITHUB_TOKEN ab.',
        })
      } else if (!gibtActions(rechte)) {
        hinweise.push({
          datei,
          job: job.name,
          text: 'Tamper-Check ohne "permissions: actions: read". Ergänze das Recht am Job.',
        })
      }
      const token =
        obenToken ||
        hatToken(abschnitt(job.block, 4, 'env')) ||
        schritt(job.block, i).some((z) => TOKEN.test(z))
      if (!token) {
        hinweise.push({
          datei,
          job: job.name,
          text: 'Tamper-Schritt ohne GITHUB_TOKEN. Ergänze am Schritt "GITHUB_TOKEN: ${{ github.token }}".',
        })
      }
    }
  }
  return hinweise
}
