// Fixture für die Tests der Deploy-Bibliothek. Alles läuft lokal:
// ein Wegwerf-Repo mit einem Bare-Repo als origin, ein Zielverzeichnis
// statt eines Servers (ZIEL=lokal) und ein kleiner HTTP-Server für den
// Smoke-Test. Kein SSH, keine echten Hosts.
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

// Aufbau und commit rufen git asynchron auf. execFileSync hielte alle Tests an,
// die gleichzeitig im selben Prozess laufen (lib/test-parallel.mjs).
const execFileAsync = promisify(execFile)

export const DEPLOY_SH = fileURLToPath(new URL('../deploy/verzeichnis/deploy.sh', import.meta.url))

/**
 * @typedef {object} Lauf
 * @property {number} code
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @typedef {object} LaufOptionen
 * @property {string} [umask] umask nur für diesen Lauf, zum Beispiel '0002'
 */

/**
 * Argumente für bash. Die umask setzt eine Shell davor. process.umask() gälte
 * auch für die Tests, die gleichzeitig im selben Prozess laufen.
 * @param {string} skript
 * @param {string[]} args
 * @param {LaufOptionen} o
 */
const bashArgs = (skript, args, { umask }) =>
  umask
    ? ['-c', 'umask "$1" && shift && exec bash "$@"', '_', umask, skript, ...args]
    : [skript, ...args]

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
  /** @param {string[]} args @param {string} [cwd] */
  const gitAsync = (args, cwd = repo) => execFileAsync('git', args, { cwd, env: gitEnv })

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

  await gitAsync(['init', '-q', '--bare', '-b', 'main', origin], tmp)
  await gitAsync(['init', '-q', '-b', 'main', repo], tmp)
  await gitAsync(['remote', 'add', 'origin', origin])
  writeFileSync(join(repo, 'deploy.conf'), `${confText}\n`)
  writeFileSync(join(repo, 'status'), '200\n')
  writeFileSync(join(repo, 'index.html'), 'v1\n')
  await gitAsync(['add', '-A'])
  await gitAsync(['commit', '-q', '-m', 'v1'])
  await gitAsync(['push', '-q', 'origin', 'main'])

  /**
   * Committet Dateien auf main und pusht.
   * @param {Record<string, string>} files
   * @param {{ push?: boolean }} [o]
   */
  const commit = async (files, o = {}) => {
    for (const [name, inhalt] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true })
      writeFileSync(join(repo, name), inhalt)
    }
    await gitAsync(['add', '-A'])
    await gitAsync(['commit', '-q', '-m', Object.keys(files).join(' ')])
    if (o.push !== false) await gitAsync(['push', '-q', 'origin', 'main'])
    return git(['rev-parse', 'HEAD'])
  }

  /**
   * @param {string[]} args
   * @param {Record<string, string | undefined>} [env]
   * @param {LaufOptionen} [o]
   * @returns {Promise<Lauf>}
   */
  const run = (args, env = {}, o = {}) =>
    new Promise((resolve) => {
      /** @type {Record<string, string>} */
      const merged = { ...gitEnv, DEPLOY_REPO: repo, QUALITY: quality, GITHUB_ACTIONS: 'true' }
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete merged[k]
        else merged[k] = v
      }
      execFile(
        'bash',
        bashArgs(DEPLOY_SH, args, o),
        { cwd: repo, env: merged },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
          resolve({ code, stdout, stderr })
        },
      )
    })

  const close = () => {
    server.close()
    rmSync(tmp, { recursive: true, force: true })
  }

  return { tmp, repo, origin, basis, live, gateRot, url, git, commit, run, close }
}

// ---------- gzip, der nicht entpacken darf ----------

/**
 * Legt in <dir>/gzip-wache/ ein gzip an, das jedes Entpacken meldet und mit 9 endet.
 * Packen reicht es an das echte gzip weiter. Gibt den Ordner für den PATH zurück.
 * @param {string} dir
 */
export function gzipWache(dir) {
  const bin = join(dir, 'gzip-wache')
  mkdirSync(bin, { recursive: true })
  const echt = execFileSync('sh', ['-c', 'command -v gzip'], { encoding: 'utf8' }).trim()
  writeFileSync(
    join(bin, 'gzip'),
    [
      '#!/bin/sh',
      'for a in "$@"; do',
      '  case "$a" in',
      '    --decompress | --uncompress) echo ENTPACKT >&2; exit 9 ;;',
      '    --*) ;;',
      '    -*d*) echo ENTPACKT >&2; exit 9 ;;',
      '  esac',
      'done',
      `exec ${echt} "$@"`,
      '',
    ].join('\n'),
  )
  chmodSync(join(bin, 'gzip'), 0o755)
  return bin
}

