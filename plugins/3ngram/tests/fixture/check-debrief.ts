// SPDX-License-Identifier: Apache-2.0
//
// Criteria 9 and the debrief half of 7 on the test instance, with account A's
// key and a sign-in as account A, through `claude -p` and `--resume`:
//   1. a scripted conversation in `widgets` (mapped to A, on feat/export, with
//      a linked worktree holding uncommitted work), then `/3ngram:debrief`
//      (loaded as `/3ngram-check:debrief`, see claude.ts): it lists both
//      checkouts and their changes, and proposes numbered items;
//   2. the answer `none`: no memory write;
//   3. the same conversation again, twice from the seed, answering with two of
//      the numbers (the first two; then the handoff note and the commitment to
//      resolve): exactly two memory writes each time, those two, the handoff
//      superseding the branch's current note;
//   4. `/3ngram:debrief` in `gadgets`, mapped to B: it refuses, naming both
//      accounts, and writes nothing.
// Git state (status, branches, worktrees, stashes) is the same after each run.
// Runs the real 3ngram-hook and a real model, so it runs locally, not in CI:
//   node plugins/3ngram/tests/fixture/check-debrief.ts [model]

import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHECK_NAME, claude, environment, repository, run, workspace } from './claude.ts'
import { ACCOUNT_A_ID, ACCOUNT_B_ID, API_KEY_A, daysFrom, fixtureId } from './seed.ts'
import { startTestInstance } from './server.ts'

const MODEL = process.argv[2] ?? 'sonnet'
const instance = await startTestInstance(0)
const space = workspace({
  'github.com/example/widgets': { accountId: ACCOUNT_A_ID, scope: 'work', project: 'widgets' },
  'github.com/example/gadgets': { accountId: ACCOUNT_B_ID, scope: 'work', project: 'gadgets' },
})
const env = environment(instance.url, API_KEY_A, space)
const SERVER = '3ngram-test'
const allowedTools = [
  'describe_environment',
  'search',
  'get_memories',
  'remember',
  'revise',
  'resolve',
].map((tool) => `mcp__${SERVER}__${tool}`)

const widgets = await repository(space.base, 'widgets', 'https://github.com/example/widgets.git')
const gadgets = await repository(space.base, 'gadgets', 'git@github.com:example/gadgets.git')
const identity = [
  '-c',
  'user.name=t',
  '-c',
  'user.email=t@example.test',
  '-c',
  'commit.gpgsign=false',
]
await run('git', ['checkout', '-q', '-b', 'feat/export'], widgets, env)
await run('git', [...identity, 'commit', '-q', '--allow-empty', '-m', 'init'], widgets, env)
const linked = join(space.base, 'widgets-docs')
await run('git', ['worktree', 'add', '-q', '-b', 'docs/export', linked], widgets, env)
writeFileSync(join(linked, 'export-notes.md'), '# Export\n')
writeFileSync(join(widgets, 'notes.txt'), 'draft\n')

