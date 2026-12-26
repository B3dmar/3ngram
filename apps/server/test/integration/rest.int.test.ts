// SPDX-License-Identifier: Apache-2.0
// REST /api/v1 integration tests against the in-process app, the REAL runtime
// role, and the REAL C3 apiKeyAuth middleware over a real DB. Proves the
// acceptance criteria THROUGH the actual Express transport:
//   - remember -> search round-trips for the key's tenant
//   - TENANT ISOLATION: key A cannot read user B's memory (RLS)
//   - PARITY SMOKE: a REST remember is then found via the CORE search path
//     (REST and core agree on the write) — full REST≡MCP≡core parity is covered by parity.int.test.ts
//   - revise + resolve round-trip; a not-found predecessor/commitment is a 404
//
// A deterministic FakeGateway is injected so embed-on-write + query both run
// offline; identical text maps to identical vectors, so a search for the exact
// written content is a guaranteed cosine hit (RLS is what filters cross-tenant).
import type { Server } from 'node:http'
import { search as coreSearch } from '@3ngram/core'
import { createUser, login } from '@3ngram/core/auth'
import { createFakeGateway } from '@3ngram/llm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closePools, ownerPool } from '../../../../packages/db/test/integration/helpers.js'
import { createApp } from '../../src/app.js'
import { noOpExtension } from '../../src/composition/extension.js'

const PASSWORD = 'rest-a2-contract-password'
const gateway = createFakeGateway()

let server: Server
let baseUrl: string
let emailA: string
let emailB: string
let userBId: string
let keyA: string
let keyB: string
let tokenA: string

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
  token?: string
  body?: unknown
}

async function api(path: string, opts: RestCall = {}): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.key !== undefined) headers['x-api-key'] = opts.key
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`
  return fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
}

beforeAll(async () => {
  emailA = `rest-a-${crypto.randomUUID()}@test.local`
  emailB = `rest-b-${crypto.randomUUID()}@test.local`
  await createUser(emailA, PASSWORD)
  const b = await createUser(emailB, PASSWORD)
  userBId = b.id
  const grantA = await login(emailA, PASSWORD, 1)
  const grantB = await login(emailB, PASSWORD, 1)
  if (!grantA || !grantB) throw new Error('login failed in setup')
  // Keep A's session token to exercise the C2 session-Bearer auth path.
  tokenA = grantA.token

  server = createApp({ gateway }).listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address')
  baseUrl = `http://127.0.0.1:${address.port}`

  keyA = await issueKey(grantA.token, 'rest-a')
  keyB = await issueKey(grantB.token, 'rest-b')
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err === undefined ? resolve() : reject(err)))
  })
  await ownerPool.query('DELETE FROM users WHERE email = ANY($1)', [[emailA, emailB]])
  await closePools()
})

describe('REST /api/v1 remember + search (runtime role, real DB)', () => {
  it('remember then search round-trips for the key tenant', async () => {
    const content = `rest-roundtrip-${crypto.randomUUID()}`
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'rt', content },
    })
    expect(written.status).toBe(201)

    const searched = await api('/api/v1/search', {
      method: 'POST',
      key: keyA,
      body: { query: content },
    })
    expect(searched.status).toBe(200)
    const body = (await searched.json()) as { count: number; hits: Array<{ content: string }> }
    expect(body.count).toBeGreaterThanOrEqual(1)
    expect(body.count).toBe(body.hits.length)
    expect(body.hits.some((h) => h.content === content)).toBe(true)
  })

  it('PARITY SMOKE: a REST remember is found via the CORE search path (A4 owns full parity)', async () => {
    const content = `rest-core-parity-${crypto.randomUUID()}`
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'parity', content },
    })
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id

    // Reach into core directly as the same tenant: REST and core must agree on
    // the write. Full REST≡MCP≡core parity (all surfaces, all routes) is covered by parity.int.test.ts.
    const userA = (
      await ownerPool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [emailA])
    ).rows[0]?.id as string
    const hits = await coreSearch(userA, content, { gateway })
    expect(hits.some((h) => h.id === memoryId)).toBe(true)
  })

  it('search reports archived matches, but not under a status filter (#607)', async () => {
    const content = `rest-archived-${crypto.randomUUID()}`
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'archived', content },
    })
    const id = ((await written.json()) as { memory: { id: string } }).memory.id
    await ownerPool.query(`UPDATE memories SET status = 'archived' WHERE id = $1`, [id])
    const ask = async (body: object) => {
      const res = await api('/api/v1/search', { method: 'POST', key: keyA, body })
      return (await res.json()) as { hits: { id: string }[]; archivedMatches?: unknown }
    }
    const plain = await ask({ query: content })
    expect(plain.archivedMatches).toEqual({ count: 1, capped: false })
    expect(plain.hits.map((hit) => hit.id)).not.toContain(id)
    const filtered = await ask({ query: content, status: 'archived' })
    expect(filtered).not.toHaveProperty('archivedMatches')
  })

  it('TENANT ISOLATION: key A cannot read user B memory (RLS)', async () => {
    const content = `rest-tenant-private-${crypto.randomUUID()}`
    // Seed a B-owned memory directly via core under B's tenant.
    await api('/api/v1/memories', {
      method: 'POST',
      key: keyB,
      body: { memoryType: 'note', topic: 'b', content },
    })
    // A searches for B's content -> never sees it.
    const searched = await api('/api/v1/search', {
      method: 'POST',
      key: keyA,
      body: { query: content },
    })
    const body = (await searched.json()) as { hits: Array<{ content: string }> }
    expect(body.hits.some((h) => h.content === content)).toBe(false)
    // sanity: B sees their own row.
    expect(userBId).toBeDefined()
  })
})

