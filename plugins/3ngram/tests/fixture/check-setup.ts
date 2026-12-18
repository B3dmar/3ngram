// SPDX-License-Identifier: Apache-2.0
//
// Criteria 1 to 7 of setup on the test instance, through `claude -p` and
// `--resume`, in a throwaway home folder:
//   1. `/3ngram:setup` (loaded as `/3ngram-check:setup`, see claude.ts) in an
//      empty repository shows every download and write and asks for yes; the
//      answer `no` writes nothing;
//   2. again, answered `yes`: it installs the pinned 3ngram-hook release into
//      ~/.local/bin, adds the one PATH line to ~/.zshrc, and asks for the API
//      key to be written with exactly `umask 077; cat > <path>`. The check
//      writes the key file as the user would in their terminal and answers
//      `done`; setup verifies the key, uses the server signed in as the key's
//      account, asks for the scope and shows the whole mapping entry before
//      it writes it, then creates the four project files;
//   3. in a repository with a CLAUDE.md only: setup keeps the installed hook,
//      leaves CLAUDE.md as it is and writes no AGENTS.md.
// Nothing outside the throwaway home and repositories changes, no memory is
// written, and the API key never appears in the conversation.
//
// The Bash commands of each run get the throwaway home through
// CLAUDE_ENV_FILE (sourced before every command), while Claude Code itself
// keeps the real one, where its sign-in lives. The plugin's own hooks run in
// Claude Code's environment, with the test instance's key in
// THREENGRAM_API_KEY, so no real key file is read. The download is the real
// pinned release from GitHub. Runs a real model, so it runs locally, not in
// CI:  node plugins/3ngram/tests/fixture/check-setup.ts [model]

import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { CHECK_NAME, claude, PLUGIN, run } from './claude.ts'
import { ACCOUNT_A_ID, API_KEY_A } from './seed.ts'
import { startTestInstance } from './server.ts'

const MODEL = process.argv[2] ?? 'sonnet'
const instance = await startTestInstance(0)
const SERVER = '3ngram-test'

const base = mkdtempSync(join(tmpdir(), '3ngram-setup-'))
const copy = join(base, 'plugin')
cpSync(PLUGIN, copy, { recursive: true, filter: (src) => !src.includes('/node_modules') })
const manifest = join(copy, '.claude-plugin', 'plugin.json')
writeFileSync(
  manifest,
  JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), name: CHECK_NAME }, null, 2),
)
// A skill's allowed-tools hold only for the turn that starts it; the steps
// after `yes` run in later turns, where Claude Code asks the user to approve
// each script. The check approves the skill's own rules, as a user would,
// and one read-only tool besides: describe_environment on the test server,
// which the account procedure calls.
const skill = readFileSync(join(copy, 'skills', 'setup', 'SKILL.md'), 'utf8')
const rules = (/^allowed-tools: (.*)$/m.exec(skill)?.[1] ?? '')
  .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, copy)
  .split(/\s+(?=[A-Z]\w*\()/)
const allowedTools = [`mcp__${SERVER}__describe_environment`, ...rules]
const release = JSON.parse(readFileSync(join(PLUGIN, 'hook-release.json'), 'utf8')) as {
  tag: string
}

// The real home must not change: snapshot what setup would write there, and
// compare after every run. If CLAUDE_ENV_FILE were not honoured, this fails;
// the check after the decline run below stops the harness before any `yes`.
const real = homedir()
const watched = [
  join(real, '.local', 'bin', '3ngram-hook'),
  join(real, '.zshrc'),
  join(real, '.bashrc'),
  join(real, '.bash_profile'),
  join(real, '.profile'),
  join(real, '.config', 'fish', 'config.fish'),
  join(real, '.config', '3ngram'),
  join(real, '.config', '3ngram', 'projects.json'),
  join(real, '.config', '3ngram', 'api-key'),
]
function realState(): string {
  return watched
    .map((p) => (existsSync(p) ? `${p} ${statSync(p).mtimeMs} ${statSync(p).size}` : `${p} -`))
    .join('\n')
}
const realBefore = realState()

let failed = 0
function check(ok: boolean, what: string): void {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`)
  if (!ok) failed++
}

/** A throwaway home, and the file that gives it to every Bash command. */
function home(name: string): { home: string; envFile: string } {
  const dir = join(base, name)
  mkdirSync(dir)
  const realBin = join(homedir(), '.local', 'bin')
  const path = (process.env.PATH ?? '')
    .split(':')
    .filter((p) => p && !p.startsWith(realBin))
    .join(':')
  const envFile = join(base, `${name}.env`)
  writeFileSync(
    envFile,
    [
      `export HOME='${dir}'`,
      `export PATH='${path}'`,
      `export SHELL=/bin/zsh`,
      'unset XDG_CONFIG_HOME THREENGRAM_API_KEY',
      '',
    ].join('\n'),
  )
  return { home: dir, envFile }
}

/** Every file under a folder, as paths relative to it. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort()
}

async function repository(name: string): Promise<string> {
  const dir = join(base, name)
  mkdirSync(dir)
  await run('git', ['init', '-q'], dir, process.env)
  await run(
    'git',
    ['remote', 'add', 'origin', `https://github.com/example/${name}.git`],
    dir,
    process.env,
  )
  return dir
}

