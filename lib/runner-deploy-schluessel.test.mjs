// Prüft die Schlüssel-Freigabe des Deploy-Runners:
// runner/deploy/schluessel-lib.sh (gemeinsame Funktionen) und die
// Freigabe-Funktionen in runner/deploy/runner-loop.sh.
// Ein Job bekommt nur den Schlüssel des Ziels, das zu seinem Repo gehört.
// Die echten Ziele und Repos stehen nicht hier, sondern in agent-desk.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'

const LIB = fileURLToPath(new URL('../runner/deploy/schluessel-lib.sh', import.meta.url))

/** @type {string[]} */
const tempDirs = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'runner-deploy-schluessel-'))
  tempDirs.push(dir)
  return dir
}

/**
 * Lädt schluessel-lib.sh und führt `snippet` aus.
 * @param {string} snippet
 */
function lib(snippet) {
  return spawnSync('bash', ['-euo', 'pipefail', '-c', `source '${LIB}'\n${snippet}`], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    encoding: 'utf8',
  })
}

/** Erfundene Zuordnung Repo → Ziel. @param {string} dir */
function repoZiele(dir) {
  const f = join(dir, 'repo-ziele.conf')
  writeFileSync(f, '# repo|ziel\n\nweb-app|web-a\n# alt|web-b\nbox-app|box\n')
  return f
}

/** Erfundene ziele.conf. @param {string} dir */
function zieleConf(dir) {
  const f = join(dir, 'ziele.conf')
  writeFileSync(
    f,
    '# name|login|key|fp\n\nweb-a|alice@a.example.test|KEYA|FPA\nbox|ubuntu@box.example.test|KEYB|FPB\n',
  )
  return f
}

for (const repo of ['standout-ch/web-app', 'standout-ch/mautic.example.test', 'standout-ch/a_b-1']) {
  test(`repo_gueltig lässt zu: ${repo}`, () => {
    assert.equal(lib(`repo_gueltig '${repo}'`).status, 0)
  })
}

for (const repo of [
  'andere/web-app',
  'standout-ch/../web-app',
  'standout-ch/..',
  'standout-ch/a b',
  'standout-ch/',
  'standout-ch/a/b',
  'standout-ch/web-app\nstandout-ch/box-app',
  `standout-ch/${'x'.repeat(101)}`,
]) {
  test(`repo_gueltig weist ab: ${JSON.stringify(repo)}`, () => {
    const r = spawnSync('bash', ['-c', `source '${LIB}'\nrepo_gueltig "$R"`], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', R: repo },
      encoding: 'utf8',
    })
    assert.equal(r.status, 1)
  })
}

test('repo_ziel findet das Ziel des Repos', () => {
  const f = repoZiele(temp())
  const r = lib(`repo_ziel '${f}' standout-ch/web-app`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'web-a\n')
})

test('repo_ziel ignoriert auskommentierte Zeilen', () => {
  const f = repoZiele(temp())
  assert.equal(lib(`repo_ziel '${f}' standout-ch/alt`).status, 1)
})

test('repo_ziel endet mit 1 für ein Repo ohne Eintrag', () => {
  const f = repoZiele(temp())
  const r = lib(`repo_ziel '${f}' standout-ch/fremd`)
  assert.equal(r.status, 1)
  assert.equal(r.stdout, '')
})

test('repo_ziel endet mit 1 für ein ungültiges Repo', () => {
  const f = repoZiele(temp())
  assert.equal(lib(`repo_ziel '${f}' andere/web-app`).status, 1)
})

test('ziel_zeile gibt die Zeile des Ziels aus', () => {
  const f = zieleConf(temp())
  const r = lib(`ziel_zeile '${f}' box`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'box|ubuntu@box.example.test|KEYB|FPB\n')
})

test('ziel_zeile endet mit 1 für ein unbekanntes Ziel', () => {
  const f = zieleConf(temp())
  assert.equal(lib(`ziel_zeile '${f}' web-b`).status, 1)
})

test('host_block schreibt genau einen Host mit den übergebenen Pfaden', () => {
  const r = lib(`host_block web-a alice@a.example.test /k/ziel-web-a /k/known_hosts`)
  assert.equal(r.status, 0, r.stderr)
  const zeilen = r.stdout.split('\n').map((l) => l.trim())
  assert.deepEqual(
    zeilen.filter((l) => l.startsWith('Host ')),
    ['Host web-a'],
  )
  for (const z of [
    'HostName a.example.test',
    'User alice',
    'IdentityFile /k/ziel-web-a',
    'IdentitiesOnly yes',
    'IdentityAgent none',
    'StrictHostKeyChecking yes',
    'UserKnownHostsFile /k/known_hosts',
  ]) {
    assert.ok(zeilen.includes(z), `fehlt: ${z}`)
  }
})

test('schluessel-lib.sh führt mit source geladen nichts aus', () => {
  const r = lib('true')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, '')
})