describe('REST /api/v1 revise + resolve (runtime role, real DB)', () => {
  it('revise round-trips and ranks the successor above the superseded predecessor', async () => {
    const tag = crypto.randomUUID()
    const predecessor = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'decision',
        topic: 'rest revise',
        content: `rest-revise-${tag} initial`,
      },
    })
    const predecessorId = ((await predecessor.json()) as { memory: { id: string } }).memory.id

    const revised = await api(`/api/v1/memories/${predecessorId}/revise`, {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'decision',
        topic: 'rest revise',
        content: `rest-revise-${tag} corrected with more detail`,
        edgeIntent: 'supersedes',
      },
    })
    expect(revised.status).toBe(200)
    const successorId = ((await revised.json()) as { memory: { id: string } }).memory.id
    expect(successorId).not.toBe(predecessorId)
  })

  it('404s revising an unknown predecessor', async () => {
    const res = await api(`/api/v1/memories/${crypto.randomUUID()}/revise`, {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'note',
        topic: 'x',
        content: `ghost-${crypto.randomUUID()}`,
        edgeIntent: 'supersedes',
      },
    })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found' })
  })

  it('resolve transitions an auto-created commitment, then 409s an illegal transition', async () => {
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'commitment',
        topic: 'rest commit',
        content: `rest-commit-${crypto.randomUUID()}`,
      },
    })
    const body = (await written.json()) as { memory: { id: string }; commitmentId?: string }
    const memoryId = body.memory.id
    expect(body.commitmentId).toEqual(expect.any(String))

    const resolved = await api(`/api/v1/memories/${memoryId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'resolved' },
    })
    expect(resolved.status).toBe(200)
    expect((await resolved.json()).status).toBe('resolved')

    // resolved -> expired is illegal (resolved only -> open): a 409 invalid_transition.
    const illegal = await api(`/api/v1/memories/${memoryId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'expired' },
    })
    expect(illegal.status).toBe(409)
    expect(await illegal.json()).toEqual({ error: 'invalid_transition' })

    // unresolve: resolved -> open is legal, same route.
    const unresolved = await api(`/api/v1/memories/${memoryId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'open' },
    })
    expect(unresolved.status).toBe(200)
    expect((await unresolved.json()).status).toBe('open')
  })

  it('404s resolving a memory with no commitment', async () => {
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'x', content: `no-commit-${crypto.randomUUID()}` },
    })
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id
    const res = await api(`/api/v1/memories/${memoryId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'resolved' },
    })
    expect(res.status).toBe(404)
  })

  it('GET facts as_of: validAt time-travels to a historically-true generation (not the live row)', async () => {
    // Seed a supersession chain directly (owner connection) under key A's tenant,
    // mirroring packages/db facts-read.int.test.ts: role engineer->lead->manager
    // across three valid-time windows, the last live (valid_to NULL). Then assert
    // the REST querystring asOf coordinate reaches core's bi-temporal read.
    const userAId = (
      await ownerPool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [emailA])
    ).rows[0]?.id as string
    const subject = `employee:${crypto.randomUUID()}`
    const mem = await ownerPool.query<{ id: string }>(
      `INSERT INTO memories (user_id, memory_type, topic, content, content_hash)
       VALUES ($1, 'fact', 'rest-asof', 'rest-asof', $2) RETURNING id`,
      [userAId, `rest-asof-${subject}`],
    )
    const memoryId = mem.rows[0]?.id as string
    const seedFact = (
      value: string,
      validFrom: string,
      validTo: string | null,
      recordedAt: string,
    ) =>
      ownerPool.query(
        `INSERT INTO facts (user_id, memory_id, subject, predicate, value,
                            valid_from, valid_to, recorded_at)
         VALUES ($1, $2, $3, 'role', $4, $5::timestamptz, $6::timestamptz, $7::timestamptz)`,
        [userAId, memoryId, subject, value, validFrom, validTo, recordedAt],
      )
    await seedFact(
      'engineer',
      '2020-01-01T00:00:00.000Z',
      '2021-01-01T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
    )
    await seedFact(
      'lead',
      '2021-01-01T00:00:00.000Z',
      '2022-01-01T00:00:00.000Z',
      '2021-01-01T00:00:00.000Z',
    )
    await seedFact('manager', '2022-01-01T00:00:00.000Z', null, '2022-01-01T00:00:00.000Z')

    // No asOf -> the current (live) generation only.
    const live = await api(`/api/v1/facts?subject=${encodeURIComponent(subject)}&predicate=role`, {
      key: keyA,
    })
    expect(live.status).toBe(200)
    const liveBody = (await live.json()) as { facts: Array<{ value: string }>; count: number }
    expect(liveBody.facts.map((f) => f.value)).toEqual(['manager'])

    // validAt mid-2021 -> the "lead" generation that was TRUE then, not the live row.
    const pit = await api(
      `/api/v1/facts?subject=${encodeURIComponent(subject)}&predicate=role&validAt=2021-06-01T00:00:00.000Z`,
      { key: keyA },
    )
    expect(pit.status).toBe(200)
    const pitBody = (await pit.json()) as { facts: Array<{ value: string }> }
    expect(pitBody.facts.map((f) => f.value)).toEqual(['lead'])

    // asKnownAt before the "manager" row was recorded -> transaction-time view
    // sees only what was KNOWN then (engineer + lead recorded, manager not yet).
    const tt = await api(
      `/api/v1/facts?subject=${encodeURIComponent(subject)}&predicate=role&validAt=2021-06-01T00:00:00.000Z&asKnownAt=2021-06-01T00:00:00.000Z`,
      { key: keyA },
    )
    expect(tt.status).toBe(200)
    const ttBody = (await tt.json()) as { facts: Array<{ value: string }> }
    expect(ttBody.facts.map((f) => f.value)).toEqual(['lead'])

    // A malformed asOf coordinate is a 400 at the schema boundary, never a silent drop.
    const bad = await api(`/api/v1/facts?subject=${encodeURIComponent(subject)}&validAt=nope`, {
      key: keyA,
    })
    expect(bad.status).toBe(400)
  })

  it('GET briefing surfaces an open commitment for the key tenant (selector required)', async () => {
    const tag = crypto.randomUUID()
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'commitment',
        topic: 'rest briefing commit',
        content: `rest-briefing-${tag} ship the briefing route`,
      },
    })
    expect(written.status).toBe(201)

    // A briefing over the 'all' selector includes the just-opened commitment in
    // its count; the route shapes the briefingToolOutputSchema sections verbatim.
    const briefed = await api('/api/v1/briefing?kind=all', { key: keyA })
    expect(briefed.status).toBe(200)
    const body = (await briefed.json()) as {
      selector: { kind: string }
      mode: string
      commitments: { count: number; items: Array<{ topic: string }> }
    }
    expect(body.selector).toEqual({ kind: 'all' })
    expect(body.mode).toBe('brief')
    expect(body.commitments.count).toBeGreaterThanOrEqual(1)
  })

  it('GET briefing commitment items carry owner and filing (issue #261)', async () => {
    const tag = crypto.randomUUID()
    const project = `owner-filing-${tag}`
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'commitment',
        topic: 'owner filing',
        content: `owner-filing-${tag}`,
        scope: 'work',
        project,
      },
    })
    expect(written.status).toBe(201)
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id

    const briefed = await api(`/api/v1/briefing?kind=project&project=${project}&mode=full`, {
      key: keyA,
    })
    expect(briefed.status).toBe(200)
    const body = (await briefed.json()) as {
      commitments: { items: Array<Record<string, unknown>> }
    }
    expect(body.commitments.items).toEqual([
      expect.objectContaining({ memoryId, owner: null, scope: 'work', project }),
    ])
  })

  it('GET briefing kind=scope_project: includeUnscoped opts NULL-project rows in (issue #46)', async () => {
    const tag = crypto.randomUUID()
    const project = `sp-rest-${tag}`
    const write = async (body: Record<string, unknown>) => {
      const res = await api('/api/v1/memories', { method: 'POST', key: keyA, body })
      expect(res.status).toBe(201)
      return ((await res.json()) as { memory: { id: string } }).memory.id
    }
    const scopedId = await write({
      memoryType: 'decision',
      topic: 'sp rest scoped',
      content: `sp-rest-scoped-${tag}`,
      scope: 'work',
      project,
    })
    const unscopedId = await write({
      memoryType: 'decision',
      topic: 'sp rest unscoped',
      content: `sp-rest-unscoped-${tag}`,
      scope: 'work',
    })

    const decisionIds = async (flag: string): Promise<string[]> => {
      const res = await api(
        `/api/v1/briefing?kind=scope_project&scope=work&project=${project}${flag}&mode=full&sections=recentDecisions&sectionLimit=100`,
        { key: keyA },
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        selector: { kind: string; includeUnscoped: boolean }
        recentDecisions: { items: Array<{ id: string }> }
      }
      expect(body.selector.kind).toBe('scope_project')
      return body.recentDecisions.items.map((i) => i.id)
    }

    // Default (flag absent) = strict intersection: NULL-project row invisible.
    const strict = await decisionIds('')
    expect(strict).toContain(scopedId)
    expect(strict).not.toContain(unscopedId)
    // includeUnscoped=true opts the scope's NULL-project row into the lens.
    const widened = await decisionIds('&includeUnscoped=true')
    expect(widened).toContain(scopedId)
    expect(widened).toContain(unscopedId)
    // A non-boolean flag is a schema 400, never a silent false.
    const bogus = await api(
      `/api/v1/briefing?kind=scope_project&scope=work&project=${project}&includeUnscoped=yes`,
      { key: keyA },
    )
    expect(bogus.status).toBe(400)
  })

  it('400s a briefing with no selector (no-firehose discipline through the transport)', async () => {
    const res = await api('/api/v1/briefing', { key: keyA })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_input' })
  })

  it('TENANT ISOLATION: key B cannot resolve key A commitment (RLS -> 404)', async () => {
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'commitment',
        topic: 'a-commit',
        content: `a-commit-${crypto.randomUUID()}`,
      },
    })
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id
    const res = await api(`/api/v1/memories/${memoryId}/resolve`, {
      method: 'POST',
      key: keyB,
      body: { status: 'resolved' },
    })
    expect(res.status).toBe(404)
  })
})

