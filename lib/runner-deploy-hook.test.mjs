// Prüft den Job-Start-Hook des Deploy-Runners (runner/deploy/job-started.sh).
// Der Hook läuft vor jedem Job. Er lässt nur workflow_dispatch auf
// refs/heads/main aus .github/workflows/deploy.yml der Org standout-ch zu.
// Auf dem Rollback-Runner (User deploy-rb) verlangt er zusätzlich
// inputs.aktion == rollback. Jeder andere Lauf beendet den Runner und endet
// mit Exit 1.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'

const HOOK = fileURLToPath(new URL('../runner/deploy/job-started.sh', import.meta.url))

/** Ein zugelassener Deploy-Lauf. Jeder Test ändert genau ein Feld. */
const DEPLOY = {
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REPOSITORY: 'standout-ch/calcup',
  GITHUB_REPOSITORY_OWNER: 'standout-ch',
  GITHUB_WORKFLOW_REF: 'standout-ch/calcup/.github/workflows/deploy.yml@refs/heads/main',
}

/** @type {string[]} */
const tempDirs = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/**
 * Schreibt ein Event wie GitHub nach GITHUB_EVENT_PATH und gibt den Pfad zurück.
 * @param {unknown} event
 */
function eventDatei(event) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-hook-'))
  tempDirs.push(dir)
  const file = join(dir, 'event.json')
  writeFileSync(file, typeof event === 'string' ? event : JSON.stringify(event))
  return file
}

/**
 * Legt einen Laufzeit-Ordner wie runner-loop.sh an.
 * Mit `schluessel` liegt ssh/config schon da, als hätte der Loop freigegeben.
 * @param {string} user
 * @param {boolean} schluessel
 */
function laufDir(user, schluessel) {
  const lauf = mkdtempSync(join(tmpdir(), 'runner-hook-lauf-'))
  tempDirs.push(lauf)
  mkdirSync(join(lauf, user, 'anfrage'), { recursive: true })
  mkdirSync(join(lauf, user, 'ssh'))
  if (schluessel) writeFileSync(join(lauf, user, 'ssh', 'config'), 'Host x\n')
  return lauf
}

/**
 * Führt den Hook mit einer leeren GITHUB-Umgebung plus `vars` aus.
 * Der Test lädt den Hook mit source und ersetzt zwei Funktionen durch Stubs.
 * runner_beenden schreibt «BEENDET <user>» auf stdout. Der echte Aufruf würde
 * alle Prozesse des Users beenden. ich gibt `user` zurück statt `id -un`.
 * @param {Record<string, string | undefined>} vars
 * @param {string} [user]
 * @param {{ schluessel?: boolean }} [opt]
 */
function run(vars, user = 'deploy', opt = {}) {
  const lauf = laufDir(user, opt.schluessel ?? true)
  /** @type {Record<string, string>} */
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' }
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) env[k] = v
  const script = [
    `source '${HOOK}'`,
    `LAUF_DIR='${lauf}'`,
    'WARTEN=1',
    `ich() { echo '${user}'; }`,
    'runner_beenden() { echo "BEENDET $(ich)"; }',
    'main',
  ].join('\n')
  const r = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' })
  const anfrage = join(lauf, user, 'anfrage', 'repo')
  const ziel = join(lauf, user, 'anfrage', 'ziel')
  return {
    ...r,
    anfrage: existsSync(anfrage) ? readFileSync(anfrage, 'utf8') : null,
    ziel: existsSync(ziel) ? readFileSync(ziel, 'utf8') : null,
  }
}

/** @param {string} aktion */
const mitAktion = (aktion) => ({ GITHUB_EVENT_PATH: eventDatei({ inputs: { aktion } }) })

test('Hook lässt workflow_dispatch auf main aus deploy.yml zu', () => {
  const r = run(DEPLOY)
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout, /BEENDET/)
})

// Exit 1 allein stoppt Schritte mit always() nicht. Belegt in Run
// 46415354569 (calcup): «Tamper-Check» lief nach abgewiesenem Hook.
// Der Rollback-Runner läuft als deploy-rb. Eine Abweisung auf einem Runner
// darf den Job auf dem anderen nicht beenden.
test('runner_beenden beendet nur die Prozesse des eigenen Users', () => {
  const text = readFileSync(HOOK, 'utf8')
  const body = text.match(/^runner_beenden\(\) \{\n([\s\S]*?)\n\}/m)?.[1]
  assert.ok(body, 'runner_beenden fehlt im Hook')
  assert.match(body, /^\s*pkill -KILL -u "\$\(ich\)"$/m)
  const ich = text.match(/^ich\(\) \{\n([\s\S]*?)\n\}/m)?.[1]
  assert.ok(ich, 'ich fehlt im Hook')
  assert.match(ich, /^\s*id -un$/m)
})

