// Prüft den Job-Start-Hook des Deploy-Runners (runner/deploy/job-started.sh).
// Der Hook läuft vor jedem Job. Er lässt nur workflow_dispatch auf
// refs/heads/main aus .github/workflows/deploy.yml der Org standout-ch zu.
// Jeder andere Lauf beendet den Runner und endet mit Exit 1.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const HOOK = fileURLToPath(new URL('../runner/deploy/job-started.sh', import.meta.url))

/** Ein zugelassener Deploy-Lauf. Jeder Test ändert genau ein Feld. */
const DEPLOY = {
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REPOSITORY: 'standout-ch/calcup',
  GITHUB_REPOSITORY_OWNER: 'standout-ch',
  GITHUB_WORKFLOW_REF: 'standout-ch/calcup/.github/workflows/deploy.yml@refs/heads/main',
}

/**
 * Führt den Hook mit einer leeren GITHUB-Umgebung plus `vars` aus.
 * Der Test lädt den Hook mit source und ersetzt runner_beenden durch einen
 * Stub. Der Stub schreibt «BEENDET» auf stdout. Der echte Aufruf würde alle
 * Prozesse des Users deploy beenden.
 * @param {Record<string, string | undefined>} vars
 */
function run(vars) {
  /** @type {Record<string, string>} */
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' }
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) env[k] = v
  const script = `source '${HOOK}'\nrunner_beenden() { echo BEENDET; }\nmain`
  return spawnSync('bash', ['-c', script], { env, encoding: 'utf8' })
}

test('Hook lässt workflow_dispatch auf main aus deploy.yml zu', () => {
  const r = run(DEPLOY)
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout, /BEENDET/)
})

// Exit 1 allein stoppt Schritte mit always() nicht. Belegt in Run
// 46415354569 (calcup): «Tamper-Check» lief nach abgewiesenem Hook.
test('runner_beenden beendet alle Prozesse des Users deploy', () => {
  const text = readFileSync(HOOK, 'utf8')
  const body = text.match(/^runner_beenden\(\) \{\n([\s\S]*?)\n\}/m)?.[1]
  assert.ok(body, 'runner_beenden fehlt im Hook')
  assert.match(body, /^\s*pkill -KILL -u deploy\b/m)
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