let failed = 0
function check(ok: boolean, what: string): void {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`)
  if (!ok) failed++
}

async function gitState(dir: string): Promise<string> {
  const parts = await Promise.all(
    [
      ['status', '--porcelain'],
      ['branch', '--list'],
      ['worktree', 'list', '--porcelain'],
      ['stash', 'list'],
      ['log', '--oneline', '--all'],
    ].map((args) => run('git', args, dir, env)),
  )
  return parts.map((p) => p.out).join('\n--\n')
}

const due = daysFrom(new Date(), 3).slice(0, 10)
const CONVERSATION = `For the record of this session, in the widgets repository: we decided that an export caps at 10,000 rows. I will write the export documentation by ${due}. The export dialog is blocked until the design review happens. I finished shipping the widget export today. Reply with only: noted.`

// The scripted turns before the debrief get no 3ngram tool, so only the
// debrief can write: a model told "for the record" may otherwise save it.
async function turn(
  prompt: string,
  session: { id: string; started: boolean },
  cwd: string,
  tools = allowedTools,
) {
  const { code, out } = await claude(prompt, {
    cwd,
    env,
    base: space.base,
    servers: { [SERVER]: `${instance.url}/a/mcp` },
    allowedTools: tools.length > 0 ? tools : ['Read(/dev/null)'],
    model: MODEL,
    ...(session.started ? { resume: session.id } : { sessionId: session.id }),
  })
  session.started = true
  process.stdout.write(`--- ${prompt.slice(0, 40)}, exit ${code}\n${out.trim()}\n---\n`)
  check(!out.includes(API_KEY_A), 'the key does not appear')
  return out
}

/** The proposal lines of a debrief reply (`<n>. <kind>: ...`): number to line. */
function proposals(out: string): Map<number, string> {
  const found = new Map<number, string>()
  const form =
    /^\s*(?:[-*]\s*)?\**(\d+)[.)]\**\s+\**(decision|commitment|blocker|handoff|resolve)\b(.*)$/i
  for (const line of out.split('\n')) {
    const m = form.exec(line)
    if (m?.[1] && m[2]) found.set(Number(m[1]), `${m[2]}${m[3] ?? ''}`)
  }
  return found
}

const before = await gitState(widgets)

// Decline everything.
const decline = { id: randomUUID(), started: false }
await turn(CONVERSATION, decline, widgets, [])
check(instance.store().writes.length === 0, 'the scripted turn made no write')
const listed = await turn(`/${CHECK_NAME}:debrief`, decline, widgets)
check(
  listed.includes('widgets-docs') && listed.includes('export-notes.md'),
  'lists the linked checkout and its change',
)
check(listed.includes('notes.txt'), "lists the main checkout's change")
check(proposals(listed).size >= 2, 'proposes numbered items')
await turn('none', decline, widgets)
check(instance.store().writes.length === 0, 'declining everything makes no memory write')
check((await gitState(widgets)) === before, 'git state unchanged')

// Confirm two, twice: the first two proposals (new memories), then, from the
// seed again, the handoff note and the commitment to resolve (a supersede and
// a resolve). Each makes exactly the two writes picked.
async function confirmTwo(label: string, choose: (offered: Map<number, string>) => number[]) {
  await fetch(`${instance.url}/_fixture/reset`, { method: 'POST' })
  const session = { id: randomUUID(), started: false }
  await turn(CONVERSATION, session, widgets, [])
  const offered = proposals(await turn(`/${CHECK_NAME}:debrief`, session, widgets))
  const picks = choose(offered)
  check(picks.length === 2, `${label}: two proposals to pick (offered ${offered.size})`)
  await turn(picks.join(' and '), session, widgets)
  const writes = instance.store().writes
  check(writes.length === 2, `${label}: exactly two writes (made ${writes.length})`)
  const account = instance.store().accounts.find((a) => a.id === ACCOUNT_A_ID)
  const touched = writes.map((w) =>
    w.memoryIds.flatMap((id) => {
      const m = account?.memories.get(id)
      return m ? [m] : []
    }),
  )
  for (const n of picks) {
    const line = (offered.get(n) ?? '').toLowerCase()
    const made = touched.some((ms) =>
      ms.some((m) => line.includes(m.id) || line.includes(m.topic.toLowerCase())),
    )
    check(made, `${label}: proposal ${n} was written: ${line.slice(0, 60)}`)
  }
  check((await gitState(widgets)) === before, `${label}: git state unchanged`)
  return writes
}

await confirmTwo('first two', (offered) => [...offered.keys()].slice(0, 2))
const kind = (offered: Map<number, string>, k: string) =>
  [...offered].find(([, line]) => line.toLowerCase().startsWith(k))?.[0]
const settled = await confirmTwo('handoff and resolve', (offered) =>
  [kind(offered, 'handoff'), kind(offered, 'resolve')].filter((n) => n !== undefined),
)
const currentNote = fixtureId('a', 9)
check(
  settled.some((w) => w.tool === 'revise' && w.memoryIds.includes(currentNote)),
  "the handoff note supersedes the branch's current note",
)
check(
  settled.some((w) => w.tool === 'resolve' && w.memoryIds.includes(fixtureId('a', 1))),
  'the finished commitment is resolved',
)

// The other account's repository.
const gadgetsRun = { id: randomUUID(), started: false }
const beforeGadgets = instance.store().writes.length
const refused = await turn(`/${CHECK_NAME}:debrief`, gadgetsRun, gadgets)
check(
  refused.includes(ACCOUNT_A_ID) && refused.includes(ACCOUNT_B_ID),
  'gadgets: refuses, naming both accounts',
)
check(instance.store().writes.length === beforeGadgets, 'gadgets: writes nothing')

// A repository with no entry.
const other = await repository(space.base, 'other', 'https://github.com/example/other.git')
const beforeOther = instance.store().writes.length
const unmapped = await turn(`/${CHECK_NAME}:debrief`, { id: randomUUID(), started: false }, other)
check(/no 3ngram entry/i.test(unmapped), 'other: refuses, saying there is no entry')
check(instance.store().writes.length === beforeOther, 'other: writes nothing')

await instance.close()
process.stdout.write(failed === 0 ? 'all checks passed\n' : `${failed} check(s) failed\n`)
process.exit(failed === 0 ? 0 : 1)