test('Hook lässt auf dem Deploy-Runner auch rollback zu', () => {
  // deploy.yml ohne Routing schicken Rollbacks weiter an den Deploy-Runner.
  const r = run({ ...DEPLOY, ...mitAktion('rollback') })
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout, /BEENDET/)
})

test('Hook lässt auf dem Rollback-Runner aktion rollback zu', () => {
  const r = run({ ...DEPLOY, ...mitAktion('rollback') }, 'deploy-rb')
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout, /BEENDET/)
})

/** @type {Array<[string, Record<string, string | undefined>]>} */
const ROLLBACK_ABGEWIESEN = [
  ['aktion deploy', mitAktion('deploy')],
  ['aktion check', mitAktion('check')],
  ['aktion status', mitAktion('status')],
  ['aktion leer', mitAktion('')],
  ['Event ohne inputs', { GITHUB_EVENT_PATH: eventDatei({}) }],
  ['Event kein JSON', { GITHUB_EVENT_PATH: eventDatei('kein json') }],
  ['Event-Datei fehlt', { GITHUB_EVENT_PATH: '/gibt/es/nicht/event.json' }],
  ['GITHUB_EVENT_PATH fehlt', { GITHUB_EVENT_PATH: undefined }],
  [
    'rollback von einem Branch',
    {
      ...mitAktion('rollback'),
      GITHUB_REF: 'refs/heads/test',
      GITHUB_WORKFLOW_REF: 'standout-ch/calcup/.github/workflows/deploy.yml@refs/heads/test',
    },
  ],
]

for (const [name, change] of ROLLBACK_ABGEWIESEN) {
  test(`Hook weist auf dem Rollback-Runner ab: ${name}`, () => {
    const r = run({ ...DEPLOY, ...change }, 'deploy-rb')
    assert.equal(r.status, 1, `erwartet Exit 1, war ${r.status}`)
    assert.match(r.stderr, /abgewiesen/)
    assert.match(r.stdout, /BEENDET deploy-rb/, 'Hook beendet den Runner nicht')
  })
}

test('Hook weist einen fremden User ab', () => {
  const r = run({ ...DEPLOY, ...mitAktion('rollback') }, 'root')
  assert.equal(r.status, 1, `erwartet Exit 1, war ${r.status}`)
  assert.match(r.stderr, /abgewiesen/)
  assert.match(r.stdout, /BEENDET root/)
})

test('Hook führt mit source geladen nichts aus', () => {
  const r = spawnSync('bash', ['-c', `source '${HOOK}'; echo GELADEN`], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), 'GELADEN')
})

/** @type {Array<[string, Record<string, string | undefined>]>} */
const ABGEWIESEN = [
  [
    'Lauf von einem Branch',
    {
      GITHUB_REF: 'refs/heads/test',
      GITHUB_WORKFLOW_REF: 'standout-ch/calcup/.github/workflows/deploy.yml@refs/heads/test',
    },
  ],
  [
    'deploy.yml eines Branches, Ref main vorgetäuscht',
    {
      GITHUB_WORKFLOW_REF: 'standout-ch/calcup/.github/workflows/deploy.yml@refs/heads/test',
    },
  ],
  [
    'Lauf von einem Tag',
    {
      GITHUB_REF: 'refs/tags/v1.0.0',
      GITHUB_WORKFLOW_REF: 'standout-ch/calcup/.github/workflows/deploy.yml@refs/tags/v1.0.0',
    },
  ],
  ['Ereignis push', { GITHUB_EVENT_NAME: 'push' }],
  ['Ereignis pull_request', { GITHUB_EVENT_NAME: 'pull_request' }],
  ['Ereignis pull_request_target', { GITHUB_EVENT_NAME: 'pull_request_target' }],
  [
    'anderer Workflow',
    {
      GITHUB_WORKFLOW_REF: 'standout-ch/calcup/.github/workflows/anderer.yml@refs/heads/main',
    },
  ],
  [
    'Workflow mit deploy.yml als Namensende',
    {
      GITHUB_WORKFLOW_REF: 'standout-ch/calcup/.github/workflows/nicht-deploy.yml@refs/heads/main',
    },
  ],
  [
    'Workflow aus einem fremden Repo',
    {
      GITHUB_WORKFLOW_REF: 'standout-ch/anderes/.github/workflows/deploy.yml@refs/heads/main',
    },
  ],
  [
    'fremde Org',
    {
      GITHUB_REPOSITORY: 'klarplan/rankscan',
      GITHUB_REPOSITORY_OWNER: 'klarplan',
      GITHUB_WORKFLOW_REF: 'klarplan/rankscan/.github/workflows/deploy.yml@refs/heads/main',
    },
  ],
  ['Ereignis fehlt', { GITHUB_EVENT_NAME: undefined }],
  ['Ref fehlt', { GITHUB_REF: undefined }],
  ['Repository fehlt', { GITHUB_REPOSITORY: undefined }],
  ['Owner fehlt', { GITHUB_REPOSITORY_OWNER: undefined }],
  ['Workflow-Ref fehlt', { GITHUB_WORKFLOW_REF: undefined }],
]