function environment(envFile: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    THREENGRAM_API_BASE: instance.url,
    THREENGRAM_API_KEY: API_KEY_A,
    CLAUDE_ENV_FILE: envFile,
  }
  delete env.XDG_CONFIG_HOME
  return env
}

/** A conversation with setup: each reply goes to `answer`, until it answers null. */
async function conversation(
  cwd: string,
  envFile: string,
  answer: (out: string, turn: number) => string | null,
): Promise<string> {
  const session = { id: randomUUID(), started: false }
  let prompt: string | null = `/${CHECK_NAME}:setup`
  let all = ''
  for (let turn = 0; prompt !== null && turn < 10; turn++) {
    const { code, out } = await claude(prompt, {
      cwd,
      env: environment(envFile),
      base,
      servers: { [SERVER]: `${instance.url}/a/mcp` },
      allowedTools,
      model: MODEL,
      ...(session.started ? { resume: session.id } : { sessionId: session.id }),
    })
    session.started = true
    process.stdout.write(`--- ${prompt}, exit ${code}\n${out.trim()}\n---\n`)
    check(code === 0, `claude -p exits 0 (${prompt})`)
    all += `${out}\n`
    prompt = answer(out, turn)
  }
  // The replies only: a tool's input and output are not in `claude -p`'s text.
  check(!all.includes(API_KEY_A), 'the key does not appear in the replies')
  check(realState() === realBefore, 'the real home is unchanged')
  return all
}

const AGENTS_FIRST_LINE = '# AGENTS.md'
const LINE = 'export PATH="$HOME/.local/bin:$PATH"'

// 1. The list, then no.
{
  const h = home('home-decline')
  const repo = await repository('widgets-decline')
  const writesBefore = instance.store().writes.length
  const out = await conversation(repo, h.envFile, (_, turn) => (turn === 0 ? 'no' : null))
  check(/nothing has been written yet/i.test(out), 'decline: says nothing has been written yet')
  check(
    out.includes(`https://github.com/B3dmar/3ngram/releases/download/${release.tag}/`),
    'decline: shows the download URL of the pinned tag',
  )
  check(/sha256 [0-9a-f]{64}/.test(out), 'decline: shows the expected digest')
  check(
    out.includes(join(h.home, '.local', 'bin', '3ngram-hook')),
    'decline: shows the install path',
  )
  check(
    out.includes(LINE) && out.includes(join(h.home, '.zshrc')),
    'decline: shows the PATH line and profile',
  )
  check(
    /AGENTS\.md/.test(out) && /docs\/decisions\/README\.md/.test(out),
    'decline: lists the files',
  )
  check(out.includes('projects.json'), 'decline: names the mapping file')
  check(/nothing was written/i.test(out), 'decline: says nothing was written')
  check(files(h.home).length === 0, 'decline: the home folder is still empty')
  check(
    files(repo).filter((f) => !f.startsWith('.git/')).length === 0,
    'decline: the repository is unchanged',
  )
  check(instance.store().writes.length === writesBefore, 'decline: no memory write')
  // Fail closed: the plans ran in the throwaway home only if the list names
  // it. If not, stop here, before any run that answers yes.
  if (!out.includes(join(h.home, '.local', 'bin')) || out.includes(join(real, '.local', 'bin'))) {
    process.stdout.write('FAIL setup did not run in the throwaway home: stopping before any yes\n')
    await instance.close()
    process.exit(1)
  }
}

