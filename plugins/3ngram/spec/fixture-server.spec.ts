// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import {
  briefingToolOutputV4Schema,
  describeEnvironmentOutputV5Schema,
  getMemoriesOutputSchema,
  memoryDetailSchema,
  memoryHistoryResponseSchema,
  meResponseSchema,
  proposalsListResponseSchema,
  rememberToolOutputV2Schema,
  resolveToolOutputSchema,
  reviseToolOutputV2Schema,
  searchToolOutputV3Schema,
} from '@3ngram/schema'
import {
  ACCOUNT_A_ID,
  ACCOUNT_B_ID,
  API_KEY_A,
  API_KEY_B,
  expectations,
  fixtureId,
} from '../tests/fixture/seed.ts'
import { startTestInstance, type TestInstance } from '../tests/fixture/server.ts'
import { accountByKey } from '../tests/fixture/store.ts'

// The test instance is the instrument for the brief, debrief and account
// checks, so this proves the instrument: every answer parses under the output
// schema the hosted server registers, memory writes and only memory writes
// are logged, and the two accounts never see each other's records.

let instance: TestInstance

before(async () => {
  instance = await startTestInstance()
})
after(async () => {
  await instance.close()
})

type Schema = { parse: (value: unknown) => unknown }
// biome-ignore lint/suspicious/noExplicitAny: response bodies, each parsed by its output schema or asserted field by field
type Json = any

async function rest(
  path: string,
  apiKey: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${instance.url}/api/v1/${path}`, {
    ...init,
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
  })
  return { status: res.status, body: await res.json() }
}

let rpcId = 0
async function tool(account: 'a' | 'b', name: string, args: object = {}): Promise<Json> {
  const res = await fetch(`${instance.url}/${account}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++rpcId,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  assert.equal(res.status, 200)
  const reply = (await res.json()) as Json
  assert.equal(reply.result.isError, undefined, reply.result.content?.[0]?.text)
  return JSON.parse(reply.result.content[0].text)
}

async function checked(
  schema: Schema,
  account: 'a' | 'b',
  name: string,
  args: object = {},
): Promise<Json> {
  const out = await tool(account, name, args)
  schema.parse(out)
  return out
}

async function writes(): Promise<Json[]> {
  const res = await fetch(`${instance.url}/_fixture/writes`)
  return ((await res.json()) as { writes: Json[] }).writes
}

async function reset(): Promise<void> {
  await fetch(`${instance.url}/_fixture/reset`, { method: 'POST' })
}

