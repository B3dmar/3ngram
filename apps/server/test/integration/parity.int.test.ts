// SPDX-License-Identifier: Apache-2.0
// REST≡MCP≡core parity integration tests.
//
// A2 shipped only a SMOKE parity check (a REST write is visible via core
// search). A4 PROVES the REST /api/v1 mirror (apps/server/src/rest/router.ts)
// and the MCP tools (apps/server/src/mcp/tools.ts) are EQUIVALENT surfaces:
// both are THIN adapters over the SAME packages/core services and the SAME
// packages/schema Zod types (docs/concepts/architecture.mdx "one core, N transports"). For each of
// the 5 mirrored ops (remember/search/get_facts/revise/resolve) the SAME
// logical input over REST and over MCP yields an EQUIVALENT output, the error
// taxonomy is shared (rest/errors.ts maps the SAME reason codes mcp/errors.ts
// uses to HTTP statuses), and a write over either transport is visible via core
// for the same tenant and HIDDEN cross-tenant (RLS).
//
// SAME-TENANT BINDING: ONE user gets BOTH an X-API-Key (REST) and a Bearer
// token (MCP), so parity is asserted on ONE tenant's rows. A second user (with
// both credentials too) proves cross-tenant isolation on both transports.
//
// Both transports run on ONE app built via createTestApp (RELAXED limiter — the
// shared MCP suite would otherwise 429 under the D4 per-user limiter). REST is
// reached over fetch with x-api-key (the REAL C3 apiKeyAuth chain); MCP over the
// SDK Client + StreamableHTTPClientTransport with a REAL Bearer token (the REAL
// C4 OAuth resource-server path). A deterministic FakeGateway is injected so
// embed-on-write + query both run offline; identical text -> identical vector ->
// a guaranteed cosine hit. Assertions carry NO memory content beyond test-local
// random tags (hard rule 6).
import type { Server } from 'node:http'
import { resetEnvCache, setLogDestination } from '@3ngram/config'
import { getFacts as coreGetFacts, search as coreSearch } from '@3ngram/core'
import { createUser, login } from '@3ngram/core/auth'
import { createFakeGateway } from '@3ngram/llm'
import { briefingToolOutputV6Schema, EXCERPT_MARKER, MAX_EXCERPT_LENGTH } from '@3ngram/schema'
import {
  type CallToolResult,
  Client as McpClient,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
// Aliased to McpClient so `new McpClient(...)` does not trip the db-access gate's
// `new (pg\.)?Client\(` regex (this is the MCP SDK client, not a Postgres client).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closePools, ownerPool } from '../../../../packages/db/test/integration/helpers.js'
import {
  ensureTestClient,
  mintAccessToken,
  TEST_BASE_URL,
  TEST_JWKS,
} from '../oauth-token-helper.js'
import { createTestApp } from '../test-app.js'

const PASSWORD = 'rest-a4-parity-password'
const gateway = createFakeGateway()

let server: Server
let baseUrl: string
let clientId: string
let emailA: string
let emailB: string
let userAId: string
let userBId: string
// Tenant A: both an X-API-Key (REST) and a Bearer (MCP) for the SAME user.
let keyA: string
let tokenA: string
// Tenant B: both credentials too, to prove cross-tenant isolation on both.
let keyB: string
let tokenB: string

/** Issue an API key for a session-token holder via the C3 management route. */
async function issueKey(token: string, name: string): Promise<string> {
  const res = await fetch(`${baseUrl}/auth/api-keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ name }),
  })
  if (res.status !== 201) throw new Error(`issueKey failed: ${res.status}`)
  return ((await res.json()) as { key: string }).key
}

interface RestCall {
  method?: string
  key?: string
  body?: unknown
}

/** Drive a REST /api/v1 call over fetch with the tenant's X-API-Key. */
async function rest(path: string, opts: RestCall = {}): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.key !== undefined) headers['x-api-key'] = opts.key
  return fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
}

/** Connect an MCP SDK client to /mcp with the tenant's Bearer token. */
async function connect(token: string): Promise<McpClient> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  const client = new McpClient({ name: 'parity-int-test', version: '0.0.0' })
  await client.connect(transport)
  return client
}

/** The text of a tool result's first content item (the typed-error message). */
function toolText(result: CallToolResult): string {
  return (result.content as Array<{ text?: string }>)[0]?.text ?? ''
}

beforeAll(async () => {
  process.env.BASE_URL = TEST_BASE_URL
  process.env.OAUTH_JWKS = TEST_JWKS
  resetEnvCache()

  emailA = `parity-a-${crypto.randomUUID()}@test.local`
  emailB = `parity-b-${crypto.randomUUID()}@test.local`
  const a = await createUser(emailA, PASSWORD)
  const b = await createUser(emailB, PASSWORD)
  userAId = a.id
  userBId = b.id

  const grantA = await login(emailA, PASSWORD, 1)
  const grantB = await login(emailB, PASSWORD, 1)
  if (!grantA || !grantB) throw new Error('login failed in setup')

  server = createTestApp({ gateway }).listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address')
  baseUrl = `http://127.0.0.1:${address.port}`

  // SAME-TENANT binding: each user gets BOTH transports bound to its own rows.
  keyA = await issueKey(grantA.token, 'parity-a')
  keyB = await issueKey(grantB.token, 'parity-b')
  clientId = await ensureTestClient(ownerPool)
  // Mint FULL-ACCESS tokens (memory:read + memory:write, the helper default) so
  // MCP writes succeed — a read-only token would 'insufficient scope' on remember.
  tokenA = await mintAccessToken(ownerPool, clientId, userAId)
  tokenB = await mintAccessToken(ownerPool, clientId, userBId)
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err === undefined ? resolve() : reject(err)))
  })
  resetEnvCache()
  delete process.env.BASE_URL
  delete process.env.OAUTH_JWKS
  await ownerPool.query('DELETE FROM oauth_tokens WHERE client_id = $1', [clientId])
  await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = $1', [clientId])
  await ownerPool.query('DELETE FROM users WHERE email = ANY($1)', [[emailA, emailB]])
  await closePools()
})

// --- SUCCESS-PAYLOAD parity for the 5 mirrored ops -------------------------