/**
 * Legt in <dir>/tail-wache/ ein tail an, das mit 9 endet, wenn stdin eine Named Pipe
 * unter <dir> ist. tail aus uutils (Ubuntu 26.04) öffnet eine Named Pipe auf stdin ein
 * zweites Mal über ihren Pfad. Hat der Schreiber da schon geschlossen, wartet tail ewig.
 * Der Lauf auf main hing so ab 4f0fee7 (CI 01.12.2026). Eine gewöhnliche Pipe und jeder
 * andere Aufruf gehen an das echte tail. Gibt den Ordner für den PATH zurück.
 * @param {string} dir
 */
export function tailWache(dir) {
  const bin = join(dir, 'tail-wache')
  mkdirSync(bin, { recursive: true })
  const echt = execFileSync('sh', ['-c', 'command -v tail'], { encoding: 'utf8' }).trim()
  writeFileSync(
    join(bin, 'tail'),
    [
      '#!/bin/sh',
      'if [ -p /dev/stdin ]; then',
      "  ino=$(ls -iL /dev/stdin | awk '{print $1}')",
      `  for p in $(find '${dir}' -type p -exec ls -i {} + | awk '{print $1}'); do`,
      '    if [ "$p" = "$ino" ]; then echo "TAIL LIEST PIPE AUF STDIN" >&2; exit 9; fi',
      '  done',
      'fi',
      `exec ${echt} "$@"`,
      '',
    ].join('\n'),
  )
  chmodSync(join(bin, 'tail'), 0o755)
  return bin
}

/**
 * Legt in <dir>/nfs-wache/ ein rm an, das ein Werkzeug-Verzeichnis (.deploy/lauf/<id>)
 * nur löscht, wenn der aufrufende Prozess keine Datei darin offen hält. Sonst endet es
 * wie rm auf NFS mit «Directory not empty»: Dort bleibt von einer offenen, gelöschten
 * Datei eine .nfs…-Datei liegen. Bash hält das Skript offen, das es gerade ausführt.
 * So scheiterte werkzeug_weg auf Hostpoint in jedem Lauf (Deploy-Logs 15.12.2026).
 * Jeder andere Aufruf geht an das echte rm. Gibt den Ordner für den PATH zurück.
 * @param {string} dir
 */
export function nfsWache(dir) {
  const bin = join(dir, 'nfs-wache')
  mkdirSync(bin, { recursive: true })
  const echt = execFileSync('sh', ['-c', 'command -v rm'], { encoding: 'utf8' }).trim()
  writeFileSync(
    join(bin, 'rm'),
    [
      '#!/bin/sh',
      'offen() {',
      '  if [ -d "/proc/$PPID/fd" ]; then',
      '    ls -l "/proc/$PPID/fd" 2>/dev/null | sed -n "s/.* -> //p"',
      '  else',
      '    lsof -p "$PPID" -Fn 2>/dev/null | sed -n "s/^n//p"',
      '  fi',
      '}',
      'for a in "$@"; do',
      '  case "$a" in',
      '    */.deploy/lauf/*)',
      '      d=$(cd "$a" 2>/dev/null && pwd -P) || continue',
      '      if offen | grep -qF "$d/"; then',
      '        echo "rm: $a: Directory not empty" >&2; exit 1',
      '      fi ;;',
      '  esac',
      'done',
      `exec ${echt} "$@"`,
      '',
    ].join('\n'),
  )
  chmodSync(join(bin, 'rm'), 0o755)
  return bin
}

// ---------- Profil «Image» ----------

export const DEPLOY_IMAGE_SH = fileURLToPath(new URL('../deploy/image/deploy.sh', import.meta.url))

/** Digest, den der Fake für ein Image zu `tag` vergibt. @param {string} tag */
export const digestVon = (tag) => `sha256:${createHash('sha256').update(tag).digest('hex')}`

// Fake für docker und docker compose, siehe deploy-test-docker.sh.
const FAKE_DOCKER = fileURLToPath(new URL('./deploy-test-docker.sh', import.meta.url))

/**
 * @typedef {object} ImageFixtureOptionen
 * @property {Record<string, string>} [conf] zusätzliche oder geänderte Schlüssel
 */