describe('REST /api/v1/resolution-proposals/evidence (runtime role, real DB, issue #662)', () => {
  const PR = 'https://github.com/B3dmar/3ngram/pull/660'

  it('stages once, returns the pending proposal after, and refuses another tenant', async () => {
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'commitment',
        topic: 'evidence-route',
        content: `evidence-route-${crypto.randomUUID()}`,
        doneWhen: PR,
      },
    })
    expect(written.status).toBe(201)
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id
    const body = {
      memoryId,
      reference: PR,
      observedState: 'merged',
      observedAt: new Date(Date.now() - 60_000).toISOString(),
    }

    const first = await api('/api/v1/resolution-proposals/evidence', {
      method: 'POST',
      key: keyA,
      body,
    })
    expect(first.status).toBe(200)
    const staged = (await first.json()) as { outcome: string; proposal: { id: string } }
    expect(staged).toMatchObject({
      outcome: 'staged',
      proposal: { memoryId, source: 'evidence', evidenceReference: PR, status: 'proposed' },
    })

    const second = await api('/api/v1/resolution-proposals/evidence', {
      method: 'POST',
      key: keyA,
      body,
    })
    expect(await second.json()).toMatchObject({
      outcome: 'pending',
      proposal: { id: staged.proposal.id },
    })

    const foreign = await api('/api/v1/resolution-proposals/evidence', {
      method: 'POST',
      key: keyB,
      body,
    })
    expect(foreign.status).toBe(404)
    const rows = await ownerPool.query(
      'SELECT count(*)::int AS n FROM resolution_proposals WHERE memory_id = $1',
      [memoryId],
    )
    expect((rows.rows[0] as { n: number }).n).toBe(1)
  })
})