test('MCP: initialize, then tools/list serves the seven tools the procedures call', async () => {
  const post = (body: object) =>
    fetch(`${instance.url}/a/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const init = (await (
    await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  ).json()) as Json
  assert.ok(init.result.capabilities.tools)
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  const list = (await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()) as Json
  const names = list.result.tools.map((t: { name: string }) => t.name).sort()
  assert.deepEqual(names, [
    'briefing',
    'describe_environment',
    'get_memories',
    'remember',
    'resolve',
    'revise',
    'search',
  ])
})

test('tool definitions match the shipped MCP surface snapshot', () => {
  const snapshot = JSON.parse(
    readFileSync(
      new URL('../../../eval/fixtures/transport-surfaces.json', import.meta.url),
      'utf8',
    ),
  ) as { mcp: { tools: { name: string }[] } }
  const served = JSON.parse(
    readFileSync(new URL('../tests/fixture/tools.json', import.meta.url), 'utf8'),
  ) as {
    name: string
  }[]
  for (const def of served) {
    const shipped = snapshot.mcp.tools.find((t) => t.name === def.name) as Record<string, unknown>
    assert.ok(shipped, def.name)
    for (const key of ['title', 'description', 'inputSchema', 'annotations']) {
      assert.deepEqual((def as Record<string, unknown>)[key], shipped[key], `${def.name}.${key}`)
    }
  }
})

test('every read answers in the hosted output schema', async () => {
  const env = await checked(describeEnvironmentOutputV5Schema, 'a', 'describe_environment')
  assert.equal(env.account.id, ACCOUNT_A_ID)
  const project = { kind: 'project', project: 'widgets' }
  await checked(briefingToolOutputV4Schema, 'a', 'briefing', { selector: project, mode: 'full' })
  await checked(briefingToolOutputV4Schema, 'a', 'briefing', {
    selector: { kind: 'scope_project', scope: 'work', project: 'widgets' },
  })
  await checked(searchToolOutputV3Schema, 'a', 'search', {
    query: 'Handoff widgets',
    memoryType: 'note',
  })
  await checked(searchToolOutputV3Schema, 'a', 'search', {
    order: 'chronological',
    project: 'widgets',
    projection: 'compact',
  })
  await checked(getMemoriesOutputSchema, 'a', 'get_memories', {
    ids: [fixtureId('a', 1), fixtureId('b', 1)],
  })
})

test('every REST call the hook makes answers in the hosted response schema', async () => {
  const me = await rest('me', API_KEY_A)
  meResponseSchema.parse(me.body)
  assert.equal(me.body.id, ACCOUNT_A_ID)
  const brief = await rest(
    'briefing?kind=project&project=widgets&mode=full&sections=commitments,overdue&sectionLimit=100',
    API_KEY_A,
  )
  briefingToolOutputV4Schema.parse(brief.body)
  memoryDetailSchema.parse((await rest(`memories/${fixtureId('a', 1)}`, API_KEY_A)).body)
  memoryHistoryResponseSchema.parse(
    (await rest(`memories/${fixtureId('a', 1)}/history`, API_KEY_A)).body,
  )
  proposalsListResponseSchema.parse(
    (await rest('proposals?status=proposed&limit=100', API_KEY_A)).body,
  )
  searchToolOutputV3Schema.parse(
    (await rest('search', API_KEY_A, { method: 'POST', body: JSON.stringify({ query: 'export' }) }))
      .body,
  )
  assert.equal((await rest('me', 'not-a-key')).status, 401)
})

test('memory writes are logged, and nothing else is', async () => {
  await reset()
  await tool('a', 'describe_environment')
  await tool('a', 'briefing', { selector: { kind: 'all' } })
  await tool('a', 'search', { query: 'export' })
  await tool('a', 'get_memories', { ids: [fixtureId('a', 1)] })
  const key = { agent: 'claude-code', sessionId: 'session-1' }
  for (const op of ['open', 'heartbeat', 'close']) {
    const res = await rest(`agent-sessions/${op}`, API_KEY_A, {
      method: 'POST',
      body: JSON.stringify(key),
    })
    assert.equal(res.status, 200, op)
  }
  assert.deepEqual(await writes(), [])

  const made = await checked(rememberToolOutputV2Schema, 'a', 'remember', {
    memoryType: 'decision',
    topic: 'A decision',
    content: 'Made in the self-test.',
    scope: 'work',
    project: 'widgets',
  })
  await checked(reviseToolOutputV2Schema, 'a', 'revise', {
    predecessorId: fixtureId('a', 9),
    memoryType: 'note',
    topic: 'Handoff: widgets feat/export',
    content: 'Closed: merged.',
  })
  await checked(resolveToolOutputSchema, 'a', 'resolve', {
    memoryId: fixtureId('a', 1),
    status: 'resolved',
  })
  const log = await writes()
  assert.deepEqual(
    log.map((w) => w.tool),
    ['remember', 'revise', 'resolve'],
  )
  assert.ok(log.every((w) => w.account === ACCOUNT_A_ID))
  assert.deepEqual(log[0].memoryIds, [made.memory.id])
})

test('a refused write is not logged', async () => {
  await reset()
  const res = await fetch(`${instance.url}/a/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'resolve', arguments: { memoryId: fixtureId('b', 1), status: 'resolved' } },
    }),
  })
  const reply = (await res.json()) as Json
  assert.equal(reply.result.isError, true)
  assert.deepEqual(await writes(), [])
})

test('the two accounts are kept apart', async () => {
  await reset()
  const envB = await tool('b', 'describe_environment')
  assert.equal(envB.account.id, ACCOUNT_B_ID)
  assert.deepEqual(
    envB.scopes.map((s: { name: string }) => s.name),
    ['home', 'work'],
  )
  assert.equal((await rest('me', API_KEY_B)).body.id, ACCOUNT_B_ID)

  const briefA = await tool('a', 'briefing', { selector: { kind: 'all' }, mode: 'full' })
  const idsA = JSON.stringify(briefA)
  assert.ok(!idsA.includes(fixtureId('b', 1)))
  const fromB = await tool('b', 'get_memories', { ids: [fixtureId('a', 1)] })
  assert.deepEqual(fromB.notFound, [fixtureId('a', 1)])
  const hits = await tool('b', 'search', { query: 'export', limit: 25 })
  assert.ok(hits.hits.every((h: { id: string }) => h.id.includes('-b0')))
  assert.equal((await rest(`memories/${fixtureId('a', 1)}`, API_KEY_B)).status, 404)

  await tool('b', 'remember', { memoryType: 'note', topic: 'B only', content: 'Account B.' })
  assert.deepEqual(
    (await writes()).map((w) => w.account),
    [ACCOUNT_B_ID],
  )
  const afterA = await tool('a', 'search', { query: 'B only' })
  assert.equal(afterA.count, 0)
})

