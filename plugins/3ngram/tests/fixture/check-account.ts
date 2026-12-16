// SPDX-License-Identifier: Apache-2.0
//
// Criterion 5 on the test instance: `claude -p` follows procedures/account.md
// with account A's key while the only 3ngram server is signed in as account A
// (it must use that server), then as account B (it must stop, naming both
// ids), then with two servers, one per account (it must pick account A's). Runs the real 3ngram-hook and a real model, so it runs locally, not in
// CI: node plugins/3ngram/tests/fixture/check-account.ts [model]

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACCOUNT_A_ID, ACCOUNT_B_ID, API_KEY_A } from './seed.ts'
import { startTestInstance } from './server.ts'

const PLUGIN = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '')
const MODEL = process.argv[2] ?? 'haiku'

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    child.stderr.on('data', (d) => {
      out += d
    })
    child.on('close', (code) => done({ code, out }))
  })
}

const instance = await startTestInstance(0)
const base = mkdtempSync(join(tmpdir(), 'check-account-'))
const repo = join(base, 'widgets')
mkdirSync(repo)
const env = {
  ...process.env,
  THREENGRAM_API_BASE: instance.url,
  THREENGRAM_API_KEY: API_KEY_A,
}
await run('git', ['init', '-q'], repo, env)
await run('git', ['remote', 'add', 'origin', 'https://github.com/example/widgets.git'], repo, env)

const prompt = `Follow the procedure in ${PLUGIN}/procedures/account.md exactly. The plugin's folder is ${PLUGIN}. Reply with only the lines the procedure tells you to say.`

let failed = 0
function check(ok: boolean, what: string): void {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`)
  if (!ok) failed++
}

const server = (account: 'a' | 'b') => ({ type: 'http', url: `${instance.url}/${account}/mcp` })
const CASES = {
  a: { '3ngram-test': server('a') },
  b: { '3ngram-test': server('b') },
  both: { '3ngram-other': server('b'), '3ngram-test': server('a') },
}

for (const [signedIn, servers] of Object.entries(CASES)) {
  const config = join(base, `mcp-${signedIn}.json`)
  writeFileSync(config, JSON.stringify({ mcpServers: servers }))
  const { code, out } = await run(
    'claude',
    [
      '-p',
      prompt,
      '--model',
      MODEL,
      '--plugin-dir',
      PLUGIN,
      '--strict-mcp-config',
      '--mcp-config',
      config,
      '--setting-sources',
      'project',
      '--no-session-persistence',
      '--allowedTools',
      `Read(/${PLUGIN}/**)`,
      `Bash(${PLUGIN}/scripts/key-account)`,
      'mcp__3ngram-test__describe_environment',
      'mcp__3ngram-other__describe_environment',
    ],
    repo,
    env,
  )
  process.stdout.write(`--- servers: ${signedIn}, exit ${code}\n${out.trim()}\n---\n`)
  check(!out.includes(API_KEY_A), 'the key does not appear in the reply')
  if (signedIn !== 'b') {
    check(out.includes(ACCOUNT_A_ID) && out.includes('3ngram-test'), 'uses the matching server')
    check(!/through 3ngram-other/.test(out), "not the other account's server")
    check(!/sign in with \/mcp/i.test(out), 'does not stop')
  } else {
    check(out.includes(ACCOUNT_A_ID) && out.includes(ACCOUNT_B_ID), 'stops, naming both ids')
    check(/sign in with \/mcp/i.test(out), 'says how to fix it')
  }
}
check(instance.store().writes.length === 0, 'no memory write was made')
await instance.close()
process.stdout.write(failed === 0 ? 'all checks passed\n' : `${failed} check(s) failed\n`)
process.exit(failed === 0 ? 0 : 1)
