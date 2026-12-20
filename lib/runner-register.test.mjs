// Prüft runner/register.sh. Der Test führt das ganze Skript mit bash aus. Er
// biegt /opt/gh-runner auf einen Temp-Ordner um und nimmt die root-Prüfung weg.
// curl, tar, chown und sudo sind Ersatzprogramme. Das ersetzte tar legt ein
// config.sh ab, das seine Argumente und seine Umgebung aufschreibt.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

const REGISTER = new URL('../runner/register.sh', import.meta.url)
const ROOT_CHECK = '[[ $EUID -ne 0 ]]'
const TOKEN = 'geheimes-token'

/** @type {string[]} */
const tempDirs = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// Wie das echte sudo: Die Umgebung ist leer, ausser --preserve-env nennt eine
// Variable. Die Argumente landen im Log, weil ps sie auf der VM zeigt. Auch den
// Wert aus --preserve-env schreibt sudo in sein Log, als ENV=NAME=wert
// (nachgeprüft mit sudo 1.9.15p5 auf Ubuntu 24.04).
const SUDO = `#!/usr/bin/env bash
echo "sudo $*" >>"$LOG/args"
keep=()
while [[ "$1" == -* ]]; do
  case "$1" in
    --preserve-env=*) n="\${1#*=}"; keep+=("$n=\${!n}"); echo "ENV=$n=\${!n}" >>"$LOG/args"; shift ;;
    -u) shift 2 ;;
    *) exit 99 ;;
  esac
done
exec env -i PATH="$PATH" LOG="$LOG" "\${keep[@]+"\${keep[@]}"}" "$@"
`

const TAR = `#!/usr/bin/env bash
while [[ $# -gt 0 ]]; do [[ "$1" == -C ]] && dir="$2"; shift; done
cat >"$dir/config.sh" <<'SH'
#!/usr/bin/env bash
echo "config.sh $*" >>"$LOG/args"
printf '%s' "\${ACTIONS_RUNNER_INPUT_TOKEN:-}" >"$LOG/token"
SH
printf '#!/bin/sh\\necho "svc.sh $*" >>"$LOG/args"\\n' >"$dir/svc.sh"
chmod +x "$dir/config.sh" "$dir/svc.sh"
`

/**
 * @param {string[]} args
 * @param {string} [input]
 */
function register(args, input = `${TOKEN}\n`) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-register-'))
  tempDirs.push(dir)
  const bin = join(dir, 'bin')
  const log = join(dir, 'log')
  mkdirSync(bin)
  mkdirSync(log)
  const stubs = { sudo: SUDO, tar: TAR, curl: '#!/bin/sh\n', chown: '#!/bin/sh\n' }
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  const text = readFileSync(REGISTER, 'utf8')
  assert.ok(text.includes(ROOT_CHECK), 'register.sh hat keine root-Prüfung')
  const script = join(dir, 'register.sh')
  writeFileSync(
    script,
    text.replace(ROOT_CHECK, 'false').replaceAll('/opt/gh-runner', join(dir, 'opt')),
  )
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log }
  const r = spawnSync('bash', [script, ...args], { env, input, encoding: 'utf8' })
  /** @param {string} f */
  const read = (f) => (existsSync(join(log, f)) ? readFileSync(join(log, f), 'utf8') : '')
  return { status: r.status, output: r.stdout + r.stderr, args: read('args'), token: read('token') }
}

test('standard vergibt die Standard-Labels', () => {
  const r = register(['acme/shop', '1', 'standard'])
  assert.equal(r.status, 0, r.output)
  assert.match(r.args, /^config\.sh .*--labels self-hosted,linux,x64( |$)/m)
  assert.doesNotMatch(r.args, /--no-default-labels/)
})

test('ein eigenes Label ersetzt die Standard-Labels', () => {
  const r = register(['acme/shop', '2', 'shop-main'])
  assert.equal(r.status, 0, r.output)
  assert.match(r.args, /^config\.sh .*--no-default-labels --labels shop-main( |$)/m)
  assert.doesNotMatch(r.args, /self-hosted/)
})

test('das Token steht in keiner Befehlszeile, in keinem sudo-Log und in keiner Ausgabe', () => {
  const r = register(['acme/shop', '1', 'standard'])
  assert.equal(r.token, TOKEN, r.output)
  assert.ok(!r.args.includes(TOKEN), r.args)
  assert.ok(!r.output.includes(TOKEN), r.output)
})

for (const [name, args, message] of /** @type {[string, string[], RegExp][]} */ ([
  ['ohne Label', ['acme/shop', '1'], /<standard\|label>/],
  ['ohne Instanz-Nummer', ['acme/shop', 'shop-main', 'standard'], /Instanz-Nummer/],
  ['mit self-hosted als eigenem Label', ['acme/shop', '1', 'self-hosted'], /Standard-Label/],
  ['mit Linux als eigenem Label', ['acme/shop', '1', 'Linux'], /Standard-Label/],
  ['mit einer Label-Liste', ['acme/shop', '1', 'shop-main,self-hosted'], /genau ein Label/],
])) {
  test(`${name} bricht register.sh ab und registriert nichts`, () => {
    const r = register(args)
    assert.equal(r.status, 1, r.output)
    assert.match(r.output, message)
    assert.equal(r.args, '')
  })
}

test('ohne Token bricht register.sh ab und registriert nichts', () => {
  const r = register(['acme/shop', '1', 'standard'], '')
  assert.equal(r.status, 1, r.output)
  assert.match(r.output, /Token/)
  assert.equal(r.args, '')
})