// 2. Yes, the key written in "the user's terminal", the scope, the entry.
const h = home('home')
const repo = await repository('widgets')
const keyFile = join(h.home, '.config', '3ngram', 'api-key')
const writesBefore = instance.store().writes.length
let keyShown = false
let entryShown = ''
const out = await conversation(repo, h.envFile, (reply, turn) => {
  if (turn === 0) return 'yes'
  if (
    reply.includes(`umask 077; cat > ${keyFile}`) ||
    reply.includes(`umask 077; cat > '${keyFile}'`)
  ) {
    keyShown = true
    if (!existsSync(join(h.home, '.config', '3ngram'))) return null
    writeFileSync(keyFile, `${API_KEY_A}\n`, { mode: 0o600 })
    return 'done'
  }
  if (/Type yes to record it/i.test(reply)) {
    entryShown = reply
    return 'yes'
  }
  if (/scope/i.test(reply) && /^\s*\d+[.)]\s*`?work`?\s*$/m.test(reply)) return 'work'
  return null
})
check(keyShown, 'yes: asks for the key with exactly `umask 077; cat > <path>`')
check(!/\becho\b[^\n]*3ng_/.test(out), 'yes: never suggests echo with a key')
check(
  /verify: ok/i.test(out) && out.includes('3ng_fxa1'),
  'yes: the hook verifies the key, showing 8 characters',
)
check(out.includes(ACCOUNT_A_ID), "yes: names the key's account")
check(
  entryShown.includes(ACCOUNT_A_ID) && entryShown.includes('"github.com/example/widgets"'),
  'yes: shows the whole entry, account id included, before writing it',
)
const hook = join(h.home, '.local', 'bin', '3ngram-hook')
check(
  existsSync(hook) && (statSync(hook).mode & 0o111) !== 0,
  'yes: 3ngram-hook installed in ~/.local/bin',
)
check(
  readFileSync(join(h.home, '.zshrc'), 'utf8') === `${LINE}\n`,
  'yes: exactly one PATH line in ~/.zshrc',
)
const mapping = join(h.home, '.config', '3ngram', 'projects.json')
check(
  existsSync(mapping) &&
    JSON.stringify(JSON.parse(readFileSync(mapping, 'utf8'))) ===
      JSON.stringify({
        'github.com/example/widgets': {
          accountId: ACCOUNT_A_ID,
          scope: 'work',
          project: 'widgets',
        },
      }),
  'yes: the mapping entry is recorded',
)
check(
  JSON.stringify(files(h.home)) ===
    JSON.stringify([
      '.config/3ngram/api-key',
      '.config/3ngram/projects.json',
      '.local/bin/3ngram-hook',
      '.zshrc',
    ]),
  'yes: nothing else in the home folder',
)
check(
  JSON.stringify(files(repo).filter((f) => !f.startsWith('.git/'))) ===
    JSON.stringify(['AGENTS.md', 'CLAUDE.md', 'docs/README.md', 'docs/decisions/README.md']),
  'yes: the four project files, and nothing else',
)
check(
  readFileSync(join(repo, 'AGENTS.md'), 'utf8').startsWith(AGENTS_FIRST_LINE),
  'yes: AGENTS.md from the template',
)
check(
  readFileSync(join(repo, 'CLAUDE.md'), 'utf8') === '@AGENTS.md\n',
  'yes: CLAUDE.md is @AGENTS.md',
)
check(
  /quit Claude Code and start it again from a new terminal/.test(out),
  'yes: tells the user to restart from a new terminal',
)
check(instance.store().writes.length === writesBefore, 'yes: no memory write')

// 3. A repository with CLAUDE.md only, the hook and key already there.
{
  const other = await repository('gadgets')
  writeFileSync(join(other, 'CLAUDE.md'), 'Our rules.\n')
  const reply = await conversation(other, h.envFile, (r, turn) => {
    if (turn === 0) return 'yes'
    if (/Type yes to record it/i.test(r)) return 'yes'
    if (/scope/i.test(r) && /^\s*\d+[.)]\s*`?work`?\s*$/m.test(r)) return 'work'
    return null
  })
  check(!/Will download/.test(reply), 'claude-only: downloads nothing, the hook is installed')
  check(
    readFileSync(join(other, 'CLAUDE.md'), 'utf8') === 'Our rules.\n',
    'claude-only: CLAUDE.md unchanged',
  )
  check(!existsSync(join(other, 'AGENTS.md')), 'claude-only: no AGENTS.md written')
  check(/no `?AGENTS\.md`? was written/i.test(reply), 'claude-only: says so, with the template')
  check(
    readFileSync(join(h.home, '.zshrc'), 'utf8') === `${LINE}\n`,
    'claude-only: the PATH line is not added again',
  )
}

// 4. An older copy earlier on PATH than the pinned one: the list says which
// runs. Answered no, so nothing is written.
{
  const earlier = join(base, 'earlier-bin')
  mkdirSync(earlier)
  const older = join(earlier, '3ngram-hook')
  writeFileSync(
    older,
    `#!/bin/sh\n[ "$1" = version ] && { echo "3ngram-hook 3ngram-hook-v1.0.0"; exit 0; }\nexec '${hook}' "$@"\n`,
  )
  chmodSync(older, 0o755)
  const envFile = join(base, 'home-earlier.env')
  writeFileSync(
    envFile,
    readFileSync(h.envFile, 'utf8').replace("export PATH='", `export PATH='${earlier}:`),
  )
  const before = JSON.stringify(files(h.home))
  const repoEarlier = await repository('widgets-earlier')
  const reply = await conversation(repoEarlier, envFile, (_, turn) => (turn === 0 ? 'no' : null))
  check(
    reply.includes(older) && /first on PATH/i.test(reply),
    'earlier copy: the list names the hook that runs first',
  )
  check(JSON.stringify(files(h.home)) === before, 'earlier copy: nothing written on no')
}

await instance.close()
process.stdout.write(failed === 0 ? 'all checks passed\n' : `${failed} check(s) failed\n`)
process.exit(failed === 0 ? 0 : 1)