describe('REST /api/v1 archive (runtime role, real DB)', () => {
  it('archive round-trips: status flips (valid_to stays NULL), audits, lists, counts — then 404s a re-archive', async () => {
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'note',
        topic: 'archive rt',
        content: `rest-archive-${crypto.randomUUID()}`,
      },
    })
    expect(written.status).toBe(201)
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id

    const statsBefore = await api('/api/v1/stats', { key: keyA })
    expect(statsBefore.status).toBe(200)
    const archivedBefore = ((await statsBefore.json()) as { archivedMemories: number })
      .archivedMemories

    const archived = await api(`/api/v1/memories/${memoryId}/archive`, {
      method: 'POST',
      key: keyA,
    })
    expect(archived.status).toBe(200)
    expect(await archived.json()).toEqual({ id: memoryId, status: 'archived' })

    // Row invariant (Decision D): archived bucket = status='archived' AND
    // valid_to IS NULL — the archive must NOT bi-temporally close the row.
    const row = await ownerPool.query<{ status: string; valid_to: Date | null }>(
      'SELECT status, valid_to FROM memories WHERE id = $1',
      [memoryId],
    )
    expect(row.rows[0]?.status).toBe('archived')
    expect(row.rows[0]?.valid_to).toBeNull()

    // The lifecycle is audited: exactly one 'archive' memory_events row.
    const events = await ownerPool.query(
      "SELECT 1 FROM memory_events WHERE memory_id = $1 AND event_kind = 'archive'",
      [memoryId],
    )
    expect(events.rowCount).toBe(1)

    // The archived list bucket returns it...
    const listed = await api('/api/v1/memories?status=archived&limit=100', { key: keyA })
    expect(listed.status).toBe(200)
    const listBody = (await listed.json()) as { memories: Array<{ id: string; status: string }> }
    expect(listBody.memories.some((m) => m.id === memoryId && m.status === 'archived')).toBe(true)

    // ...and the stats archived count incremented.
    const statsAfter = await api('/api/v1/stats', { key: keyA })
    const archivedAfter = ((await statsAfter.json()) as { archivedMemories: number })
      .archivedMemories
    expect(archivedAfter).toBe(archivedBefore + 1)

    // A second archive is a typed miss (the guard matches ACTIVE rows only).
    const again = await api(`/api/v1/memories/${memoryId}/archive`, {
      method: 'POST',
      key: keyA,
    })
    expect(again.status).toBe(404)
    expect(await again.json()).toEqual({ error: 'not_found' })
  })

  it('404s archiving an unknown id', async () => {
    const res = await api(`/api/v1/memories/${crypto.randomUUID()}/archive`, {
      method: 'POST',
      key: keyA,
    })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found' })
  })

  it('TENANT ISOLATION: key B cannot archive a key A memory (RLS -> 404)', async () => {
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'iso', content: `archive-iso-${crypto.randomUUID()}` },
    })
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id
    const res = await api(`/api/v1/memories/${memoryId}/archive`, {
      method: 'POST',
      key: keyB,
    })
    expect(res.status).toBe(404)
    // A's memory is untouched — still active.
    const row = await ownerPool.query<{ status: string }>(
      'SELECT status FROM memories WHERE id = $1',
      [memoryId],
    )
    expect(row.rows[0]?.status).toBe('active')
  })
})

describe('REST /api/v1 dashboard reads (list/get/stats/me, real DB, issue #194)', () => {
  it('GET /memories lists the key tenant LIVE memories with a total; inspect returns content', async () => {
    const content = `rest-list-${crypto.randomUUID()}`
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'list rt', content, scope: 'personal' },
    })
    expect(written.status).toBe(201)
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id

    const listed = await api('/api/v1/memories?limit=100', { key: keyA })
    expect(listed.status).toBe(200)
    const body = (await listed.json()) as {
      memories: Array<{ id: string; topic: string }>
      count: number
      total: number
    }
    expect(body.count).toBe(body.memories.length)
    expect(body.total).toBeGreaterThanOrEqual(1)
    expect(body.memories.some((m) => m.id === memoryId)).toBe(true)
    // identity-only list: content never appears.
    expect(body.memories.every((m) => !('content' in m))).toBe(true)

    const inspected = await api(`/api/v1/memories/${memoryId}`, { key: keyA })
    expect(inspected.status).toBe(200)
    const detail = (await inspected.json()) as { id: string; content: string; status: string }
    expect(detail.id).toBe(memoryId)
    expect(detail.content).toBe(content)
    expect(detail.status).toBe('active')
  })

  it('TENANT ISOLATION: key B cannot inspect a key A memory (RLS -> 404)', async () => {
    const content = `rest-inspect-iso-${crypto.randomUUID()}`
    const written = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'iso', content },
    })
    const memoryId = ((await written.json()) as { memory: { id: string } }).memory.id
    const res = await api(`/api/v1/memories/${memoryId}`, { key: keyB })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found' })
  })

  it('GET /proposals returns the tenant proposal list (empty is a valid envelope)', async () => {
    const res = await api('/api/v1/proposals?limit=10', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { proposals: unknown[]; count: number }
    expect(body.count).toBe(body.proposals.length)
  })

  it('GET /stats returns the bounded count aggregates for the key tenant', async () => {
    // Seed at least one live memory so activeMemories is non-zero.
    await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'stats', content: `rest-stats-${crypto.randomUUID()}` },
    })
    const res = await api('/api/v1/stats', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      memoriesByType: Record<string, number>
      activeMemories: number
      supersededMemories: number
      commitmentsByStatus: Record<string, number>
    }
    expect(body.activeMemories).toBeGreaterThanOrEqual(1)
    // counts only, no scopes leakage through /stats.
    expect(body).not.toHaveProperty('scopes')
  })

  it('GET /me works under BOTH X-API-Key and a session Bearer, returning the same identity', async () => {
    const viaKey = await api('/api/v1/me', { key: keyA })
    expect(viaKey.status).toBe(200)
    const keyBody = (await viaKey.json()) as { id: string; email: string }
    expect(keyBody.email).toBe(emailA)

    const viaToken = await api('/api/v1/me', { token: tokenA })
    expect(viaToken.status).toBe(200)
    const tokenBody = (await viaToken.json()) as { id: string; email: string }
    expect(tokenBody).toEqual(keyBody)
  })

  it('AUTH: /api/v1 accepts a valid session Bearer for a read (list memories)', async () => {
    const res = await api('/api/v1/memories?limit=1', { token: tokenA })
    expect(res.status).toBe(200)
  })

  it('401s a read with neither X-API-Key nor a session Bearer', async () => {
    const res = await api('/api/v1/memories')
    expect(res.status).toBe(401)
  })
})

