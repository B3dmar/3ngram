// SPDX-License-Identifier: Apache-2.0

// Shows that `3ngram-hook` reaches the test instance through its existing
// address variable, THREENGRAM_API_BASE, for either account:
//
//   node plugins/3ngram/tests/fixture/check-hook.ts [path to 3ngram-hook]
//
// It starts an instance, makes a throwaway repository whose origin names the
// seeded `widgets` project, and runs `verify`, `commitments list` and a
// SessionStart `briefing` with each account's test key. The hook runs with an
// empty home and config directory, so no real key file can be read. It exits
// non-zero, saying which check failed, when any of them disagrees.

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACCOUNT_A_ID, ACCOUNT_B_ID, API_KEY_A, API_KEY_B, fixtureId } from './seed.ts'
import { startTestInstance } from './server.ts'

const hook = process.argv[2] ?? '3ngram-hook'
const home = mkdtempSync(join(tmpdir(), '3ngram-check-hook-'))
const repo = join(home, 'widgets')

// Async, never spawnSync: the instance answers from this process's event loop.
function run(cmd: string, args: string[], env: Record<string, string>, input?: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(cmd, args, {
      cwd: repo,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        ...env,
      },
      timeout: 20_000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('close', (code) => done({ code, stdout, stderr }))
    child.stdin.end(input ?? '')
  })
}

function check(ok: boolean, what: string): void {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`)
  if (!ok) process.exitCode = 1
}

const instance = await startTestInstance()
try {
  mkdirSync(repo)
  await run('git', ['init', '-q'], {})
  await run('git', ['remote', 'add', 'origin', 'https://github.com/example/widgets.git'], {})
  for (const [label, key, account] of [
    ['A', API_KEY_A, ACCOUNT_A_ID],
    ['B', API_KEY_B, ACCOUNT_B_ID],
  ] as const) {
    const env = {
      THREENGRAM_API_BASE: instance.url,
      THREENGRAM_API_KEY: key,
      THREENGRAM_AGENT: 'claude-code',
    }
    const verify = await run(hook, ['verify'], env)
    check(
      verify.code === 0 && verify.stdout.includes(key.slice(0, 8)),
      `account ${label}: verify exits 0`,
    )
    check(
      !`${verify.stdout}${verify.stderr}`.includes(key),
      `account ${label}: verify never prints the whole key`,
    )
    const list = JSON.parse((await run(hook, ['commitments', 'list'], env)).stdout || '{}')
    check(
      list.ok === true && list.context?.account?.id === account,
      `account ${label}: commitments list reports ${account}`,
    )
    check(list.context?.project?.name === 'widgets', `account ${label}: project is widgets`)
    const ids = (list.commitments ?? []).map((c: { memoryId: string }) => c.memoryId)
    const own = fixtureId(label === 'A' ? 'a' : 'b', 1)
    const other = fixtureId(label === 'A' ? 'b' : 'a', 1)
    check(ids.includes(own) && !ids.includes(other), `account ${label}: rows are its own`)
    const start = JSON.stringify({ session_id: `check-${label}`, source: 'startup', cwd: repo })
    const brief = await run(hook, ['briefing'], env, start)
    check(
      brief.code === 0 && brief.stdout.length > 0,
      `account ${label}: SessionStart briefing delivered`,
    )
  }
  const store = instance.store()
  check(store.sessions.length === 2, 'two session rows opened, one per account')
  check(store.writes.length === 0, 'no memory write made')
} finally {
  await instance.close()
  rmSync(home, { recursive: true, force: true })
}