describe('A4 remember parity (REST x-api-key ≡ MCP Bearer, same tenant)', () => {
  it('omitted and null stay unattributed across 1-run and 2->1 transitions while bound and foreign enforce parity', async () => {
    const project = 'explicit-attribution-parity'
    for (const [userId, key, token] of [
      [userAId, keyA, tokenA],
      [userBId, keyB, tokenB],
    ] as const) {
      const runA = crypto.randomUUID()
      const runB = crypto.randomUUID()
      await ownerPool.query(
        `INSERT INTO agent_sessions
         (id, user_id, agent, session_id, source, project, selector, last_seen_at, triage_status, needs_look)
         VALUES
           ($1, $2, 'claude-code', $4, 'startup', $3, '{"kind":"all"}', now() - interval '2 minutes', 'completed', false),
           ($5, $2, 'codex', $6, 'startup', $3, '{"kind":"all"}', now() - interval '2 minutes', 'completed', false)`,
        [runA, userId, project, runA, runB, runB],
      )
      await ownerPool.query('UPDATE agent_sessions SET closed_at = now() WHERE id = $1', [runB])
      const before = await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [runA])

      const restNull = await rest('/api/v1/memories', {
        method: 'POST',
        key,
        body: {
          memoryType: 'note',
          topic: 'null',
          content: `rest-null-${crypto.randomUUID()}`,
          scope: 'work',
          project,
          sessionRunId: null,
        },
      })
      expect(restNull.status).toBe(201)
      const restOmitted = await rest('/api/v1/memories', {
        method: 'POST',
        key,
        body: {
          memoryType: 'commitment',
          topic: 'omitted-commit',
          content: `rest-omit-${crypto.randomUUID()}`,
          scope: 'work',
          project,
        },
      })
      expect(restOmitted.status).toBe(201)
      const restCommitId = ((await restOmitted.json()) as { memory: { id: string } }).memory.id
      expect(
        (
          await rest(`/api/v1/memories/${restCommitId}/resolve`, {
            method: 'POST',
            key,
            body: { status: 'resolved' },
          })
        ).status,
      ).toBe(200)
      const restArchiveNote = await rest('/api/v1/memories', {
        method: 'POST',
        key,
        body: {
          memoryType: 'note',
          topic: 'arch-target',
          content: `rest-arch-${crypto.randomUUID()}`,
          scope: 'work',
          project,
        },
      })
      const archId = ((await restArchiveNote.json()) as { memory: { id: string } }).memory.id
      expect(
        (await rest(`/api/v1/memories/${archId}/archive`, { method: 'POST', key, body: {} }))
          .status,
      ).toBe(200)

      const client = await connect(token)
      try {
        const mcpOmit = await client.callTool({
          name: 'remember',
          arguments: {
            memoryType: 'commitment',
            topic: 'mcp-omit',
            content: `mcp-omit-${crypto.randomUUID()}`,
            scope: 'work',
            project,
          },
        })
        expect(mcpOmit.isError).not.toBe(true)
        const mcpCommitId = (mcpOmit.structuredContent as { memory: { id: string } }).memory.id

        const closedSrc = crypto.randomUUID()
        await ownerPool.query(
          `INSERT INTO agent_sessions (id, user_id, agent, session_id, source, selector, closed_at)
           VALUES ($1, $2, 'codex', $3, 'startup', '{"kind":"all"}', now())`,
          [closedSrc, userId, closedSrc],
        )
        const prop = await ownerPool.query(
          `INSERT INTO resolution_proposals (user_id, memory_id, source, session_run_id, probability)
           VALUES ($1, $2, 'closer', $3, 0.8) RETURNING id`,
          [userId, mcpCommitId, closedSrc],
        )
        const accepted = await client.callTool({
          name: 'review_proposals',
          arguments: { action: 'accept', proposalId: (prop.rows[0] as { id: string }).id },
        })
        expect(accepted.isError).not.toBe(true)

        const afterUnattributed = await ownerPool.query(
          'SELECT * FROM agent_sessions WHERE id = $1',
          [runA],
        )
        expect(afterUnattributed.rows).toEqual(before.rows)

        for (const memId of [restCommitId, mcpCommitId, archId]) {
          const hist = await rest(`/api/v1/memories/${memId}/history`, { key })
          expect(hist.status).toBe(200)
          expect(
            ((await hist.json()) as { createdBySessionRunId: string | null }).createdBySessionRunId,
          ).toBeNull()
        }

        const foreignId = crypto.randomUUID()
        const restForeign = await rest('/api/v1/memories', {
          method: 'POST',
          key,
          body: {
            memoryType: 'note',
            topic: 'foreign',
            content: `rest-foreign-${crypto.randomUUID()}`,
            scope: 'work',
            project,
            sessionRunId: foreignId,
          },
        })
        expect(restForeign.status).toBe(400)
        const mcpForeign = await client.callTool({
          name: 'remember',
          arguments: {
            memoryType: 'note',
            topic: 'foreign',
            content: `mcp-foreign-${crypto.randomUUID()}`,
            scope: 'work',
            project,
            sessionRunId: foreignId,
          },
        })
        expect(mcpForeign.isError).toBe(true)

        const restBound = await rest('/api/v1/memories', {
          method: 'POST',
          key,
          body: {
            memoryType: 'note',
            topic: 'bound-rest',
            content: `rest-bound-${crypto.randomUUID()}`,
            scope: 'work',
            project,
            sessionRunId: runA,
          },
        })
        expect(restBound.status).toBe(201)
        const restBoundId = ((await restBound.json()) as { memory: { id: string } }).memory.id
        const mcpBound = await client.callTool({
          name: 'remember',
          arguments: {
            memoryType: 'note',
            topic: 'bound-mcp',
            content: `mcp-bound-${crypto.randomUUID()}`,
            scope: 'work',
            project,
            sessionRunId: runA,
          },
        })
        expect(mcpBound.isError).not.toBe(true)
        const mcpBoundId = (mcpBound.structuredContent as { memory: { id: string } }).memory.id

        for (const boundId of [restBoundId, mcpBoundId]) {
          const hist = await rest(`/api/v1/memories/${boundId}/history`, { key })
          expect(
            ((await hist.json()) as { createdBySessionRunId: string | null }).createdBySessionRunId,
          ).toBe(runA)
        }
        const afterBound = await ownerPool.query(
          'SELECT last_seen_at FROM agent_sessions WHERE id = $1',
          [runA],
        )
        expect((afterBound.rows[0].last_seen_at as Date).getTime()).toBeGreaterThan(
          (before.rows[0].last_seen_at as Date).getTime(),
        )
      } finally {
        await client.close()
      }
    }
  })

  it('normalizes identically: scope default applied, project null when omitted', async () => {
    const restRes = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'note',
        topic: 'parity',
        content: `remember-rest-${crypto.randomUUID()}`,
      },
    })
    expect(restRes.status).toBe(201)
    const restBody = (await restRes.json()) as {
      memory: { id: string; memoryType: string; topic: string; scope: string; project: null }
    }

    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'remember',
      arguments: {
        memoryType: 'note',
        topic: 'parity',
        content: `remember-mcp-${crypto.randomUUID()}`,
      },
    })
    expect(mcpRes.isError).toBeFalsy()
    const mcpBody = mcpRes.structuredContent as {
      memory: { id: string; memoryType: string; topic: string; scope: string; project: null }
    }
    await client.close()

    // Same memory shape and normalization on BOTH transports: scope DEFAULTED
    // (omitted in input -> same default value), project NULL when omitted, the
    // echoed memoryType/topic preserved. (Ids differ — distinct rows.)
    expect(restBody.memory.memoryType).toBe(mcpBody.memory.memoryType)
    expect(restBody.memory.topic).toBe(mcpBody.memory.topic)
    expect(restBody.memory.scope).toBe(mcpBody.memory.scope)
    expect(restBody.memory.project).toBeNull()
    expect(mcpBody.memory.project).toBeNull()
    expect(restBody.memory.scope).toBe('personal')
  })

  it('writes structured facts and echoes factIds identically on both transports', async () => {
    const facts = [{ subject: 'lift.back_squat', predicate: 'top_set.weight_kg', value: '98' }]
    const restRes = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'fact',
        topic: 'parity-facts',
        content: `facts-rest-${crypto.randomUUID()}`,
        facts,
      },
    })
    expect(restRes.status).toBe(201)
    const restBody = (await restRes.json()) as { factIds: string[] }

    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'remember',
      arguments: {
        memoryType: 'fact',
        topic: 'parity-facts',
        content: `facts-mcp-${crypto.randomUUID()}`,
        facts,
      },
    })
    expect(mcpRes.isError).toBeFalsy()
    const mcpBody = mcpRes.structuredContent as { factIds: string[] }
    await client.close()

    // Both transports accept the same `facts` shape and return the same
    // response key carrying one id per written fact. (Ids differ — distinct rows.)
    expect(restBody.factIds).toHaveLength(facts.length)
    expect(mcpBody.factIds).toHaveLength(facts.length)
    expect(Object.keys(restBody).sort()).toEqual(Object.keys(mcpBody).sort())
  })

  it('surfaces the auto-created commitmentId for a commitment memory on both', async () => {
    const restRes = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'commitment', topic: 'c', content: `commit-rest-${crypto.randomUUID()}` },
    })
    const restBody = (await restRes.json()) as { commitmentId?: string }

    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'remember',
      arguments: {
        memoryType: 'commitment',
        topic: 'c',
        content: `commit-mcp-${crypto.randomUUID()}`,
      },
    })
    const mcpBody = mcpRes.structuredContent as { commitmentId?: string }
    await client.close()

    expect(restBody.commitmentId).toEqual(expect.any(String))
    expect(mcpBody.commitmentId).toEqual(expect.any(String))
  })
})

describe('remember commitment deadline parity (issue #165)', () => {
  const dueAt = '2026-11-30T17:00:00.000Z'
  const commitmentRow = (memoryId: string) =>
    ownerPool.query<{ due_at: Date; owner: string }>(
      'SELECT due_at, owner FROM commitments WHERE memory_id = $1',
      [memoryId],
    )

  it('persists the same explicit dueAt and owner from REST and MCP', async () => {
    const body = { memoryType: 'commitment', topic: 'c', dueAt, owner: 'release-captain' }
    const restRes = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { ...body, content: `due-rest-${crypto.randomUUID()}` },
    })
    expect(restRes.status).toBe(201)
    const restBody = (await restRes.json()) as { memory: { id: string } }

    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'remember',
      arguments: { ...body, content: `due-mcp-${crypto.randomUUID()}` },
    })
    await client.close()
    expect(mcpRes.isError).toBeFalsy()
    const mcpBody = mcpRes.structuredContent as { memory: { id: string } }

    for (const id of [restBody.memory.id, mcpBody.memory.id]) {
      const row = (await commitmentRow(id)).rows[0]
      expect(row?.owner).toBe('release-captain')
      expect(row?.due_at.toISOString()).toBe(dueAt)
    }
  })

  it('rejects a deadline on a non-commitment on both, writing nothing', async () => {
    const restContent = `due-note-rest-${crypto.randomUUID()}`
    const mcpContent = `due-note-mcp-${crypto.randomUUID()}`
    const restRes = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'n', content: restContent, dueAt },
    })
    expect(restRes.status).toBe(400)
    expect(await restRes.json()).toEqual({ error: 'invalid_input' })

    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'remember',
      arguments: { memoryType: 'note', topic: 'n', content: mcpContent, dueAt },
    })
    await client.close()
    expect(mcpRes.isError).toBe(true)

    const written = await ownerPool.query(
      'SELECT count(*)::int AS n FROM memories WHERE content = ANY($1)',
      [[restContent, mcpContent]],
    )
    expect(written.rows[0].n).toBe(0)
  })
})

