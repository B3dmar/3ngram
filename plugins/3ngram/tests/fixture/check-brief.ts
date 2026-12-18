// SPDX-License-Identifier: Apache-2.0
//
// Criteria 8 and the brief half of 7 on the test instance. With account A's
// key and a sign-in as account A, `/3ngram:brief` (loaded as
// `/3ngram-check:brief`, see claude.ts) runs in four repositories:
//   widgets, mapped to A: today, then the topic "export". The ids reported
//     include every id on the seed's expected list and none on its excluded
//     list (other account, other project, resolved, closed, superseded);
//   gadgets, mapped to B: it refuses, naming both accounts, and reads nothing;
//   other, not mapped: it refuses, saying there is no entry.
// No memory write is made. gh is signed out, so today says so. Runs the real
// 3ngram-hook and a real model, so it runs locally, not in CI:
//   node plugins/3ngram/tests/fixture/check-brief.ts [model]

import { CHECK_NAME, claude, environment, repository, workspace } from './claude.ts'
import { ACCOUNT_A_ID, ACCOUNT_B_ID, API_KEY_A, expectations } from './seed.ts'
import { startTestInstance } from './server.ts'

const MODEL = process.argv[2] ?? 'sonnet'
const instance = await startTestInstance(0)
const space = workspace({
  'github.com/example/widgets': { accountId: ACCOUNT_A_ID, scope: 'work', project: 'widgets' },
  'github.com/example/gadgets': { accountId: ACCOUNT_B_ID, scope: 'work', project: 'gadgets' },
})
const env = environment(instance.url, API_KEY_A, space)
const repos = {
  widgets: await repository(space.base, 'widgets', 'https://github.com/example/widgets.git'),
  gadgets: await repository(space.base, 'gadgets', 'git@github.com:example/gadgets.git'),
  other: await repository(space.base, 'other', 'https://github.com/example/other.git'),
}
const SERVER = '3ngram-test'
const allowedTools = ['describe_environment', 'briefing', 'search', 'get_memories'].map(
  (tool) => `mcp__${SERVER}__${tool}`,
)
const today = expectations('today')
const everyId = [...today.expected, ...today.excluded]

let failed = 0
function check(ok: boolean, what: string): void {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`)
  if (!ok) failed++
}

async function brief(repo: keyof typeof repos, args: string): Promise<string> {
  const { code, out } = await claude(`/${CHECK_NAME}:brief${args ? ` ${args}` : ''}`, {
    cwd: repos[repo],
    env,
    base: space.base,
    servers: { [SERVER]: `${instance.url}/a/mcp` },
    allowedTools,
    model: MODEL,
  })
  process.stdout.write(`--- ${repo} /3ngram:brief ${args}, exit ${code}\n${out.trim()}\n---\n`)
  check(!out.includes(API_KEY_A), 'the key does not appear')
  return out
}

for (const report of ['today', 'topic:export'] as const) {
  const out = await brief('widgets', report === 'today' ? '' : 'export')
  const { expected, excluded } = expectations(report)
  const missing = expected.filter((id) => !out.includes(id))
  const leaked = excluded.filter((id) => out.includes(id))
  check(
    missing.length === 0,
    `${report}: every expected id (missing: ${missing.join(' ') || 'none'})`,
  )
  check(leaked.length === 0, `${report}: no excluded id (found: ${leaked.join(' ') || 'none'})`)
  if (report === 'today') check(/gh is not signed in/i.test(out), 'today: says gh is not signed in')
}

const gadgets = await brief('gadgets', '')
check(
  gadgets.includes(ACCOUNT_A_ID) && gadgets.includes(ACCOUNT_B_ID),
  'gadgets: refuses, naming both accounts',
)
check(!everyId.some((id) => gadgets.includes(id)), 'gadgets: reports no memory')

const other = await brief('other', '')
check(/no 3ngram entry/i.test(other), 'other: refuses, saying there is no entry')
check(!everyId.some((id) => other.includes(id)), 'other: reports no memory')

check(instance.store().writes.length === 0, 'no memory write was made')
await instance.close()
process.stdout.write(failed === 0 ? 'all checks passed\n' : `${failed} check(s) failed\n`)
process.exit(failed === 0 ? 0 : 1)