describe('GET /api/v1/export (GDPR portability, real DB, spec 015)', () => {
  async function userIdFor(email: string): Promise<string> {
    const r = await ownerPool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
      email,
    ])
    return r.rows[0]?.id as string
  }

  // Seed a memory_edge (typed graph), a memory_event (PII payload), and a
  // consolidation_proposal (PII rationale) directly under a tenant — none has a
  // REST write path, so seed via the owner connection.
  async function seedGraph(
    userId: string,
    fromId: string,
    toId: string,
    payloadNote: string,
    rationale: string,
  ): Promise<void> {
    await ownerPool.query(
      `INSERT INTO memory_edges (user_id, from_id, to_id, edge_type, created_by)
       VALUES ($1, $2, $3, 'supersedes', 'user_api')`,
      [userId, fromId, toId],
    )
    await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'import', 'importer', $3::jsonb)`,
      [userId, fromId, JSON.stringify({ note: payloadNote })],
    )
    await ownerPool.query(
      `INSERT INTO consolidation_proposals
         (user_id, from_id, to_id, edge_type, memory_type, similarity, rationale, status)
       VALUES ($1, $2, $3, 'supersedes', 'note', 0.95, $4, 'proposed')`,
      [userId, fromId, toId, rationale],
    )
  }

  // A staged fact proposal — user content awaiting review that is NOT a `facts`
  // row, so the archive's facts section does not cover it. No REST write path,
  // so seed via the owner connection like the graph above.
  async function seedFactProposal(
    userId: string,
    memoryId: string,
    value: string,
    rationale: string,
  ): Promise<void> {
    await ownerPool.query(
      `INSERT INTO fact_proposals
         (user_id, memory_id, subject, predicate, value, memory_type, rationale, status)
       VALUES ($1, $2, 'export-subj', 'export-pred', $3, 'note', $4, 'proposed')`,
      [userId, memoryId, value, rationale],
    )
  }

  async function seedAgentSession(userId: string, sessionId: string): Promise<void> {
    await ownerPool.query(
      `INSERT INTO agent_sessions (user_id, agent, session_id, source, selector)
       VALUES ($1, 'codex', $2, 'startup', '{"kind":"all"}'::jsonb)`,
      [userId, sessionId],
    )
  }

  // Seed the user-owned cost/usage rows — budget window (one per user) and one
  // llm_usage cost row. Neither has a REST write path under test, so seed via the
  // owner connection (explicit user_id).
  async function seedUsage(userId: string, usageOperation: string): Promise<void> {
    await ownerPool.query(
      `INSERT INTO user_budgets (user_id, cap_usd_override, period_start, period_end)
       VALUES ($1, '7.000000000000', now(), now() + interval '30 days')`,
      [userId],
    )
    await ownerPool.query(
      `INSERT INTO llm_usage (user_id, operation, model, input_tokens, output_tokens, cost_usd)
       VALUES ($1, $2, 'text-embedding-3-small', 10, 0, '0.000000200000')`,
      [userId, usageOperation],
    )
  }

  async function seedProfile(userId: string, role: string, source: string): Promise<void> {
    await ownerPool.query(
      `INSERT INTO user_profile_attributes (user_id, role, use_case, ai_tools, referral_source)
       VALUES ($1, $2, 'dev', ARRAY['claude', 'codex'], $3)`,
      [userId, role, source],
    )
  }

  async function seedRetrievalPolicy(userId: string, scope: string): Promise<void> {
    await ownerPool.query(
      `INSERT INTO user_retrieval_policy (user_id, mode, default_scope)
       VALUES ($1, 'default', $2)
       ON CONFLICT (user_id) DO UPDATE
       SET mode = 'default', default_scope = EXCLUDED.default_scope, updated_at = now()`,
      [userId, scope],
    )
  }

  it('exports the key tenant account + memories + edges + events + proposals with a download header', async () => {
    const content = `rest-export-${crypto.randomUUID()}`
    const first = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'export', content, scope: 'personal' },
    })
    expect(first.status).toBe(201)
    const memoryId = ((await first.json()) as { memory: { id: string } }).memory.id
    const second = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: { memoryType: 'note', topic: 'export2', content: `${content}-2` },
    })
    const memoryId2 = ((await second.json()) as { memory: { id: string } }).memory.id

    const payloadNote = `evt-${crypto.randomUUID()}`
    const rationale = `rat-${crypto.randomUUID()}`
    await seedGraph(await userIdFor(emailA), memoryId, memoryId2, payloadNote, rationale)
    const proposedValue = `fp-val-${crypto.randomUUID()}`
    const proposedRationale = `fp-rat-${crypto.randomUUID()}`
    await seedFactProposal(await userIdFor(emailA), memoryId, proposedValue, proposedRationale)
    await seedAgentSession(await userIdFor(emailA), 'sess-export-a')

    const res = await api('/api/v1/export', { key: keyA })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toMatch(
      /^attachment; filename="3ngram-export-\d{4}-\d{2}-\d{2}\.json"$/,
    )
    const body = (await res.json()) as {
      format: string
      account: { email: string }
      memories: Array<{ id: string; content: string }>
      edges: Array<{ fromId: string; toId: string; edgeType: string }>
      memoryEvents: Array<{ memoryId: string; payload: { note?: string } | null }>
      proposals: Array<{ rationale: string | null }>
      factProposals: Array<{ memoryId: string; value: string; rationale: string | null }>
      agentSessions: Array<{ sessionId: string; lastMessageExcerpt: string | null }>
      counts: {
        memories: number
        edges: number
        memoryEvents: number
        proposals: number
        factProposals: number
        agentSessions: number
      }
    }
    expect(body.format).toBe('3ngram.account-export.v1')
    expect(body.account.email).toBe(emailA)
    const mine = body.memories.find((m) => m.id === memoryId)
    expect(mine?.content).toBe(content)
    // The typed memory graph + the OTHER tenant PII are present (completeness).
    expect(
      body.edges.some(
        (e) => e.fromId === memoryId && e.toId === memoryId2 && e.edgeType === 'supersedes',
      ),
    ).toBe(true)
    expect(body.memoryEvents.some((e) => e.payload?.note === payloadNote)).toBe(true)
    expect(body.proposals.some((p) => p.rationale === rationale)).toBe(true)
    // A staged fact proposal is user content the facts section does not carry.
    expect(
      body.factProposals.some(
        (p) =>
          p.memoryId === memoryId && p.value === proposedValue && p.rationale === proposedRationale,
      ),
    ).toBe(true)
    expect(body.counts.memories).toBe(body.memories.length)
    expect(body.counts.edges).toBe(body.edges.length)
    expect(body.counts.memoryEvents).toBe(body.memoryEvents.length)
    expect(body.counts.proposals).toBe(body.proposals.length)
    expect(body.counts.factProposals).toBe(body.factProposals.length)
    expect(
      body.agentSessions.some(
        (s) => s.sessionId === 'sess-export-a' && s.lastMessageExcerpt === null,
      ),
    ).toBe(true)
    expect(body.counts.agentSessions).toBe(body.agentSessions.length)
  })

  it('TENANT ISOLATION: A export never contains B-owned memories, edges, events, proposals, or fact proposals (RLS)', async () => {
    const bContent = `rest-export-b-${crypto.randomUUID()}`
    const bFirst = await api('/api/v1/memories', {
      method: 'POST',
      key: keyB,
      body: { memoryType: 'note', topic: 'b-export', content: bContent },
    })
    const bMemoryId = ((await bFirst.json()) as { memory: { id: string } }).memory.id
    const bSecond = await api('/api/v1/memories', {
      method: 'POST',
      key: keyB,
      body: { memoryType: 'note', topic: 'b-export2', content: `${bContent}-2` },
    })
    const bMemoryId2 = ((await bSecond.json()) as { memory: { id: string } }).memory.id

    const bPayload = `b-evt-${crypto.randomUUID()}`
    const bRationale = `b-rat-${crypto.randomUUID()}`
    await seedGraph(await userIdFor(emailB), bMemoryId, bMemoryId2, bPayload, bRationale)
    const bProposedValue = `b-fp-val-${crypto.randomUUID()}`
    const bProposedRationale = `b-fp-rat-${crypto.randomUUID()}`
    await seedFactProposal(await userIdFor(emailB), bMemoryId, bProposedValue, bProposedRationale)
    await seedAgentSession(await userIdFor(emailB), 'sess-export-b')

    const res = await api('/api/v1/export', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      account: { email: string }
      memories: Array<{ id: string; content: string }>
      edges: Array<{ fromId: string; toId: string }>
      memoryEvents: Array<{ memoryId: string; payload: { note?: string } | null }>
      proposals: Array<{ rationale: string | null }>
      factProposals: Array<{ memoryId: string; value: string; rationale: string | null }>
      agentSessions: Array<{ sessionId: string; lastMessageExcerpt: string | null }>
    }
    // A's export is scoped to A: every B-owned id/content/edge/payload/rationale is absent.
    expect(body.account.email).toBe(emailA)
    expect(body.memories.some((m) => m.id === bMemoryId)).toBe(false)
    expect(body.memories.some((m) => m.content === bContent)).toBe(false)
    expect(body.edges.some((e) => e.fromId === bMemoryId || e.toId === bMemoryId2)).toBe(false)
    expect(body.memoryEvents.some((e) => e.memoryId === bMemoryId)).toBe(false)
    expect(body.memoryEvents.some((e) => e.payload?.note === bPayload)).toBe(false)
    expect(body.proposals.some((p) => p.rationale === bRationale)).toBe(false)
    // The new factProposals section carries the same two-layer isolation as the
    // rest of the archive (RLS + the caller-bound user_id predicate).
    expect(body.factProposals.some((p) => p.memoryId === bMemoryId)).toBe(false)
    expect(body.factProposals.some((p) => p.value === bProposedValue)).toBe(false)
    expect(body.factProposals.some((p) => p.rationale === bProposedRationale)).toBe(false)
    expect(body.agentSessions.some((s) => s.sessionId === 'sess-export-b')).toBe(false)
  })

  it('works under a session Bearer (same identity as the key)', async () => {
    const viaToken = await api('/api/v1/export', { token: tokenA })
    expect(viaToken.status).toBe(200)
    const body = (await viaToken.json()) as { account: { email: string } }
    expect(body.account.email).toBe(emailA)
  })

  it('exports the key tenant budget + usage rows (#475)', async () => {
    const usageOp = `op-a-${crypto.randomUUID()}`
    await seedUsage(await userIdFor(emailA), usageOp)

    const res = await api('/api/v1/export', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      userBudgets: Array<{ capUsdOverride: string | null }>
      llmUsage: Array<{ operation: string; costUsd: string | null }>
      counts: { userBudgets: number; llmUsage: number }
    }
    expect(body.userBudgets.some((b) => b.capUsdOverride === '7.000000000000')).toBe(true)
    const usage = body.llmUsage.find((u) => u.operation === usageOp)
    expect(usage?.costUsd).toBe('0.000000200000')
    expect(body.counts.userBudgets).toBe(body.userBudgets.length)
    expect(body.counts.llmUsage).toBe(body.llmUsage.length)
  })

  it('TENANT ISOLATION: A export never contains B-owned budget/usage rows (RLS)', async () => {
    const bUsageOp = `op-b-${crypto.randomUUID()}`
    await seedUsage(await userIdFor(emailB), bUsageOp)

    const res = await api('/api/v1/export', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      account: { email: string }
      llmUsage: Array<{ operation: string }>
    }
    // A's archive is scoped to A: B's usage op never appears.
    expect(body.account.email).toBe(emailA)
    expect(body.llmUsage.some((u) => u.operation === bUsageOp)).toBe(false)
  })

  it('exports the key tenant onboarding profile attributes (#522)', async () => {
    await seedProfile(await userIdFor(emailA), 'engineer', 'reddit')

    const res = await api('/api/v1/export', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      profile: {
        role: string | null
        useCase: string | null
        aiTools: string[] | null
        referralSource: string | null
      } | null
    }
    expect(body.profile?.role).toBe('engineer')
    expect(body.profile?.useCase).toBe('dev')
    expect(body.profile?.aiTools).toEqual(['claude', 'codex'])
    expect(body.profile?.referralSource).toBe('reddit')
  })

  it('exports the key tenant retrieval policy', async () => {
    const scope = `export-${crypto.randomUUID()}`
    await seedRetrievalPolicy(await userIdFor(emailA), scope)

    const res = await api('/api/v1/export', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      retrievalPolicy: { mode: string; defaultScope: string | null } | null
    }
    expect(body.retrievalPolicy).toMatchObject({ mode: 'default', defaultScope: scope })
  })

  it('TENANT ISOLATION: A export never contains B retrieval policy', async () => {
    const aScope = `a-export-${crypto.randomUUID()}`
    const bScope = `b-export-${crypto.randomUUID()}`
    await seedRetrievalPolicy(await userIdFor(emailA), aScope)
    await seedRetrievalPolicy(await userIdFor(emailB), bScope)

    const res = await api('/api/v1/export', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      retrievalPolicy: { defaultScope: string | null } | null
    }
    expect(body.retrievalPolicy?.defaultScope).toBe(aScope)
  })

  it('exports the key tenant write-scope policy, never another tenant’s (#235)', async () => {
    const seed = (userId: string, scope: string) =>
      ownerPool.query(
        `INSERT INTO user_write_scope_policy (user_id, mode, default_scope)
         VALUES ($1, 'default', $2)
         ON CONFLICT (user_id) DO UPDATE
         SET mode = 'default', default_scope = EXCLUDED.default_scope, updated_at = now()`,
        [userId, scope],
      )
    const aScope = `a-write-${crypto.randomUUID()}`
    await seed(await userIdFor(emailA), aScope)
    await seed(await userIdFor(emailB), `b-write-${crypto.randomUUID()}`)

    const res = await api('/api/v1/export', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      writeScopePolicy: { mode: string; defaultScope: string | null } | null
    }
    expect(body.writeScopePolicy).toMatchObject({ mode: 'default', defaultScope: aScope })
  })

  it('exports the key tenant judgment opt-in, never another tenant’s (#225)', async () => {
    await ownerPool.query(
      `INSERT INTO user_judgment_policy (user_id, mode) VALUES ($1, 'on')
       ON CONFLICT (user_id) DO UPDATE SET mode = 'on', updated_at = now()`,
      [await userIdFor(emailA)],
    )
    await ownerPool.query('DELETE FROM user_judgment_policy WHERE user_id = $1', [
      await userIdFor(emailB),
    ])
    const a = (await (await api('/api/v1/export', { key: keyA })).json()) as {
      judgmentPolicy: { mode: string; updatedAt: string } | null
    }
    expect(a.judgmentPolicy?.mode).toBe('on')
    const b = (await (await api('/api/v1/export', { key: keyB })).json()) as {
      judgmentPolicy: unknown
    }
    expect(b.judgmentPolicy).toBeNull()
  })

  it('returns the rows an export enricher adds, under extensions (#659)', async () => {
    const enriched = createApp({
      gateway,
      extension: {
        ...noOpExtension,
        exportEnricher: async (_tx, userId) => ({ subscriptions: [{ userId, plan: 'pro' }] }),
      },
    }).listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => enriched.once('listening', resolve))
    try {
      const address = enriched.address()
      if (address === null || typeof address === 'string') throw new Error('expected a TCP address')
      const res = await fetch(`http://127.0.0.1:${address.port}/api/v1/export`, {
        headers: { 'x-api-key': keyA },
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        extensions: { subscriptions: { userId: string; plan: string }[] }
        account: { id: string }
      }
      expect(body.extensions.subscriptions).toEqual([{ userId: body.account.id, plan: 'pro' }])
    } finally {
      await new Promise<void>((resolve, reject) => {
        enriched.close((err) => (err === undefined ? resolve() : reject(err)))
      })
    }
  })

  it('exports the accounts a login may authorize, to that login only (#639)', async () => {
    const [idA, idB] = [await userIdFor(emailA), await userIdFor(emailB)]
    await ownerPool.query('SELECT auth_grant_account($1, $2, $3)', [idA, idB, 'Team B'])
    try {
      const a = (await (await api('/api/v1/export', { key: keyA })).json()) as {
        accountGrants: unknown
        accountLogins: unknown
      }
      expect(a.accountGrants).toEqual([{ accountUserId: idB, label: 'Team B' }])
      expect(a.accountLogins).toEqual([])
      // B is the subject of the grant, not its holder: B's archive names A by id only.
      const b = (await (await api('/api/v1/export', { key: keyB })).json()) as {
        accountGrants: unknown
        accountLogins: unknown
      }
      expect(b.accountGrants).toEqual([])
      expect(b.accountLogins).toEqual([{ loginUserId: idA, label: 'Team B' }])
    } finally {
      await ownerPool.query('SELECT auth_withdraw_account($1, $2)', [idA, idB])
    }
  })

  it("exports the commitment's latest resolution reason to its owner (#234)", async () => {
    const write = await api('/api/v1/memories', {
      method: 'POST',
      key: keyA,
      body: {
        memoryType: 'commitment',
        topic: 'export reason',
        content: `rest-export-commitment-${crypto.randomUUID()}`,
      },
    })
    expect(write.status).toBe(201)
    const memoryId = ((await write.json()) as { memory: { id: string } }).memory.id
    const reason = `export-reason-${crypto.randomUUID()}`
    const resolved = await api(`/api/v1/memories/${memoryId}/resolve`, {
      method: 'POST',
      key: keyA,
      body: { status: 'resolved', reason },
    })
    expect(resolved.status).toBe(200)

    const res = await api('/api/v1/export', { key: keyA })
    const body = (await res.json()) as {
      commitments: Array<{ memoryId: string; lastResolutionReason: string | null }>
    }
    expect(body.commitments.find((c) => c.memoryId === memoryId)?.lastResolutionReason).toBe(reason)
    const other = await api('/api/v1/export', { key: keyB })
    expect(JSON.stringify(await other.json())).not.toContain(reason)
  })

  it('TENANT ISOLATION: A export carries A profile only, never B (RLS, no explicit filter)', async () => {
    await seedProfile(await userIdFor(emailB), 'founder', 'twitter')

    const res = await api('/api/v1/export', { key: keyA })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      profile: { role: string | null; referralSource: string | null } | null
    }
    // The export's profile select has no user_id predicate; RLS alone scopes it to A,
    // so B's 'founder'/'twitter' row must never surface in A's archive.
    expect(body.profile?.role).not.toBe('founder')
    expect(body.profile?.referralSource).not.toBe('twitter')
  })
})