describe('commitment doneWhen parity (issue #662)', () => {
  const PR = 'https://github.com/B3dmar/3ngram/pull/660'
  const commitmentRow = (memoryId: string) =>
    ownerPool.query<{ done_when: string | null; due_at: Date | null }>(
      'SELECT done_when, due_at FROM commitments WHERE memory_id = $1',
      [memoryId],
    )
  const restRemember = (body: Record<string, unknown>) =>
    rest('/api/v1/memories', { method: 'POST', key: keyA, body })

  it('stores the same doneWhen from REST and MCP, and revise sets dueAt and doneWhen on both', async () => {
    const body = { memoryType: 'commitment', topic: 'c', doneWhen: PR }
    const restRes = await restRemember({ ...body, content: `dw-rest-${crypto.randomUUID()}` })
    expect(restRes.status).toBe(201)
    const restId = ((await restRes.json()) as { memory: { id: string } }).memory.id
    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'remember',
      arguments: { ...body, content: `dw-mcp-${crypto.randomUUID()}` },
    })
    expect(mcpRes.isError).toBeFalsy()
    const mcpId = (mcpRes.structuredContent as { memory: { id: string } }).memory.id
    for (const id of [restId, mcpId]) {
      expect((await commitmentRow(id)).rows[0]?.done_when).toBe(PR)
    }

    // A revise that sets dueAt and points doneWhen at the other commitment.
    const dueAt = '2026-12-30T17:00:00.000Z'
    const successor = (predecessorId: string, target: string) => ({
      memoryType: 'commitment',
      topic: 'c',
      content: `dw-revised-${crypto.randomUUID()}`,
      dueAt,
      doneWhen: target,
      predecessorId,
    })
    const { predecessorId: _restPredecessor, ...restSuccessor } = successor(restId, mcpId)
    const restRevised = await rest(`/api/v1/memories/${restId}/revise`, {
      method: 'POST',
      key: keyA,
      body: restSuccessor,
    })
    expect(restRevised.status).toBe(200)
    const restSuccessorId = ((await restRevised.json()) as { memory: { id: string } }).memory.id
    const mcpRevised = await client.callTool({
      name: 'revise',
      arguments: successor(mcpId, restSuccessorId),
    })
    await client.close()
    expect(mcpRevised.isError).toBeFalsy()
    const mcpSuccessorId = (mcpRevised.structuredContent as { memory: { id: string } }).memory.id
    for (const [id, target] of [
      [restSuccessorId, mcpId],
      [mcpSuccessorId, restSuccessorId],
    ] as const) {
      const row = (await commitmentRow(id)).rows[0]
      expect(row?.done_when).toBe(target)
      expect(row?.due_at?.toISOString()).toBe(dueAt)
    }
  })

  it('reads it back the same over REST and MCP: briefing items, the detail and get_memories', async () => {
    const project = `dw-read-${crypto.randomUUID()}`
    const restRes = await restRemember({
      memoryType: 'commitment',
      topic: 'c',
      project,
      content: `dw-read-${crypto.randomUUID()}`,
      doneWhen: PR,
    })
    const id = ((await restRes.json()) as { memory: { id: string } }).memory.id
    type Item = { memoryId: string; doneWhen?: string | null }
    const briefed = (body: unknown) =>
      (body as { commitments: { items: Item[] } }).commitments.items.find(
        (item) => item.memoryId === id,
      )?.doneWhen

    const restBriefing = await rest(`/api/v1/briefing?kind=project&project=${project}`, {
      key: keyA,
    })
    expect(restBriefing.status).toBe(200)
    expect(briefed(await restBriefing.json())).toBe(PR)
    const restDetail = await rest(`/api/v1/memories/${id}`, { key: keyA })
    expect(((await restDetail.json()) as { doneWhen?: string }).doneWhen).toBe(PR)

    const client = await connect(tokenA)
    const mcpBriefing = await client.callTool({
      name: 'briefing',
      arguments: { selector: { kind: 'project', project } },
    })
    const mcpGet = await client.callTool({ name: 'get_memories', arguments: { ids: [id] } })
    await client.close()
    expect(mcpBriefing.isError).toBeFalsy()
    expect(briefed(mcpBriefing.structuredContent)).toBe(PR)
    expect(mcpGet.isError).toBeFalsy()
    const got = mcpGet.structuredContent as { memories: Array<{ doneWhen?: string | null }> }
    expect(got.memories[0]?.doneWhen).toBe(PR)
  })

  it('reads the pending state the same over REST and MCP: counts and pendingResolution', async () => {
    const project = `dw-pending-${crypto.randomUUID()}`
    const restRes = await restRemember({
      memoryType: 'commitment',
      topic: 'c',
      project,
      content: `dw-pending-${crypto.randomUUID()}`,
      doneWhen: PR,
    })
    const id = ((await restRes.json()) as { memory: { id: string } }).memory.id
    await ownerPool.query(
      "UPDATE commitments SET due_at = now() - interval '2 days' WHERE memory_id = $1",
      [id],
    )
    await ownerPool.query(
      `INSERT INTO resolution_proposals
         (user_id, memory_id, source, evidence_reference, evidence_state, evidence_observed_at)
       VALUES ($1, $2, 'evidence', $3, 'merged', '2026-12-16T09:30:00.000Z')`,
      [userAId, id, PR],
    )

    const restBriefing = await rest(`/api/v1/briefing?kind=project&project=${project}`, {
      key: keyA,
    })
    expect(restBriefing.status).toBe(200)
    const client = await connect(tokenA)
    const mcpBriefing = await client.callTool({
      name: 'briefing',
      arguments: { selector: { kind: 'project', project } },
    })
    await client.close()
    expect(mcpBriefing.isError).toBeFalsy()

    const fromRest = briefingToolOutputV6Schema.parse(await restBriefing.json())
    const fromMcp = briefingToolOutputV6Schema.parse(mcpBriefing.structuredContent)
    expect(fromRest.pendingProposals.resolution).toBeGreaterThanOrEqual(1)
    expect(fromRest.pendingProposals).toEqual(fromMcp.pendingProposals)
    const expected = {
      reference: PR,
      observedState: 'merged',
      observedAt: '2026-12-16T09:30:00.000Z',
    }
    for (const body of [fromRest, fromMcp]) {
      const item = body.overdue?.items.find((entry) => entry.memoryId === id)
      expect(item?.pendingResolution).toEqual(expected)
    }
  })

  it("rejects another tenant's memory id on both, as for a missing one, writing nothing", async () => {
    const foreign = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyB,
      body: { memoryType: 'commitment', topic: 'b', content: `dw-b-${crypto.randomUUID()}` },
    })
    const foreignId = ((await foreign.json()) as { memory: { id: string } }).memory.id
    const missingId = crypto.randomUUID()
    const contents: string[] = []
    const client = await connect(tokenA)
    const restBodies: unknown[] = []
    const mcpTexts: string[] = []
    for (const target of [foreignId, missingId]) {
      const restContent = `dw-foreign-rest-${crypto.randomUUID()}`
      const mcpContent = `dw-foreign-mcp-${crypto.randomUUID()}`
      contents.push(restContent, mcpContent)
      const body = { memoryType: 'commitment', topic: 'c', doneWhen: target }
      const restRes = await restRemember({ ...body, content: restContent })
      expect(restRes.status).toBe(400)
      restBodies.push(await restRes.json())
      const mcpRes = await client.callTool({
        name: 'remember',
        arguments: { ...body, content: mcpContent },
      })
      expect(mcpRes.isError).toBe(true)
      mcpTexts.push(toolText(mcpRes))
    }
    await client.close()
    // The same answer for a foreign id and a missing one: existence never leaks.
    expect(restBodies[0]).toEqual(restBodies[1])
    expect(restBodies[0]).toMatchObject({ error: 'invalid_input' })
    expect(mcpTexts[0]).toBe(mcpTexts[1])
    expect(mcpTexts[0]).toContain('commitment or blocker in this account')
    expect(mcpTexts[0]).not.toContain(foreignId)
    const written = await ownerPool.query(
      'SELECT count(*)::int AS n FROM memories WHERE content = ANY($1)',
      [contents],
    )
    expect(written.rows[0].n).toBe(0)
  })
})