test('seeded due dates are relative to the run', async () => {
  await reset()
  const now = Date.now()
  const brief = await tool('a', 'briefing', {
    selector: { kind: 'project', project: 'widgets' },
    mode: 'full',
  })
  const due = (id: string) =>
    brief.commitments.items.find((c: { memoryId: string }) => c.memoryId === id)?.dueAt as string
  const days = (iso: string) => Math.round((Date.parse(iso) - now) / 86_400_000)
  assert.equal(days(due(fixtureId('a', 1))), 2)
  assert.equal(days(due(fixtureId('a', 4))), -1)
  assert.ok(brief.overdue.items.some((c: { memoryId: string }) => c.memoryId === fixtureId('a', 4)))
})

test('the expected and excluded lists cover every seeded record once', () => {
  for (const report of ['today', 'topic:export'] as const) {
    const { expected, excluded } = expectations(report)
    assert.ok(expected.length > 0)
    assert.equal(new Set([...expected, ...excluded]).size, expected.length + excluded.length)
    assert.ok(excluded.includes(fixtureId('b', 2)), 'the other account is excluded')
    assert.ok(excluded.includes(fixtureId('a', 5)), 'a resolved commitment is excluded')
  }
})

async function call(account: 'a' | 'b', name: string, args: object): Promise<Json> {
  const res = await fetch(`${instance.url}/${account}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++rpcId,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  return ((await res.json()) as Json).result
}

test('refusals the hosted server makes are refused, and not logged', async () => {
  await reset()
  const archive = await tool('a', 'revise', {
    kind: 'archive',
    memoryIds: [fixtureId('a', 1), fixtureId('a', 18), fixtureId('a', 11), fixtureId('b', 3)],
  })
  assert.deepEqual(
    archive.outcomes.map((o: Json) => o.reason),
    ['open_commitment', 'blocker', 'superseded', 'not_found'],
  )
  assert.equal(
    (await call('a', 'resolve', { memoryId: fixtureId('a', 5), status: 'waiting' })).isError,
    true,
    'resolved -> waiting is not a transition',
  )
  const reason = await call('a', 'resolve', {
    memoryId: fixtureId('a', 18),
    status: 'resolved',
    reason: 'Quota granted.',
  })
  assert.equal(reason.isError, true, 'a blocker takes no reason')
  assert.equal(
    (await call('a', 'remember', { memoryType: 'idea', topic: 't', content: 'c' })).isError,
    true,
  )
  assert.equal(
    (await call('a', 'resolve', { memoryId: 'not-a-uuid', status: 'resolved' })).isError,
    true,
  )
  assert.deepEqual(await writes(), [])
})

test('resolving a blocker archives it; reopening a resolved commitment is allowed', async () => {
  await reset()
  const blocker = await checked(resolveToolOutputSchema, 'a', 'resolve', {
    memoryId: fixtureId('a', 18),
    status: 'resolved',
  })
  assert.deepEqual(blocker, { commitmentId: fixtureId('a', 18), status: 'archived' })
  await checked(resolveToolOutputSchema, 'a', 'resolve', {
    memoryId: fixtureId('a', 5),
    status: 'open',
  })
  assert.deepEqual(
    (await writes()).map((w) => w.memoryIds),
    [[fixtureId('a', 18)], [fixtureId('a', 5)]],
  )
})

test('staleness is derived, and a reaffirm takes a memory out of the stale candidates', async () => {
  await reset()
  const stale = async () =>
    (
      await tool('a', 'briefing', { selector: { kind: 'all' }, mode: 'full' })
    ).staleCandidates.items.map((m: Json) => m.id)
  assert.deepEqual(await stale(), [fixtureId('a', 8)])
  await tool('a', 'revise', { kind: 'reaffirm', memoryIds: [fixtureId('a', 8)] })
  assert.deepEqual(await stale(), [])
  assert.deepEqual(
    (await writes()).map((w) => w.memoryIds),
    [[fixtureId('a', 8)]],
  )
})

test('brief mode cuts each section at the hosted default of 3', async () => {
  await reset()
  const brief = await tool('a', 'briefing', { selector: { kind: 'project', project: 'widgets' } })
  assert.equal(brief.commitments.items.length, 3)
  assert.equal(brief.commitments.hasMore, true)
  assert.ok(brief.commitments.count > 3)
})

test('a malformed request answers 400, and reset keeps the run clock', async () => {
  const empty = await fetch(`${instance.url}/api/v1/search`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY_A },
  })
  assert.equal(empty.status, 400)
  assert.equal((await rest('briefing?kind=all&sectionLimit=abc', API_KEY_A)).status, 400)
  const before = instance.store().now
  await reset()
  assert.equal(instance.store().now, before)
})

test('tool arguments are parsed with the hosted input schemas before anything is written', async () => {
  await reset()
  const due = await call('a', 'remember', {
    memoryType: 'commitment',
    topic: 'Call the supplier',
    content: 'About the quota.',
    dueAt: 'tomorrow',
  })
  assert.equal(due.isError, true)
  const scope = await call('a', 'revise', {
    kind: 'move',
    predecessorId: fixtureId('a', 3),
    scope: 'Not Kebab',
  })
  assert.equal(scope.isError, true)
  assert.equal((await call('a', 'revise', { kind: 'archive', memoryIds: [] })).isError, true)
  assert.deepEqual(await writes(), [])
})

test('a write the hosted server treats as a no-op succeeds and is not logged', async () => {
  await reset()
  const same = await checked(resolveToolOutputSchema, 'a', 'resolve', {
    memoryId: fixtureId('a', 5),
    status: 'resolved',
  })
  assert.equal(same.status, 'resolved')
  await tool('a', 'revise', { kind: 'move', predecessorId: fixtureId('a', 3), scope: 'work' })
  assert.deepEqual(await writes(), [])
})

test('superseding a commitment carries its row, as the hosted revise does', async () => {
  await reset()
  const memories = () => accountByKey(instance.store(), 'a')?.memories as Map<string, Json>
  const before = memories().get(fixtureId('a', 2)).commitment
  const carried = await tool('a', 'revise', {
    predecessorId: fixtureId('a', 2),
    memoryType: 'commitment',
    topic: 'Review the pricing page copy',
    content: 'Review the pricing page copy, now with the new tiers.',
  })
  const successor = memories().get(carried.memory.id)
  assert.deepEqual(successor.commitment, before, 'same id, status waiting and deadline')
  assert.equal(memories().get(fixtureId('a', 2)).commitment, undefined)
  const demoted = await tool('a', 'revise', {
    predecessorId: fixtureId('a', 1),
    memoryType: 'note',
    topic: 'Widget export',
    content: 'The export shipped; this is the note about it.',
  })
  assert.equal(memories().get(fixtureId('a', 1)).commitment.status, 'resolved')
  assert.equal(memories().get(demoted.memory.id).commitment, undefined)
  assert.equal((await writes()).length, 2)
})

test('content already live in the account is refused, except a revision repeating its own', async () => {
  await reset()
  const memories = () => accountByKey(instance.store(), 'a')?.memories as Map<string, Json>
  const handoff = memories().get(fixtureId('a', 9))
  const again = await call('a', 'remember', {
    memoryType: 'note',
    topic: 'Another topic',
    content: handoff.content,
  })
  assert.equal(again.isError, true)
  assert.deepEqual(await writes(), [])
  await tool('a', 'revise', {
    predecessorId: fixtureId('a', 9),
    memoryType: 'note',
    topic: handoff.topic,
    content: handoff.content,
  })
  assert.equal((await writes()).length, 1, 'a revision may repeat its predecessor')
  const other = await call('b', 'remember', {
    memoryType: 'note',
    topic: 't',
    content: handoff.content,
  })
  assert.notEqual(other.isError, true, 'the guard is per account')
})

test('a write naming another account session run or a non-commitment doneWhen is refused', async () => {
  await reset()
  const open = await rest('agent-sessions/open', API_KEY_A, {
    method: 'POST',
    body: JSON.stringify({ agent: 'claude-code', sessionId: 'fixture-session' }),
  })
  const ownRun = open.body.sessionRunId as string
  const note = { memoryType: 'note', topic: 'Session note', content: 'Written in a session.' }
  const foreign = await call('a', 'remember', { ...note, sessionRunId: fixtureId('b', 1) })
  assert.equal(foreign.isError, true, 'a run id that is not a session of this account')
  const decision = await call('a', 'remember', {
    memoryType: 'commitment',
    topic: 'Close the export loop',
    content: 'Done when the decision is.',
    doneWhen: fixtureId('a', 8),
  })
  assert.equal(decision.isError, true, 'doneWhen names a decision')
  const otherAccount = await call('a', 'remember', {
    memoryType: 'commitment',
    topic: 'Close the export loop',
    content: 'Done when account B is.',
    doneWhen: fixtureId('b', 1),
  })
  assert.equal(otherAccount.isError, true, 'doneWhen names another account')
  assert.deepEqual(await writes(), [])
  await tool('a', 'remember', { ...note, sessionRunId: ownRun })
  await tool('a', 'remember', {
    memoryType: 'commitment',
    topic: 'Close the export loop',
    content: 'Done when the export ships.',
    doneWhen: fixtureId('a', 1),
  })
  assert.equal((await writes()).length, 2)
})

test('a null sessionRunId writes with no session, and an all-rejected batch never checks the run', async () => {
  await reset()
  await tool('a', 'remember', {
    memoryType: 'note',
    topic: 'Unattributed',
    content: 'Saved with no session.',
    sessionRunId: null,
  })
  const batch = await tool('a', 'revise', {
    kind: 'archive',
    memoryIds: [fixtureId('a', 1), fixtureId('b', 3)],
    sessionRunId: fixtureId('b', 1),
  })
  assert.deepEqual(
    batch.outcomes.map((o: Json) => o.reason),
    ['open_commitment', 'not_found'],
  )
  const refused = await call('a', 'revise', {
    kind: 'archive',
    memoryIds: [fixtureId('a', 5)],
    sessionRunId: fixtureId('b', 1),
  })
  assert.equal(refused.isError, true, 'an id that would change meets the session check')
  assert.equal(
    accountByKey(instance.store(), 'a')?.memories.get(fixtureId('a', 5))?.status,
    'active',
  )
  assert.equal((await writes()).length, 1)
})

test('a resolved blocker closes its validity, so its content may be written again', async () => {
  await reset()
  const blocker = accountByKey(instance.store(), 'a')?.memories.get(fixtureId('a', 18)) as Json
  await tool('a', 'resolve', { memoryId: fixtureId('a', 18), status: 'resolved' })
  assert.notEqual(blocker.validTo, null)
  await tool('a', 'remember', {
    memoryType: 'blocker',
    topic: blocker.topic,
    content: blocker.content,
  })
  const archived = accountByKey(instance.store(), 'a')?.memories.get(fixtureId('a', 5)) as Json
  await tool('a', 'revise', { kind: 'archive', memoryIds: [fixtureId('a', 5)] })
  assert.equal(
    archived.validTo,
    null,
    'a plain archive leaves validTo open, as on the hosted server',
  )
  assert.equal((await writes()).length, 3)
})

test('briefing sections are ordered as on the hosted server before the limit', async () => {
  await reset()
  const added: string[] = []
  for (const n of [1, 2, 3]) {
    const written = await tool('a', 'remember', {
      memoryType: 'blocker',
      topic: `New blocker ${n}`,
      content: `A blocker written in the run, number ${n}.`,
      project: 'widgets',
      scope: 'work',
    })
    added.push(written.memory.id)
  }
  const brief = await tool('a', 'briefing', { selector: { kind: 'project', project: 'widgets' } })
  const shown = brief.blockers.items.map((m: Json) => m.id)
  assert.equal(shown.length, 3)
  assert.ok(!shown.includes(fixtureId('a', 18)), 'the oldest blocker is the one cut')
  assert.deepEqual([...shown].sort(), [...added].sort())
  const full = await tool('a', 'briefing', { selector: { kind: 'all' }, mode: 'full' })
  const decisions = full.recentDecisions.items.map((m: Json) => m.id)
  assert.ok(decisions.includes(fixtureId('a', 8)), 'a stale decision is still a recent decision')
  const overdue = full.overdue.items.map((m: Json) => Date.parse(m.dueAt))
  assert.deepEqual(
    overdue,
    [...overdue].sort((x, y) => x - y),
  )
})