/**
 * Fixture für das Profil «Image»: Wegwerf-Repo mit origin, Stack-Ordner statt
 * Box (ZIEL=lokal), Fake-docker vorn im PATH und Smoke-Server, der je nach
 * Digest in der .env des Stacks antwortet.
 * @param {ImageFixtureOptionen} [opt]
 */
export async function fixtureImage(opt = {}) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-image-')))
  const home = join(tmp, 'home')
  const origin = join(tmp, 'origin.git')
  const repo = join(tmp, 'repo')
  const stack = join(tmp, 'stack')
  const state = join(stack, '.deploy')
  const bin = join(tmp, 'fake-bin')
  const gateRot = join(tmp, 'gate-rot')
  const quality = join(tmp, 'quality-fake')
  const meminfo = join(tmp, 'meminfo')
  const image = 'ghcr.io/example/app'
  // Zweites Image im selben Repo und Stack, Konfiguration deploy/b.conf.
  const imageB = 'ghcr.io/example/b'
  for (const d of [
    home,
    stack,
    bin,
    join(tmp, 'registry'),
    join(tmp, 'health'),
    join(tmp, 'smoke'),
  ]) {
    mkdirSync(d, { recursive: true })
  }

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
  /** @param {string[]} args @param {string} [cwd] */
  const gitAsync = (args, cwd = repo) => execFileAsync('git', args, { cwd, env: gitEnv })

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
  copyFileSync(FAKE_DOCKER, join(bin, 'docker'))
  chmodSync(join(bin, 'docker'), 0o755)
  // Fake für pgrep: gibt die Zeilen aus <tmp>/fremd aus, sonst nichts (Exit 1).
  // fremd-ab=<n>: die ersten n Aufrufe sehen nichts. fremd-rest=<n>: nach n Aufrufen ist fremd weg.
  writeFileSync(
    join(bin, 'pgrep'),
    [
      '#!/usr/bin/env bash',
      'F="$FAKE_DOCKER_DIR"',
      'printf \'%s\\n\' "$*" >>"$F/pgrep.log"',
      'if [ -f "$F/fremd-ab" ]; then',
      '  n="$(cat "$F/fremd-ab")"',
      '  if [ "$n" -gt 0 ]; then echo $((n - 1)) >"$F/fremd-ab"; exit 1; fi',
      'fi',
      'if [ -f "$F/fremd-rest" ]; then',
      '  n="$(cat "$F/fremd-rest")"',
      '  if [ "$n" -le 0 ]; then rm -f "$F/fremd"; else echo $((n - 1)) >"$F/fremd-rest"; fi',
      'fi',
      '[ -f "$F/fremd" ] || exit 1',
      'cat "$F/fremd"',
      '',
    ].join('\n'),
  )
  chmodSync(join(bin, 'pgrep'), 0o755)
  writeFileSync(meminfo, 'MemTotal: 4000000 kB\nMemAvailable: 3000000 kB\n')

  /**
   * Legt <image>:<tag> in die Fake-Registry. Der Digest hängt vom Image ab.
   * @param {string} tag
   * @param {{ digest?: string, revision?: string, image?: 'app' | 'b' }} [o]
   */
  const bauen = (tag, o = {}) => {
    const name = o.image ?? 'app'
    const digest = o.digest ?? digestVon(name === 'app' ? tag : `${name}:${tag}`)
    mkdirSync(join(tmp, 'registry', name), { recursive: true })
    writeFileSync(
      join(tmp, 'registry', name, tag),
      `digest=${digest}\nrevision=${o.revision ?? tag}\n`,
    )
    return digest
  }
  const v0 = bauen('v0')
  const v0b = bauen('v0', { image: 'b' })

  // Stand der Box vor dem ersten Deploy: von Hand gepflegte .env und Compose-Datei.
  writeFileSync(
    join(stack, '.env'),
    `# von Hand\nANDERE=bleibt\nB_DIGEST=${v0b}\nAPP_DIGEST=${v0}\n`,
  )
  /** @type {Array<{ name: string, image: string, variable?: string, deps?: string[] }>} */
  const dienste = [
    { name: 'web', image, variable: 'APP_DIGEST', deps: ['db'] },
    { name: 'worker', image, variable: 'APP_DIGEST', deps: ['db'] },
    { name: 'b-web', image: imageB, variable: 'B_DIGEST' },
    { name: 'db', image: 'postgres:16' },
  ]
  writeFileSync(
    join(stack, 'compose.json'),
    JSON.stringify({
      services: Object.fromEntries(
        dienste.map((d) => [
          d.name,
          {
            image: d.variable ? `${d.image}@\${${d.variable}}` : d.image,
            ...(d.deps ? { depends_on: d.deps } : {}),
          },
        ]),
      ),
    }),
  )
  // Dieselben Dienste als Tabelle. Der Fake-docker liest sie ohne python3.
  writeFileSync(
    join(tmp, 'dienste'),
    dienste
      .map((d) => `${[d.name, d.image, d.variable ?? '-', ...(d.deps ?? [])].join(' ')}\n`)
      .join(''),
  )
  writeFileSync(join(stack, 'docker-compose.yml'), 'services: {}\n')
  mkdirSync(join(tmp, 'container'))
  for (const s of ['web', 'worker']) writeFileSync(join(tmp, 'container', s), `${v0}\n`)
  writeFileSync(join(tmp, 'container', 'b-web'), `${v0b}\n`)
  writeFileSync(join(tmp, 'container', 'db'), 'ohne-digest\n')
  // Lokale Images der Box: lokal/<id ohne sha256:> mit je einem Namen pro Zeile.
  // Die ID leitet der Fake aus dem Inhalt von container/<dienst> ab (lokal_id in
  // deploy-test-docker.sh). postgres:16 ist das Image des Containers db.
  mkdirSync(join(tmp, 'lokal'))
  /** @param {string} digest */
  const lokalId = (digest) => createHash('sha256').update(`id:${digest}`).digest('hex')
  writeFileSync(join(tmp, 'lokal', lokalId(v0)), `${image}:v0\n${image}@${v0}\n`)
  writeFileSync(join(tmp, 'lokal', lokalId(v0b)), `${imageB}:v0\n${imageB}@${v0b}\n`)
  writeFileSync(join(tmp, 'lokal', lokalId('ohne-digest')), 'postgres:16\n')

  /** Wert von `variable` laut .env des Stacks. @param {string} variable */
  const envDigestVon = (variable) =>
    (readFileSync(join(stack, '.env'), 'utf8').match(new RegExp(`^${variable}=(.*)$`, 'm')) ??
      [])[1] ?? ''
  /** Laufender Digest von APP_DIGEST laut .env des Stacks. */
  const envDigest = () => envDigestVon('APP_DIGEST')

  const server = createServer((_req, res) => {
    const datei = join(tmp, 'smoke', envDigest())
    const code = existsSync(datei) ? Number(readFileSync(datei, 'utf8').trim()) : 200
    res.writeHead(code).end()
  })
  await new Promise((resolve) => server.listen(0, 'localhost', () => resolve(undefined)))
  const adresse = server.address()
  const port = typeof adresse === 'object' && adresse ? adresse.port : 0
  const url = `http://localhost:${port}`

  /** @type {Record<string, string>} */
  const conf = {
    PROFIL: 'image',
    IMAGE: image,
    DIGEST_VAR: 'APP_DIGEST',
    STAGING_ZIEL: 'lokal',
    STAGING_STACK: stack,
    STAGING_URL: url,
    PRODUCTION_ZIEL: 'lokal',
    PRODUCTION_STACK: stack,
    PRODUCTION_URL: url,
    KEEP_RELEASES: '5',
    HEALTH_TIMEOUT: '2',
    HEALTH_INTERVALL: '1',
    PULL_PAUSE: '0',
    SMOKE_CHECKS: 'GET / 200',
    ...opt.conf,
  }
  /** @param {Record<string, string>} c */
  const alsConf = (c) =>
    Object.entries(c)
      .map(([k, v]) => `${k}='${v.replaceAll("'", "'\\''")}'`)
      .join('\n')
  const confText = alsConf(conf)
  const confTextB = alsConf({ ...conf, IMAGE: imageB, DIGEST_VAR: 'B_DIGEST', COMPOSE_LOKAL: '' })

  await gitAsync(['init', '-q', '--bare', '-b', 'main', origin], tmp)
  await gitAsync(['init', '-q', '-b', 'main', repo], tmp)
  await gitAsync(['remote', 'add', 'origin', origin])
  writeFileSync(join(repo, 'deploy.conf'), `${confText}\n`)
  mkdirSync(join(repo, 'deploy'))
  writeFileSync(join(repo, 'deploy', 'b.conf'), `${confTextB}\n`)
  writeFileSync(join(repo, 'Dockerfile'), 'FROM scratch\n')
  await gitAsync(['add', '-A'])
  await gitAsync(['commit', '-q', '-m', 'v1'])
  await gitAsync(['push', '-q', 'origin', 'main'])

  const head = () => git(['rev-parse', 'HEAD'])

  /**
   * Committet Dateien auf main und pusht.
   * @param {Record<string, string>} files
   * @param {{ push?: boolean }} [o]
   */
  const commit = async (files, o = {}) => {
    for (const [name, inhalt] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true })
      writeFileSync(join(repo, name), inhalt)
    }
    await gitAsync(['add', '-A'])
    await gitAsync(['commit', '-q', '-m', Object.keys(files).join(' ')])
    if (o.push !== false) await gitAsync(['push', '-q', 'origin', 'main'])
    return head()
  }

  /**
   * @param {string[]} args
   * @param {Record<string, string | undefined>} [env]
   * @param {LaufOptionen} [o]
   * @returns {Promise<Lauf>}
   */
  const run = (args, env = {}, o = {}) =>
    new Promise((resolve) => {
      /** @type {Record<string, string>} */
      const merged = {
        ...gitEnv,
        PATH: `${bin}:${gitEnv.PATH}`,
        DEPLOY_REPO: repo,
        QUALITY: quality,
        GITHUB_ACTIONS: 'true',
        DEPLOY_MEMINFO: meminfo,
        FAKE_DOCKER_DIR: tmp,
        FAKE_STACK: stack,
      }
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete merged[k]
        else merged[k] = v
      }
      execFile(
        'bash',
        bashArgs(DEPLOY_IMAGE_SH, args, o),
        { cwd: repo, env: merged },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
          resolve({ code, stdout, stderr })
        },
      )
    })

  const close = () => {
    server.close()
    rmSync(tmp, { recursive: true, force: true })
  }

  return {
    tmp,
    repo,
    stack,
    state,
    url,
    image,
    imageB,
    v0,
    v0b,
    gateRot,
    meminfo,
    git,
    head,
    commit,
    run,
    close,
    bauen,
    envDigest,
    envDigestVon,
    /** @param {string} digest @param {'healthy' | 'unhealthy' | 'none'} s */
    health: (digest, s) => writeFileSync(join(tmp, 'health', digest), `${s}\n`),
    /** @param {string} digest @param {number} code */
    smokeCode: (digest, code) => writeFileSync(join(tmp, 'smoke', digest), `${code}\n`),
    envZeilen: () => readFileSync(join(stack, '.env'), 'utf8').split('\n').filter(Boolean),
    /**
     * Meldet einen fremden Docker-Lauf auf der Box (Fake-pgrep).
     * @param {string} zeilen «<pid> <befehlszeile>» je Zeile
     * @param {{ ab?: number, rest?: number }} [o]
     */
    fremd: (zeilen, o = {}) => {
      writeFileSync(join(tmp, 'fremd'), `${zeilen}\n`)
      if (o.ab !== undefined) writeFileSync(join(tmp, 'fremd-ab'), `${o.ab}\n`)
      if (o.rest !== undefined) writeFileSync(join(tmp, 'fremd-rest'), `${o.rest}\n`)
    },
    pgrepLog: () =>
      existsSync(join(tmp, 'pgrep.log')) ? readFileSync(join(tmp, 'pgrep.log'), 'utf8') : '',
    dockerLog: () =>
      existsSync(join(tmp, 'docker.log')) ? readFileSync(join(tmp, 'docker.log'), 'utf8') : '',
    /** Alle Namen lokaler Images auf der Box, sortiert. */
    lokaleImages: () =>
      readdirSync(join(tmp, 'lokal'))
        .flatMap((id) => readFileSync(join(tmp, 'lokal', id), 'utf8').split('\n'))
        .filter(Boolean)
        .sort(),
    /** @param {string} dienst */
    container: (dienst) => readFileSync(join(tmp, 'container', dienst), 'utf8').trim(),
    /** Wie oft up den Container neu erstellt hat. @param {string} dienst */
    erstellt: (dienst) =>
      existsSync(join(tmp, 'erstellt', dienst))
        ? readFileSync(join(tmp, 'erstellt', dienst), 'utf8')
            .split('\n')
            .filter(Boolean).length
        : 0,
    /** Hält den Container an, wie ein gestoppter Dienst. @param {string} dienst */
    stoppen: (dienst) => rmSync(join(tmp, 'container', dienst), { force: true }),
  }
}