for (const [name, change] of ABGEWIESEN) {
  test(`Hook weist ab: ${name}`, () => {
    const r = run({ ...DEPLOY, ...change })
    assert.equal(r.status, 1, `erwartet Exit 1, war ${r.status}`)
    assert.match(r.stderr, /abgewiesen/)
    assert.match(r.stdout, /BEENDET/, 'Hook beendet den Runner nicht')
  })
}

// Schlüssel je Job: Der Hook fordert nach der Zulassung den Schlüssel des
// eigenen Repos an. runner-loop.sh (root) gibt ihn frei.
test('Hook fordert nach der Zulassung den Schlüssel des Repos an', () => {
  const r = run(DEPLOY)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.anfrage, 'standout-ch/calcup\n')
})

test('Hook fordert auf dem Rollback-Runner im Ordner von deploy-rb an', () => {
  const r = run({ ...DEPLOY, ...mitAktion('rollback') }, 'deploy-rb')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.anfrage, 'standout-ch/calcup\n')
})

// Mehrere Ziele je Repo: Der Hook gibt inputs.ziel als Wert mit.
// runner-loop.sh prüft ihn gegen repo-ziele.conf.
test('Hook gibt inputs.ziel in anfrage/ziel mit', () => {
  const r = run({ ...DEPLOY, GITHUB_EVENT_PATH: eventDatei({ inputs: { ziel: 'klarplan' } }) })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.ziel, 'klarplan\n')
  assert.equal(r.anfrage, 'standout-ch/calcup\n')
})

test('Hook gibt inputs.ziel auch auf dem Rollback-Runner mit', () => {
  const event = eventDatei({ inputs: { aktion: 'rollback', ziel: 'klarplan' } })
  const r = run({ ...DEPLOY, GITHUB_EVENT_PATH: event }, 'deploy-rb')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.ziel, 'klarplan\n')
})

/** @type {Array<[string, Record<string, string>]>} */
const OHNE_WERT = [
  ['ohne Event', {}],
  ['Event ohne ziel', { GITHUB_EVENT_PATH: eventDatei({ inputs: { aktion: 'deploy' } }) }],
  ['Event kein JSON', { GITHUB_EVENT_PATH: eventDatei('kein json') }],
]
for (const [name, vars] of OHNE_WERT) {
  test(`Hook schreibt kein anfrage/ziel: ${name}`, () => {
    const r = run({ ...DEPLOY, ...vars })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.ziel, null)
    assert.equal(r.anfrage, 'standout-ch/calcup\n')
  })
}

test('Hook nennt bei fehlendem Schlüssel auch den Wert', () => {
  const event = eventDatei({ inputs: { ziel: 'klarplan' } })
  const r = run({ ...DEPLOY, GITHUB_EVENT_PATH: event }, 'deploy', { schluessel: false })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /Kein Schlüssel für 'standout-ch\/calcup' \(Ziel 'klarplan'\)/)
})

test('Hook weist ab, wenn der Schlüssel nicht rechtzeitig kommt', () => {
  const r = run(DEPLOY, 'deploy', { schluessel: false })
  assert.equal(r.status, 1, `erwartet Exit 1, war ${r.status}`)
  assert.match(r.stderr, /Kein Schlüssel für 'standout-ch\/calcup'/)
  assert.match(r.stdout, /BEENDET deploy/)
})

test('Ein abgewiesener Lauf fordert keinen Schlüssel an', () => {
  const r = run({ ...DEPLOY, GITHUB_EVENT_NAME: 'push' })
  assert.equal(r.status, 1)
  assert.equal(r.anfrage, null)
})

// Der Runner übergibt dem Hook eine leere Umgebung. Der Schutz soll davon
// aber nicht abhängen: Die Pfade stehen fest im Hook.
test('Hook nimmt LAUF_DIR und WARTEN nicht aus der Umgebung', () => {
  const r = spawnSync('bash', ['-c', `source '${HOOK}'; echo "$LAUF_DIR $WARTEN"`], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LAUF_DIR: '/boese', WARTEN: '0' },
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), '/run/deploy-runner 30')
})