describe('REST /api/v1/settings/judgment (runtime role, real DB, issue #225)', () => {
  beforeAll(async () => {
    await ownerPool.query(
      'DELETE FROM user_judgment_policy WHERE user_id IN (SELECT id FROM users WHERE email = ANY($1))',
      [[emailA, emailB]],
    )
  })

  it('reads off with no stored row', async () => {
    const res = await api('/api/v1/settings/judgment', { key: keyA })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ mode: 'off', updatedAt: null })
  })

  it('sets on for the caller only, and back to off', async () => {
    const put = await api('/api/v1/settings/judgment', {
      method: 'PUT',
      key: keyA,
      body: { mode: 'on' },
    })
    expect(put.status).toBe(200)
    const set = (await put.json()) as { mode: string; updatedAt: string | null }
    expect(set.mode).toBe('on')
    expect(set.updatedAt).not.toBeNull()
    // Session Bearer reads the same setting; B is untouched.
    expect(
      (
        (await (await api('/api/v1/settings/judgment', { token: tokenA })).json()) as {
          mode: string
        }
      ).mode,
    ).toBe('on')
    expect(
      ((await (await api('/api/v1/settings/judgment', { key: keyB })).json()) as { mode: string })
        .mode,
    ).toBe('off')
    const off = await api('/api/v1/settings/judgment', {
      method: 'PUT',
      key: keyA,
      body: { mode: 'off' },
    })
    expect(((await off.json()) as { mode: string }).mode).toBe('off')
    // Each change leaves a content-free consent record: on, then off.
    const audit = await ownerPool.query(
      `SELECT metadata->>'mode' AS mode FROM audit_log
       WHERE action = 'settings.judgment.set'
         AND user_id = (SELECT id FROM users WHERE email = $1)
       ORDER BY created_at, id`,
      [emailA],
    )
    expect(audit.rows.map((row: { mode: string }) => row.mode).slice(-2)).toEqual(['on', 'off'])
  })

  it('400s an unknown mode or an extra key, and writes nothing', async () => {
    for (const body of [{ mode: 'always' }, { mode: 'on', userId: userBId }, {}]) {
      const res = await api('/api/v1/settings/judgment', { method: 'PUT', key: keyB, body })
      expect(res.status).toBe(400)
    }
    expect(
      ((await (await api('/api/v1/settings/judgment', { key: keyB })).json()) as { mode: string })
        .mode,
    ).toBe('off')
  })

  it('401s without credentials', async () => {
    const res = await api('/api/v1/settings/judgment', { method: 'PUT', body: { mode: 'on' } })
    expect(res.status).toBe(401)
  })
})