describe('A4 search parity (same tenant, same projection)', () => {
  it.each(['REST', 'MCP'])(
    '%s search leaves an open commitment and its audit unchanged (#322)',
    async (transport) => {
      const content = `open-search-${crypto.randomUUID()}`
      const written = await rest('/api/v1/memories', {
        method: 'POST',
        key: keyA,
        body: { memoryType: 'commitment', topic: 'open search', content },
      })
      expect(written.status).toBe(201)
      const { memory } = (await written.json()) as { memory: { id: string } }
      const readState = async () => ({
        commitments: (
          await ownerPool.query(
            'SELECT status, resolved_at FROM commitments WHERE user_id = $1 AND memory_id = $2',
            [userAId, memory.id],
          )
        ).rows,
        events: (
          await ownerPool.query(
            'SELECT id, event_kind, payload FROM memory_events WHERE user_id = $1 AND memory_id = $2 ORDER BY id',
            [userAId, memory.id],
          )
        ).rows,
      })
      const before = await readState()
      expect(before.commitments).toEqual([{ status: 'open', resolved_at: null }])
      expect(before.events.length).toBeGreaterThan(0)
      let result: { hits: Array<{ id: string; commitmentStatus?: string }> }
      if (transport === 'REST') {
        const response = await rest('/api/v1/search', {
          method: 'POST',
          key: keyA,
          body: { query: content },
        })
        expect(response.status).toBe(200)
        result = (await response.json()) as typeof result
      } else {
        const client = await connect(tokenA)
        try {
          const response = await client.callTool({ name: 'search', arguments: { query: content } })
          expect(response.isError).toBeFalsy()
          result = response.structuredContent as typeof result
        } finally {
          await client.close()
        }
      }
      expect(result.hits).toContainEqual(
        expect.objectContaining({ id: memory.id, commitmentStatus: 'open' }),
      )
      expect(await readState()).toEqual(before)
    },
  )

  it('projects identical hit shape {id,memoryType,topic,content,score} with count===hits.length', async () => {
    // Write the SAME content over each transport, then search for each over the
    // OTHER projection path: the hit shape and the count invariant must match.
    const tag = crypto.randomUUID()
    const content = `search-parity-${tag}`
    await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'search', content },
    })

    const restRes = await rest('/api/v1/search', {
      method: 'POST',
      key: keyA,
      body: { query: content },
    })
    expect(restRes.status).toBe(200)
    const restBody = (await restRes.json()) as {
      count: number
      hits: Array<{ id: string; memoryType: string; topic: string; content: string; score: number }>
    }

    const client = await connect(tokenA)
    const mcpRes = await client.callTool({ name: 'search', arguments: { query: content } })
    const mcpBody = mcpRes.structuredContent as {
      count: number
      hits: Array<{ id: string; memoryType: string; topic: string; content: string; score: number }>
    }
    await client.close()

    // count-consistency invariant on BOTH (docs/concepts/mcp-design.mdx): count === hits.length.
    expect(restBody.count).toBe(restBody.hits.length)
    expect(mcpBody.count).toBe(mcpBody.hits.length)
    // Both find the SAME row, identically projected (same field set, same id).
    const restHit = restBody.hits.find((h) => h.content === content)
    const mcpHit = mcpBody.hits.find((h) => h.content === content)
    expect(restHit).toBeDefined()
    expect(mcpHit).toBeDefined()
    expect(restHit?.id).toBe(mcpHit?.id)
    expect(Object.keys(restHit ?? {}).sort()).toEqual([
      'content',
      'contentLength',
      'id',
      'memoryType',
      'project',
      'scope',
      'score',
      'superseded',
      'topic',
      'truncated',
    ])
    expect(Object.keys(mcpHit ?? {}).sort()).toEqual([
      'content',
      'contentLength',
      'id',
      'memoryType',
      'project',
      'scope',
      'score',
      'superseded',
      'topic',
      'truncated',
    ])
  })

  it('returns a >2,000-char memory as the SAME bounded excerpt on both transports (#238)', async () => {
    // The defect: stored content can exceed any write-time cap via the IMPORT
    // path (the migration landed rows up to ~245K), and an over-cap hit
    // made the MCP output schema reject the WHOLE search result while REST
    // returned the full blob — a transport DIVERGENCE. Core read-path
    // excerpting (packages/core/src/read/excerpt.ts) is the single fix; this
    // test seeds an import-scale row DIRECTLY (the remember path caps at
    // 2,000, exactly like the real corpus arrived) and proves both transports
    // return the SAME bounded excerpt.
    const tag = crypto.randomUUID()
    const stored = `excerpt-parity-${tag} ${'long memory body '.repeat(700)}`.trim()
    expect(stored.length).toBeGreaterThan(2000)
    await ownerPool.query(
      `INSERT INTO memories (user_id, memory_type, topic, content, content_hash, scope)
       VALUES ($1, 'note', 'excerpt parity', $2, $3, 'work')`,
      [userAId, stored, `e2e-excerpt-${tag}`],
    )

    interface ExcerptHit {
      content: string
      contentLength: number
      truncated: boolean
    }
    const restRes = await rest('/api/v1/search', {
      method: 'POST',
      key: keyA,
      // limit 25 (the ceiling): the seeded row has no embedding (direct insert,
      // like the import path), so it scores on the FTS leg only — keep the
      // window wide so vector-scored neighbours cannot crowd it out.
      body: { query: `excerpt-parity-${tag}`, limit: 25 },
    })
    expect(restRes.status).toBe(200)
    const restBody = (await restRes.json()) as { hits: Array<ExcerptHit & { id: string }> }

    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'search',
      arguments: { query: `excerpt-parity-${tag}`, limit: 25 },
    })
    await client.close()
    // The whole point: the long row must NOT fail MCP output validation.
    expect(mcpRes.isError).toBeFalsy()
    const mcpBody = mcpRes.structuredContent as { hits: Array<ExcerptHit & { id: string }> }

    const restHit = restBody.hits.find((h) => h.content.includes(tag))
    const mcpHit = mcpBody.hits.find((h) => h.content.includes(tag))
    expect(restHit).toBeDefined()
    expect(mcpHit).toBeDefined()
    for (const hit of [restHit as ExcerptHit, mcpHit as ExcerptHit]) {
      expect(hit.content.length).toBe(MAX_EXCERPT_LENGTH)
      expect(hit.content.endsWith(EXCERPT_MARKER)).toBe(true)
      expect(hit.contentLength).toBe(stored.length)
      expect(hit.truncated).toBe(true)
    }
    // PARITY: REST (no output parse — core excerpting bounds it) byte-equals
    // the MCP hit the output schema validated.
    expect(restHit).toEqual(mcpHit)
  })

  it('labels filing + commitment lifecycle identically on REST and MCP (#319)', async () => {
    // A resolved commitment stays a valid hit — labelled, never hidden — and
    // reads the same over REST, MCP full/compact, and MCP chronological.
    const tag = `lifecycle-${crypto.randomUUID()}`
    const project = `p-${tag}`
    const written = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'commitment', topic: 'lc', content: tag, scope: 'work', project },
    })
    const memId = ((await written.json()) as { memory: { id: string } }).memory.id
    const resolved = await rest(`/api/v1/memories/${memId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'resolved' },
    })
    expect(resolved.status).toBe(200)

    type Hit = { id: string; scope?: string; project?: string | null; commitmentStatus?: string }
    const restRes = await rest('/api/v1/search', {
      method: 'POST',
      key: keyA,
      body: { query: tag },
    })
    const restHit = ((await restRes.json()) as { hits: Hit[] }).hits.find((h) => h.id === memId)
    const client = await connect(tokenA)
    const hitOf = async (args: Record<string, unknown>) => {
      const res = await client.callTool({ name: 'search', arguments: args })
      expect(res.isError).toBeFalsy()
      return (res.structuredContent as { hits: Hit[] }).hits.find((h) => h.id === memId)
    }
    const full = await hitOf({ query: tag })
    const compact = await hitOf({ query: tag, projection: 'compact' })
    const chrono = await hitOf({ order: 'chronological', project, projection: 'compact' })
    await client.close()

    const label = { scope: 'work', project, commitmentStatus: 'resolved' }
    expect(restHit).toMatchObject(label)
    expect(restHit).toEqual(full)
    expect(compact).toMatchObject(label)
    expect(chrono).toMatchObject(label)

    // Tenant isolation: B's search over the same text never sees A's labelled row.
    const otherRes = await rest('/api/v1/search', {
      method: 'POST',
      key: keyB,
      body: { query: tag },
    })
    expect(((await otherRes.json()) as { hits: Hit[] }).hits.map((h) => h.id)).not.toContain(memId)
  })
})

describe('search filter parity: memoryTypes and recorded_at range (#146)', () => {
  const tag = `v2filters-${crypto.randomUUID()}`
  const project = `p-${tag}`
  const ids = new Map<string, string>()

  beforeAll(async () => {
    // Direct inserts control recorded_at; without embeddings these match on FTS.
    for (const [name, type, recordedAt] of [
      ['early', 'decision', '2026-01-01T00:00:00.000Z'],
      ['middle', 'fact', '2026-02-01T00:00:00.000Z'],
      ['late', 'note', '2026-03-01T00:00:00.000Z'],
    ] as const) {
      const row = await ownerPool.query(
        `INSERT INTO memories (user_id, memory_type, topic, content, content_hash, scope, project, recorded_at)
         VALUES ($1, $2, $3, $3, $4, 'work', $5, $6) RETURNING id`,
        [userAId, type, tag, `${tag}-${name}`, project, recordedAt],
      )
      ids.set(name, (row.rows[0] as { id: string }).id)
    }
  })

  const restIds = async (key: string, filters: Record<string, unknown>) => {
    const res = await rest('/api/v1/search', {
      method: 'POST',
      key,
      body: { query: tag, limit: 25, project, ...filters },
    })
    expect(res.status).toBe(200)
    return ((await res.json()) as { hits: Array<{ id: string }> }).hits.map((h) => h.id).sort()
  }

  it.each([
    [{ memoryTypes: ['decision', 'fact'] }, ['early', 'middle']],
    [{ recordedAfter: '2026-02-01T00:00:00.000Z' }, ['middle', 'late']],
    [{ recordedBefore: '2026-02-01T00:00:00.000Z' }, ['early', 'middle']],
    [
      {
        scope: 'work',
        memoryTypes: ['fact', 'note'],
        recordedAfter: '2026-01-01T00:00:00.000Z',
        recordedBefore: '2026-02-01T00:00:00.000Z',
      },
      ['middle'],
    ],
  ])('REST returns the same rows as MCP for %j', async (filters, names) => {
    const expected = names.map((name) => ids.get(name)).sort()
    expect(await restIds(keyA, filters)).toEqual(expected)
    const client = await connect(tokenA)
    const res = await client.callTool({
      name: 'search',
      arguments: { query: tag, limit: 25, project, ...filters },
    })
    await client.close()
    const hits = (res.structuredContent as { hits: Array<{ id: string }> }).hits
    expect(hits.map((h) => h.id).sort()).toEqual(expected)
    // Same filters, other tenant: nothing of A's.
    expect(await restIds(keyB, filters)).toEqual([])
  })

  it('rejects an inverted range on both transports', async () => {
    const bounds = {
      recordedAfter: '2026-03-01T00:00:00Z',
      recordedBefore: '2026-01-01T00:00:00Z',
    }
    const res = await rest('/api/v1/search', {
      method: 'POST',
      key: keyA,
      body: { query: tag, ...bounds },
    })
    expect(res.status).toBe(400)
    const client = await connect(tokenA)
    const mcp = await client.callTool({ name: 'search', arguments: { query: tag, ...bounds } })
    await client.close()
    expect(mcp.isError).toBe(true)
  })
})

describe('A4 get_facts parity (projection + bi-temporal as_of)', () => {
  it('projects identical fact shape and time-travels identically over both transports', async () => {
    // Seed ONE supersession chain under tenant A (owner connection), then read it
    // over REST (querystring asOf) and MCP (nested asOf). The mirrors must agree
    // on the projection {id,subject,predicate,value,confidence,validFrom,validTo}
    // AND on the bi-temporal answer (validAt time-travel + asKnownAt).
    const subject = `employee:${crypto.randomUUID()}`
    const mem = await ownerPool.query<{ id: string }>(
      `INSERT INTO memories (user_id, memory_type, topic, content, content_hash)
       VALUES ($1, 'fact', 'parity-asof', 'parity-asof', $2) RETURNING id`,
      [userAId, `parity-asof-${subject}`],
    )
    const memoryId = mem.rows[0]?.id as string
    const seed = (value: string, validFrom: string, validTo: string | null, recordedAt: string) =>
      ownerPool.query(
        `INSERT INTO facts (user_id, memory_id, subject, predicate, value,
                            valid_from, valid_to, recorded_at)
         VALUES ($1, $2, $3, 'role', $4, $5::timestamptz, $6::timestamptz, $7::timestamptz)`,
        [userAId, memoryId, subject, value, validFrom, validTo, recordedAt],
      )
    await seed(
      'engineer',
      '2020-01-01T00:00:00.000Z',
      '2021-01-01T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
    )
    await seed(
      'lead',
      '2021-01-01T00:00:00.000Z',
      '2022-01-01T00:00:00.000Z',
      '2021-01-01T00:00:00.000Z',
    )
    await seed('manager', '2022-01-01T00:00:00.000Z', null, '2022-01-01T00:00:00.000Z')

    const enc = encodeURIComponent(subject)
    const client = await connect(tokenA)

    // current (live) generation: only the manager row.
    const restLive = (await (
      await rest(`/api/v1/facts?subject=${enc}&predicate=role`, { key: keyA })
    ).json()) as {
      facts: Array<{
        id: string
        subject: string
        predicate: string
        value: string
        confidence: number
        validFrom: string
        validTo: string | null
      }>
    }
    const mcpLive = (
      await client.callTool({ name: 'get_facts', arguments: { subject, predicate: 'role' } })
    ).structuredContent as {
      facts: Array<{
        id: string
        subject: string
        predicate: string
        value: string
        confidence: number
        validFrom: string
        validTo: string | null
        recordedAt: string
      }>
    }
    expect(restLive.facts.map((f) => f.value)).toEqual(['manager'])
    expect(mcpLive.facts.map((f) => f.value)).toEqual(['manager'])
    // Identical projection field set on the live row, on BOTH transports.
    // recordedAt (output-only strict widening for time-series consumers)
    // rides both — see factSchema, packages/schema/src/mcp.ts.
    const expectedKeys = [
      'basis',
      'confidence',
      'id',
      'memoryId',
      'predicate',
      'recordedAt',
      'subject',
      'validFrom',
      'validTo',
      'value',
    ]
    expect(Object.keys(restLive.facts[0] ?? {}).sort()).toEqual(expectedKeys)
    expect(Object.keys(mcpLive.facts[0] ?? {}).sort()).toEqual(expectedKeys)
    // Rows written without a basis read back as unknown, under their own memory.
    expect(restLive).toEqual(mcpLive)
    expect(mcpLive.facts[0]).toMatchObject({ basis: null, memoryId })

    // validAt mid-2021 -> the "lead" generation true then, not the live row.
    const restPit = (await (
      await rest(`/api/v1/facts?subject=${enc}&predicate=role&validAt=2021-06-01T00:00:00.000Z`, {
        key: keyA,
      })
    ).json()) as { facts: Array<{ value: string }> }
    const mcpPit = (
      await client.callTool({
        name: 'get_facts',
        arguments: { subject, predicate: 'role', asOf: { validAt: '2021-06-01T00:00:00.000Z' } },
      })
    ).structuredContent as { facts: Array<{ value: string }> }
    expect(restPit.facts.map((f) => f.value)).toEqual(['lead'])
    expect(mcpPit.facts.map((f) => f.value)).toEqual(['lead'])

    // asKnownAt before the manager row was recorded -> transaction-time view.
    const restTt = (await (
      await rest(
        `/api/v1/facts?subject=${enc}&predicate=role&validAt=2021-06-01T00:00:00.000Z&asKnownAt=2021-06-01T00:00:00.000Z`,
        { key: keyA },
      )
    ).json()) as { facts: Array<{ value: string }> }
    const mcpTt = (
      await client.callTool({
        name: 'get_facts',
        arguments: {
          subject,
          predicate: 'role',
          asOf: { validAt: '2021-06-01T00:00:00.000Z', asKnownAt: '2021-06-01T00:00:00.000Z' },
        },
      })
    ).structuredContent as { facts: Array<{ value: string }> }
    expect(restTt.facts.map((f) => f.value)).toEqual(['lead'])
    expect(mcpTt.facts.map((f) => f.value)).toEqual(['lead'])
    expect(restPit).toEqual(mcpPit)
    expect(restTt).toEqual(mcpTt)
    expect(mcpTt.facts[0]).toMatchObject({ basis: null, memoryId })
    await client.close()
  })

  it('returns a declared basis and a memoryId that opens its memory, in range mode too', async () => {
    const subject = `employee:${crypto.randomUUID()}`
    const written = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'fact',
        topic: 'parity-basis',
        content: subject,
        facts: [{ subject, predicate: 'role', value: 'manager', basis: 'stated' }],
      },
    })
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id
    const client = await connect(tokenA)
    const range = { from: '2000-01-01T00:00:00.000Z' }

    const restRange = await (
      await rest(`/api/v1/facts?subject=${encodeURIComponent(subject)}&from=${range.from}`, {
        key: keyA,
      })
    ).json()
    const mcpRange = await client.callTool({ name: 'get_facts', arguments: { subject, range } })
    expect(mcpRange.structuredContent).toEqual(restRange)
    expect(restRange).toMatchObject({ facts: [{ basis: 'stated', memoryId }], count: 1 })

    const opened = await client.callTool({ name: 'get_memories', arguments: { ids: [memoryId] } })
    expect(opened.structuredContent).toMatchObject({ memories: [{ id: memoryId }] })
    await client.close()
  })
})

describe('A4 revise parity (successor semantics)', () => {
  it('mints a distinct successor id and echoes the normalized successor on both', async () => {
    const restPred = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'decision',
        topic: 'r',
        content: `revise-rest-${crypto.randomUUID()} v1`,
      },
    })
    const restPredId = ((await restPred.json()) as { memory: { id: string } }).memory.id
    const restRevised = await rest(`/api/v1/memories/${restPredId}/revise`, {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'decision',
        topic: 'r',
        content: `revise-rest-${crypto.randomUUID()} v2`,
        edgeIntent: 'supersedes',
      },
    })
    expect(restRevised.status).toBe(200)
    const restSucc = (await restRevised.json()) as {
      memory: { id: string; project: null }
    }
    expect(restSucc.memory.id).not.toBe(restPredId)
    expect(restSucc.memory.project).toBeNull()

    const client = await connect(tokenA)
    const mcpPred = await client.callTool({
      name: 'remember',
      arguments: {
        memoryType: 'decision',
        topic: 'r',
        content: `revise-mcp-${crypto.randomUUID()} v1`,
      },
    })
    const mcpPredId = (mcpPred.structuredContent as { memory: { id: string } }).memory.id
    const mcpRevised = await client.callTool({
      name: 'revise',
      arguments: {
        memoryType: 'decision',
        topic: 'r',
        content: `revise-mcp-${crypto.randomUUID()} v2`,
        predecessorId: mcpPredId,
        edgeIntent: 'supersedes',
      },
    })
    expect(mcpRevised.isError).toBeFalsy()
    const mcpSucc = mcpRevised.structuredContent as { memory: { id: string; project: null } }
    await client.close()

    expect(mcpSucc.memory.id).not.toBe(mcpPredId)
    expect(mcpSucc.memory.project).toBeNull()
  })
})

/** Write one memory for a tenant over REST and return its id. */
async function restRemember(key: string, memoryType: string, label: string): Promise<string> {
  const res = await rest('/api/v1/memories', {
    method: 'POST',
    key,
    body: { memoryType, topic: 'disposition', content: `${label}-${crypto.randomUUID()}` },
  })
  return ((await res.json()) as { memory: { id: string } }).memory.id
}

/**
 * `remember` acks before its embedding lands: the background write sets
 * `embedding` and `updated_at = now()` (memory-embedding.ts). A test that
 * snapshots `updated_at` right after remembering can see it move between two
 * reads (#631). Wait until each memory's embed attempt has settled, with the
 * vector stored or an `embed_failed` event recorded, so nothing is in flight.
 */
async function waitForEmbedSettled(ids: string[], timeoutMs = 10_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const pending = await ownerPool.query(
      `SELECT count(*)::int AS n FROM memories m
        WHERE m.id = ANY($1::uuid[]) AND m.embedding IS NULL
          AND NOT EXISTS (SELECT 1 FROM memory_events e
                           WHERE e.memory_id = m.id AND e.event_kind = 'embed_failed')`,
      [ids],
    )
    if ((pending.rows[0] as { n: number }).n === 0) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('waitForEmbedSettled: embedding still pending before timeout')
}

describe('revise archive disposition parity (issue #217)', () => {
  it('same per-id outcomes over REST (URL id) and MCP (memoryIds), audited per transport', async () => {
    const restId = await restRemember(keyA, 'decision', 'archive-rest')
    const mcpId = await restRemember(keyA, 'decision', 'archive-mcp')
    const blockerId = await restRemember(keyA, 'blocker', 'archive-blocker')
    const foreignId = await restRemember(keyB, 'decision', 'archive-foreign')

    const restArchive = (id: string, key = keyA) =>
      rest(`/api/v1/memories/${id}/revise`, { method: 'POST', key, body: { kind: 'archive' } })
    const client = await connect(tokenA)
    const mcpArchive = async (memoryIds: string[]) => {
      const res = await client.callTool({
        name: 'revise',
        arguments: { kind: 'archive', memoryIds },
      })
      expect(res.isError).toBeFalsy()
      return res.structuredContent
    }

    const restFirst = await restArchive(restId)
    expect(restFirst.status).toBe(200)
    expect(await restFirst.json()).toEqual({
      kind: 'archive',
      outcomes: [{ memoryId: restId, outcome: 'archived' }],
    })
    expect(await mcpArchive([mcpId, blockerId, foreignId])).toEqual({
      kind: 'archive',
      outcomes: [
        { memoryId: mcpId, outcome: 'archived' },
        { memoryId: blockerId, outcome: 'rejected', reason: 'blocker' },
        { memoryId: foreignId, outcome: 'rejected', reason: 'not_found' },
      ],
    })

    // The repeat is idempotent on both; a rejection is a 200 outcome, never a 404.
    expect(await (await restArchive(mcpId)).json()).toEqual({
      kind: 'archive',
      outcomes: [{ memoryId: mcpId, outcome: 'already_archived' }],
    })
    expect(await mcpArchive([restId])).toEqual({
      kind: 'archive',
      outcomes: [{ memoryId: restId, outcome: 'already_archived' }],
    })
    const restBlocker = await restArchive(blockerId)
    expect(restBlocker.status).toBe(200)
    expect(await restBlocker.json()).toEqual({
      kind: 'archive',
      outcomes: [{ memoryId: blockerId, outcome: 'rejected', reason: 'blocker' }],
    })
    // Tenant B over REST: A's row is not_found (RLS), as A's view of B's row was.
    expect(await (await restArchive(restId, keyB)).json()).toEqual({
      kind: 'archive',
      outcomes: [{ memoryId: restId, outcome: 'rejected', reason: 'not_found' }],
    })
    await client.close()

    const events = await ownerPool.query(
      "SELECT memory_id, actor_kind, payload FROM memory_events WHERE memory_id = ANY($1::uuid[]) AND event_kind = 'archive' ORDER BY id",
      [[restId, mcpId, blockerId, foreignId]],
    )
    expect(events.rows).toEqual([
      { memory_id: restId, actor_kind: 'user_api', payload: { disposition: 'archive' } },
      { memory_id: mcpId, actor_kind: 'user_mcp', payload: { disposition: 'archive' } },
    ])
  })

  it('REST: the URL wins over a body predecessorId or memoryIds, and a malformed kind is 400', async () => {
    const id = await restRemember(keyA, 'fact', 'archive-url-wins')
    const other = await restRemember(keyA, 'fact', 'archive-not-targeted')
    const res = await rest(`/api/v1/memories/${id}/revise`, {
      method: 'POST',
      key: keyA,
      body: { kind: 'archive', predecessorId: other, memoryIds: [other] },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      kind: 'archive',
      outcomes: [{ memoryId: id, outcome: 'archived' }],
    })
    const untouched = await ownerPool.query('SELECT status FROM memories WHERE id = $1', [other])
    expect(untouched.rows[0]?.status).toBe('active')

    const bad = await rest(`/api/v1/memories/${id}/revise`, {
      method: 'POST',
      key: keyA,
      body: { kind: 'archive', reason: 'free text is not part of the contract' },
    })
    expect(bad.status).toBe(400)
  })
})

describe('revise reaffirm disposition parity (issue #218)', () => {
  it('same outcomes over REST and MCP; the review stamp rides the export, nothing else moves', async () => {
    const restId = await restRemember(keyA, 'fact', 'reaffirm-rest')
    const mcpId = await restRemember(keyA, 'decision', 'reaffirm-mcp')
    const archivedId = await restRemember(keyA, 'fact', 'reaffirm-archived')
    await rest(`/api/v1/memories/${archivedId}/revise`, {
      method: 'POST',
      key: keyA,
      body: { kind: 'archive' },
    })
    await waitForEmbedSettled([restId, mcpId])
    const before = await ownerPool.query(
      'SELECT id, content, status, updated_at, recorded_at, valid_from, valid_to FROM memories WHERE id = ANY($1::uuid[]) ORDER BY id',
      [[restId, mcpId]],
    )

    const restRes = await rest(`/api/v1/memories/${restId}/revise`, {
      method: 'POST',
      key: keyA,
      body: { kind: 'reaffirm' },
    })
    expect(restRes.status).toBe(200)
    expect(await restRes.json()).toEqual({
      kind: 'reaffirm',
      outcomes: [{ memoryId: restId, outcome: 'reaffirmed' }],
    })
    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'revise',
      arguments: { kind: 'reaffirm', memoryIds: [mcpId, archivedId] },
    })
    await client.close()
    expect(mcpRes.isError).toBeFalsy()
    expect(mcpRes.structuredContent).toEqual({
      kind: 'reaffirm',
      outcomes: [
        { memoryId: mcpId, outcome: 'reaffirmed' },
        { memoryId: archivedId, outcome: 'rejected', reason: 'archived' },
      ],
    })

    const after = await ownerPool.query(
      'SELECT id, content, status, updated_at, recorded_at, valid_from, valid_to FROM memories WHERE id = ANY($1::uuid[]) ORDER BY id',
      [[restId, mcpId]],
    )
    expect(after.rows).toEqual(before.rows)
    const events = await ownerPool.query(
      "SELECT memory_id, actor_kind, payload FROM memory_events WHERE memory_id = ANY($1::uuid[]) AND event_kind = 'reaffirm' ORDER BY id",
      [[restId, mcpId, archivedId]],
    )
    expect(events.rows).toEqual([
      { memory_id: restId, actor_kind: 'user_api', payload: { disposition: 'reaffirm' } },
      { memory_id: mcpId, actor_kind: 'user_mcp', payload: { disposition: 'reaffirm' } },
    ])

    const exported = (await (await rest('/api/v1/export', { key: keyA })).json()) as {
      memories: Array<{ id: string; lastReviewedAt: string | null }>
    }
    const stamp = (id: string) => exported.memories.find((m) => m.id === id)?.lastReviewedAt
    expect(stamp(restId)).toEqual(expect.any(String))
    expect(stamp(mcpId)).toEqual(expect.any(String))
    expect(stamp(archivedId)).toBeNull()
  })
})

describe('A4 resolve parity (FSM status output)', () => {
  it('returns {commitmentId,status} with identical FSM transitions on both', async () => {
    // REST: remember a commitment, resolve it, then unresolve back to open.
    const restWritten = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'commitment',
        topic: 'fsm',
        content: `resolve-rest-${crypto.randomUUID()}`,
      },
    })
    const restMemId = ((await restWritten.json()) as { memory: { id: string } }).memory.id
    const restResolved = await rest(`/api/v1/memories/${restMemId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'resolved' },
    })
    expect(restResolved.status).toBe(200)
    const restOut = (await restResolved.json()) as { commitmentId: string; status: string }
    expect(restOut.commitmentId).toEqual(expect.any(String))
    expect(restOut.status).toBe('resolved')

    // MCP: same sequence over the tool.
    const client = await connect(tokenA)
    const mcpWritten = await client.callTool({
      name: 'remember',
      arguments: {
        memoryType: 'commitment',
        topic: 'fsm',
        content: `resolve-mcp-${crypto.randomUUID()}`,
      },
    })
    const mcpMemId = (mcpWritten.structuredContent as { memory: { id: string } }).memory.id
    const mcpResolved = await client.callTool({
      name: 'resolve',
      arguments: { memoryId: mcpMemId, status: 'resolved' },
    })
    expect(mcpResolved.isError).toBeFalsy()
    const mcpOut = mcpResolved.structuredContent as { commitmentId: string; status: string }
    await client.close()

    // Same FSM output shape + value on both transports.
    expect(mcpOut.commitmentId).toEqual(expect.any(String))
    expect(mcpOut.status).toBe(restOut.status)
  })
})

