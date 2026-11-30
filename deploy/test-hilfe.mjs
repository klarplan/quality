// Fixture für die Tests der Deploy-Bibliothek. Alles läuft lokal:
// ein Wegwerf-Repo mit einem Bare-Repo als origin, ein Zielverzeichnis
// statt eines Servers (ZIEL=lokal) und ein kleiner HTTP-Server für den
// Smoke-Test. Kein SSH, keine echten Hosts.
import { execFile, execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEPLOY_SH = fileURLToPath(new URL('./verzeichnis/deploy.sh', import.meta.url))

/**
 * @typedef {object} Lauf
 * @property {number} code
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @typedef {object} FixtureOptionen
 * @property {'mv' | 'symlink'} [umschalten]
 * @property {Record<string, string>} [conf] zusätzliche oder geänderte Schlüssel
 */

/**
 * @param {FixtureOptionen} [opt]
 */
export async function fixture(opt = {}) {
  const umschalten = opt.umschalten ?? 'symlink'
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-verzeichnis-')))
  const home = join(tmp, 'home')
  const origin = join(tmp, 'origin.git')
  const repo = join(tmp, 'repo')
  const basis = join(tmp, 'ziel')
  const live = umschalten === 'mv' ? join(basis, 'live') : join(basis, 'current')
  const gateRot = join(tmp, 'gate-rot')
  const quality = join(tmp, 'quality-fake')
  mkdirSync(home)
  mkdirSync(basis)

  /** @type {Record<string, string>} */
  const gitEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  }
  /** @param {string[]} args @param {string} [cwd] */
  const git = (args, cwd = repo) =>
    execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()

  // Fake für `quality deploy-check`: rot, solange die Datei gate-rot liegt.
  writeFileSync(
    quality,
    [
      '#!/usr/bin/env bash',
      `if [ -e '${gateRot}' ]; then echo "deploy-check: blockiert $2 — rot"; exit 1; fi`,
      'echo "deploy-check: grün $(git rev-parse HEAD)"',
      '',
    ].join('\n'),
  )
  chmodSync(quality, 0o755)

  // Der Server antwortet mit dem Code aus der Datei `status` der laufenden Instanz.
  const server = createServer((_req, res) => {
    const datei = join(live, 'status')
    const code = existsSync(datei) ? Number(readFileSync(datei, 'utf8').trim()) || 500 : 404
    res.writeHead(code).end()
  })
  await new Promise((resolve) => server.listen(0, 'localhost', () => resolve(undefined)))
  const adresse = server.address()
  const port = typeof adresse === 'object' && adresse ? adresse.port : 0
  const url = `http://localhost:${port}`

  /** @type {Record<string, string>} */
  const conf = {
    PROJEKT: 'testprojekt',
    UMSCHALTEN: umschalten,
    STAGING_ZIEL: 'lokal',
    STAGING_BASIS: basis,
    STAGING_URL: url,
    PRODUCTION_ZIEL: 'lokal',
    PRODUCTION_BASIS: basis,
    PRODUCTION_URL: url,
    KEEP_RELEASES: '5',
    SMOKE_CHECKS: 'GET / 200',
    ...(umschalten === 'mv' ? { STAGING_LIVE: live, PRODUCTION_LIVE: live } : {}),
    ...opt.conf,
  }
  const confText = Object.entries(conf)
    .map(([k, v]) => `${k}='${v.replaceAll("'", "'\\''")}'`)
    .join('\n')

  git(['init', '-q', '--bare', '-b', 'main', origin], tmp)
  git(['init', '-q', '-b', 'main', repo], tmp)
  git(['remote', 'add', 'origin', origin])
  writeFileSync(join(repo, 'deploy.conf'), `${confText}\n`)
  writeFileSync(join(repo, 'status'), '200\n')
  writeFileSync(join(repo, 'index.html'), 'v1\n')
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'v1'])
  git(['push', '-q', 'origin', 'main'])

  /**
   * Committet Dateien auf main und pusht.
   * @param {Record<string, string>} files
   * @param {{ push?: boolean }} [o]
   */
  const commit = (files, o = {}) => {
    for (const [name, inhalt] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true })
      writeFileSync(join(repo, name), inhalt)
    }
    git(['add', '-A'])
    git(['commit', '-q', '-m', Object.keys(files).join(' ')])
    if (o.push !== false) git(['push', '-q', 'origin', 'main'])
    return git(['rev-parse', 'HEAD'])
  }

  /**
   * @param {string[]} args
   * @param {Record<string, string | undefined>} [env]
   * @returns {Promise<Lauf>}
   */
  const run = (args, env = {}) =>
    new Promise((resolve) => {
      /** @type {Record<string, string>} */
      const merged = { ...gitEnv, DEPLOY_REPO: repo, QUALITY: quality, GITHUB_ACTIONS: 'true' }
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete merged[k]
        else merged[k] = v
      }
      execFile('bash', [DEPLOY_SH, ...args], { cwd: repo, env: merged }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
        resolve({ code, stdout, stderr })
      })
    })

  const close = () => {
    server.close()
    rmSync(tmp, { recursive: true, force: true })
  }

  return { tmp, repo, origin, basis, live, gateRot, url, git, commit, run, close }
}