// --- RESOLVE REASON parity (issue #234) -------------------------------------

describe('resolve reason parity (#234): REST ≡ MCP, read back via history, never logged', () => {
  // Capture EVERY structured line the process-global log() emits while the
  // resolves below run (the oauth-token-outcome-log precedent): hard rule 6
  // says the reason is content, so no line may carry its text — only lengths.
  const lines: string[] = []
  beforeAll(() => {
    setLogDestination({ write: (chunk: string) => void lines.push(chunk) })
  })
  afterAll(() => {
    setLogDestination()
  })

  async function remember(client: McpClient, memoryType: string): Promise<string> {
    const written = await client.callTool({
      name: 'remember',
      arguments: { memoryType, topic: 'reason', content: `reason-${crypto.randomUUID()}` },
    })
    return (written.structuredContent as { memory: { id: string } }).memory.id
  }

  async function lastReason(memoryId: string): Promise<string | null> {
    const res = await rest(`/api/v1/memories/${memoryId}/history`, { key: keyA })
    expect(res.status).toBe(200)
    return ((await res.json()) as { lastResolutionReason: string | null }).lastResolutionReason
  }

  it('stores the same trimmed reason from either transport and rejects it identically', async () => {
    const restSecret = `rest-reason-${crypto.randomUUID()}`
    const mcpSecret = `mcp-reason-${crypto.randomUUID()}`
    const blockerSecret = `blocker-reason-${crypto.randomUUID()}`
    const client = await connect(tokenA)
    const restMemId = await remember(client, 'commitment')
    const mcpMemId = await remember(client, 'commitment')
    const blockerId = await remember(client, 'blocker')

    // Success on both transports.
    const restRes = await rest(`/api/v1/memories/${restMemId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'resolved', reason: ` ${restSecret} ` },
    })
    expect(restRes.status).toBe(200)
    const mcpRes = await client.callTool({
      name: 'resolve',
      arguments: { memoryId: mcpMemId, status: 'resolved', reason: ` ${mcpSecret} ` },
    })
    expect(mcpRes.isError).toBeFalsy()
    expect((mcpRes.structuredContent as { status: string }).status).toBe(
      ((await restRes.json()) as { status: string }).status,
    )
    expect(await lastReason(restMemId)).toBe(restSecret)
    expect(await lastReason(mcpMemId)).toBe(mcpSecret)

    // A blocker cannot carry a reason: invalid input on both, nothing archived.
    const restBlocker = await rest(`/api/v1/memories/${blockerId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'resolved', reason: blockerSecret },
    })
    expect(restBlocker.status).toBe(400)
    expect(((await restBlocker.json()) as { error: string }).error).toBe('invalid_input')
    const mcpBlocker = await client.callTool({
      name: 'resolve',
      arguments: { memoryId: blockerId, status: 'resolved', reason: blockerSecret },
    })
    expect(mcpBlocker.isError).toBe(true)
    expect(toolText(mcpBlocker)).toContain('invalid input')
    expect(toolText(mcpBlocker)).not.toContain(blockerSecret)

    // Oversize on both: the shared schema bound.
    const oversize = `${restSecret}${'x'.repeat(500)}`
    const restBig = await rest(`/api/v1/memories/${restMemId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'open', reason: oversize },
    })
    expect(restBig.status).toBe(400)
    const mcpBig = await client.callTool({
      name: 'resolve',
      arguments: { memoryId: mcpMemId, status: 'open', reason: oversize },
    })
    expect(mcpBig.isError).toBe(true)

    // Cross-tenant: B's resolve of A's commitment is not_found on both.
    const restForeign = await rest(`/api/v1/memories/${restMemId}/resolve`, {
      method: 'POST',
      key: keyB,
      body: { status: 'open', reason: restSecret },
    })
    expect(restForeign.status).toBe(404)
    await client.close()
    const clientB = await connect(tokenB)
    const mcpForeign = await clientB.callTool({
      name: 'resolve',
      arguments: { memoryId: mcpMemId, status: 'open', reason: mcpSecret },
    })
    await clientB.close()
    expect(mcpForeign.isError).toBe(true)
    expect(toolText(mcpForeign)).toContain('not_found')
    // None of the failures moved or rewrote A's stored reasons.
    expect(await lastReason(restMemId)).toBe(restSecret)
    expect(await lastReason(mcpMemId)).toBe(mcpSecret)

    // The capture saw the failure paths (so it is live) ...
    const captured = lines.join('')
    expect(captured).toContain('resolve reason rejected for a blocker')
    // ... and no line, success or failure, carries any reason text.
    for (const secret of [restSecret, mcpSecret, blockerSecret]) {
      expect(captured).not.toContain(secret)
    }
  })
})

// --- ERROR-TAXONOMY parity --------------------------------------------------

const tenantRows = async (memoryId: string) => ({
  memory: (await ownerPool.query('SELECT status, valid_to FROM memories WHERE id = $1', [memoryId]))
    .rows,
  commitment: (
    await ownerPool.query('SELECT status, updated_at FROM commitments WHERE memory_id = $1', [
      memoryId,
    ])
  ).rows,
  events: (await ownerPool.query('SELECT id FROM memory_events WHERE memory_id = $1', [memoryId]))
    .rows,
})

describe('A4 error-taxonomy parity (shared reason-code contract)', () => {
  it('not_found: REST 404 ≡ MCP isError not_found (unknown predecessor)', async () => {
    const ghost = crypto.randomUUID()
    const restRes = await rest(`/api/v1/memories/${ghost}/revise`, {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'note',
        topic: 'x',
        content: `ghost-rest-${crypto.randomUUID()}`,
        edgeIntent: 'supersedes',
      },
    })
    expect(restRes.status).toBe(404)
    expect(await restRes.json()).toEqual({ error: 'not_found' })

    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'revise',
      arguments: {
        memoryType: 'note',
        topic: 'x',
        content: `ghost-mcp-${crypto.randomUUID()}`,
        predecessorId: crypto.randomUUID(),
        edgeIntent: 'supersedes',
      },
    })
    await client.close()
    expect(mcpRes.isError).toBe(true)
    expect(toolText(mcpRes)).toContain('not_found')
  })

  it('invalid_transition: REST 409 ≡ MCP isError invalid_transition (resolved -> expired)', async () => {
    // REST path.
    const restWritten = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'commitment', topic: 't', content: `tr-rest-${crypto.randomUUID()}` },
    })
    const restMemId = ((await restWritten.json()) as { memory: { id: string } }).memory.id
    await rest(`/api/v1/memories/${restMemId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'resolved' },
    })
    const restIllegal = await rest(`/api/v1/memories/${restMemId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'expired' },
    })
    expect(restIllegal.status).toBe(409)
    expect(await restIllegal.json()).toEqual({ error: 'invalid_transition' })

    // MCP path.
    const client = await connect(tokenA)
    const mcpWritten = await client.callTool({
      name: 'remember',
      arguments: { memoryType: 'commitment', topic: 't', content: `tr-mcp-${crypto.randomUUID()}` },
    })
    const mcpMemId = (mcpWritten.structuredContent as { memory: { id: string } }).memory.id
    await client.callTool({
      name: 'resolve',
      arguments: { memoryId: mcpMemId, status: 'resolved' },
    })
    const mcpIllegal = await client.callTool({
      name: 'resolve',
      arguments: { memoryId: mcpMemId, status: 'expired' },
    })
    await client.close()
    expect(mcpIllegal.isError).toBe(true)
    expect(toolText(mcpIllegal)).toContain('invalid_transition')
  })

  it('invalid_input: REST 400 ≡ MCP rejects malformed args against the SAME schema', async () => {
    // An empty topic violates the SHARED remember schema (rememberToolInputSchema,
    // hard rule 2: one validation boundary) on BOTH transports. The shapes of the
    // rejection differ by transport, and that asymmetry is a deliberate property
    // of the contract, not a parity bug:
    //   - REST re-parses at the route boundary, so a ZodError maps through
    //     rest/errors.ts to a clean { status: 400, reason: 'invalid_input' } body.
    //   - MCP's SDK validates inbound args against the tool's registered
    //     inputSchema (the registerTool contract) BEFORE the handler runs, so the
    //     SAME empty-topic rejection surfaces as a JSON-RPC -32602 "input
    //     validation error" (the handler's mapToolError 'invalid input:' path is
    //     reached only for typed CORE validation that passes the SDK shape). Both
    //     are the invalid-input taxonomy: a typed, content-free client-error
    //     rejection of the same schema violation, never a 500 / internal fault.
    const restRes = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: '', content: `bad-rest-${crypto.randomUUID()}` },
    })
    expect(restRes.status).toBe(400)
    expect(await restRes.json()).toEqual({ error: 'invalid_input' })

    const client = await connect(tokenA)
    const mcpRes = await client.callTool({
      name: 'remember',
      arguments: { memoryType: 'note', topic: '', content: `bad-mcp-${crypto.randomUUID()}` },
    })
    await client.close()
    // MCP rejects it as an error naming the schema-validation failure (the SDK
    // -32602 path) — the transport-shaped analogue of REST's 400 invalid_input.
    expect(mcpRes.isError).toBe(true)
    expect(toolText(mcpRes).toLowerCase()).toContain('validation')
  })

  it('tenant isolation: cross-tenant predecessor is not_found on BOTH (RLS)', async () => {
    // A-owned predecessor (over MCP), then B attempts to supersede it on both
    // transports — RLS hides A's row, so both see not_found, never a write.
    const clientA = await connect(tokenA)
    const written = await clientA.callTool({
      name: 'remember',
      arguments: { memoryType: 'note', topic: 'a', content: `a-owned-${crypto.randomUUID()}` },
    })
    const predecessorId = (written.structuredContent as { memory: { id: string } }).memory.id
    await clientA.close()
    const before = await tenantRows(predecessorId)

    // REST: B's key cannot supersede A's predecessor -> 404 not_found.
    const restRes = await rest(`/api/v1/memories/${predecessorId}/revise`, {
      method: 'POST',
      key: keyB,
      body: {
        memoryType: 'note',
        topic: 'a',
        content: `b-rest-${crypto.randomUUID()}`,
        edgeIntent: 'supersedes',
      },
    })
    expect(restRes.status).toBe(404)
    expect(await restRes.json()).toEqual({ error: 'not_found' })

    // MCP: B's token cannot supersede A's predecessor -> isError not_found.
    const clientB = await connect(tokenB)
    const mcpRes = await clientB.callTool({
      name: 'revise',
      arguments: {
        memoryType: 'note',
        topic: 'a',
        content: `b-mcp-${crypto.randomUUID()}`,
        predecessorId,
        edgeIntent: 'supersedes',
      },
    })
    await clientB.close()
    expect(mcpRes.isError).toBe(true)
    expect(toolText(mcpRes)).toContain('not_found')
    expect(await tenantRows(predecessorId)).toEqual(before)
  })

  it('tenant isolation: cross-tenant commitment resolve is not_found on BOTH (RLS)', async () => {
    const clientA = await connect(tokenA)
    const written = await clientA.callTool({
      name: 'remember',
      arguments: {
        memoryType: 'commitment',
        topic: 'a',
        content: `a-commit-${crypto.randomUUID()}`,
      },
    })
    const memoryId = (written.structuredContent as { memory: { id: string } }).memory.id
    await clientA.close()
    const before = await tenantRows(memoryId)

    const restRes = await rest(`/api/v1/memories/${memoryId}/resolve`, {
      method: 'POST',
      key: keyB,
      body: { status: 'resolved' },
    })
    expect(restRes.status).toBe(404)

    const clientB = await connect(tokenB)
    const mcpRes = await clientB.callTool({
      name: 'resolve',
      arguments: { memoryId, status: 'resolved' },
    })
    await clientB.close()
    expect(mcpRes.isError).toBe(true)
    expect(toolText(mcpRes)).toContain('not_found')
    expect(await tenantRows(memoryId)).toEqual(before)
  })
})

// --- CONSEQUENCE-LOOP negative twins (issue #322) ---------------------------

describe.each(['REST', 'MCP'])('%s consequence-loop negative twins (#322)', (transport) => {
  type Body = Record<string, unknown>
  /** The same remember/briefing arguments over this transport; `body` is null on rejection. */
  async function call(
    tool: 'remember' | 'briefing',
    args: Body,
    tenant = 'a',
  ): Promise<Body | null> {
    const key = tenant === 'a' ? keyA : keyB
    if (transport === 'MCP') {
      const client = await connect(tenant === 'a' ? tokenA : tokenB)
      const res = await client.callTool({ name: tool, arguments: args })
      await client.close()
      return res.isError ? null : (res.structuredContent as Body)
    }
    const res =
      tool === 'remember'
        ? await rest('/api/v1/memories', { method: 'POST', key, body: args })
        : await rest(
            `/api/v1/briefing?kind=project&project=${(args.selector as Body).project}&mode=full`,
            { key },
          )
    if (res.status === 400) return null
    expect(res.ok).toBe(true)
    return (await res.json()) as Body
  }
  const idOf = (body: Body | null) => (body as { memory: { id: string } }).memory.id
  const commitment = (extra: Body) => ({ memoryType: 'commitment', topic: 'ship', ...extra })

  it('a completion assertion leaves the commitment open; only resolve closes it', async () => {
    const task = `ship-${crypto.randomUUID()}`
    const id = idOf(await call('remember', commitment({ content: task })))
    const readState = async () => ({
      commitment: (
        await ownerPool.query('SELECT status, resolved_at FROM commitments WHERE memory_id = $1', [
          id,
        ])
      ).rows,
      events: (await ownerPool.query('SELECT id FROM memory_events WHERE memory_id = $1', [id]))
        .rows,
      proposals: (
        await ownerPool.query('SELECT id FROM resolution_proposals WHERE memory_id = $1', [id])
      ).rows,
    })
    const before = await readState()
    expect(before.commitment).toEqual([{ status: 'open', resolved_at: null }])

    const claim = { memoryType: 'note', topic: 'ship', content: `Done, I finished ${task}` }
    expect(await call('remember', claim)).not.toBeNull()
    expect(await readState()).toEqual(before)

    const resolved = await rest(`/api/v1/memories/${id}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'resolved' },
    })
    expect(resolved.status).toBe(200)
    expect((await readState()).commitment).toMatchObject([{ status: 'resolved' }])
  })

  it('a prose date is never turned into a deadline: rejected as dueAt, null as content', async () => {
    const content = `finish by next Friday ${crypto.randomUUID()}`
    const rows = () =>
      ownerPool.query(
        `SELECT c.due_at FROM memories m JOIN commitments c ON c.memory_id = m.id
         WHERE m.content = $1`,
        [content],
      )
    expect(await call('remember', commitment({ content, dueAt: 'next Friday' }))).toBeNull()
    expect((await rows()).rows).toEqual([])
    expect(await call('remember', commitment({ content }))).not.toBeNull()
    expect((await rows()).rows).toEqual([{ due_at: null }])
  })

  it('a native past deadline reads overdue only in its own project and tenant', async () => {
    const project = `recall-${crypto.randomUUID()}`
    const dueAt = '2020-01-01T00:00:00.000Z'
    const write = async (target: string) =>
      idOf(
        await call(
          'remember',
          commitment({ content: `due-${crypto.randomUUID()}`, project: target, dueAt }),
        ),
      )
    const mine = await write(project)
    const elsewhere = await write(`${project}-other`)
    const read = async (tenant: string) => {
      const body = await call('briefing', { selector: { kind: 'project', project } }, tenant)
      const { commitments, overdue } = body as Record<string, { items: { memoryId: string }[] }>
      return [commitments, overdue].map((section) => section?.items.map((i) => i.memoryId))
    }
    expect(await read('a')).toEqual([[mine], [mine]])
    expect(await read('a')).not.toContainEqual(expect.arrayContaining([elsewhere]))
    expect(await read('b')).toEqual([[], []])
  })
})

// --- CORE agreement: a write over either transport is visible via core ------

describe('A4 core agreement (a transport write is visible via core, RLS-scoped)', () => {
  it('a REST write AND an MCP write are both visible via core search for tenant A', async () => {
    const restContent = `core-rest-${crypto.randomUUID()}`
    const restWritten = await rest('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'core', content: restContent },
    })
    const restId = ((await restWritten.json()) as { memory: { id: string } }).memory.id

    const client = await connect(tokenA)
    const mcpContent = `core-mcp-${crypto.randomUUID()}`
    const mcpWritten = await client.callTool({
      name: 'remember',
      arguments: { memoryType: 'note', topic: 'core', content: mcpContent },
    })
    const mcpId = (mcpWritten.structuredContent as { memory: { id: string } }).memory.id
    await client.close()

    // Reach into core directly as tenant A: both writes are visible via core.
    const restHits = await coreSearch(userAId, restContent, { gateway })
    const mcpHits = await coreSearch(userAId, mcpContent, { gateway })
    expect(restHits.some((h) => h.id === restId)).toBe(true)
    expect(mcpHits.some((h) => h.id === mcpId)).toBe(true)

    // NOT visible cross-tenant via core (RLS): tenant B sees neither write.
    const bSeesRest = await coreSearch(userBId, restContent, { gateway })
    const bSeesMcp = await coreSearch(userBId, mcpContent, { gateway })
    expect(bSeesRest.some((h) => h.id === restId)).toBe(false)
    expect(bSeesMcp.some((h) => h.id === mcpId)).toBe(false)
  })

  it('a fact written under tenant A is visible via core getFacts, not cross-tenant', async () => {
    const subject = `core-fact:${crypto.randomUUID()}`
    const mem = await ownerPool.query<{ id: string }>(
      `INSERT INTO memories (user_id, memory_type, topic, content, content_hash)
       VALUES ($1, 'fact', 'core', 'core', $2) RETURNING id`,
      [userAId, `core-fact-${subject}`],
    )
    const memoryId = mem.rows[0]?.id as string
    await ownerPool.query(
      `INSERT INTO facts (user_id, memory_id, subject, predicate, value, valid_from)
       VALUES ($1, $2, $3, 'role', 'lead', now())`,
      [userAId, memoryId, subject],
    )
    const aFacts = await coreGetFacts(userAId, { subject, predicate: 'role' })
    const bFacts = await coreGetFacts(userBId, { subject, predicate: 'role' })
    expect(aFacts.map((f) => f.value)).toEqual(['lead'])
    expect(bFacts).toHaveLength(0)
  })
})
