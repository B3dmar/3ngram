// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto'
import { searchQuerySchema } from '@3ngram/schema'
import { briefing, InputError, memoryDetail, type Selector } from './reads.ts'
import { type SearchInput, search } from './search.ts'
import { type Account, accountByApiKey, type Store } from './store.ts'

// The REST calls `3ngram-hook` makes, answered for the account its X-API-Key
// names (THREENGRAM_API_BASE points the hook here). Session rows are kept
// apart from memory writes: opening, refreshing and closing one is never
// logged as a write. Routes the hook calls only behind an opt-in (the Stop
// nudge's triage and prompt) answer 404, which the hook treats as off.

export type RestReply = { status: number; body?: unknown }

function selectorFrom(q: URLSearchParams): Selector {
  const kind = q.get('kind') ?? 'all'
  const scope = q.get('scope') ?? ''
  const project = q.get('project') ?? ''
  if (kind === 'all') return { kind }
  if (kind === 'scope' && scope) return { kind, scope }
  if (kind === 'project' && project) return { kind, project }
  if (kind === 'scope_project' && scope && project) {
    return { kind, scope, project, includeUnscoped: q.get('includeUnscoped') === 'true' }
  }
  throw new InputError('invalid selector')
}

function positiveInt(value: string): number {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) throw new InputError('invalid sectionLimit')
  return n
}

function getBriefing(store: Store, account: Account, q: URLSearchParams): RestReply {
  const sections = q.get('sections')?.split(',')
  const limit = q.get('sectionLimit')
  const mode = q.get('mode') === 'full' ? 'full' : 'brief'
  return {
    status: 200,
    body: briefing(store, account, {
      selector: selectorFrom(q),
      mode,
      ...(sections && { sections }),
      ...(limit && { sectionLimit: positiveInt(limit) }),
    }),
  }
}

function history(account: Account, id: string): RestReply {
  const m = account.memories.get(id)
  if (!m) return { status: 404, body: { error: 'not_found' } }
  const identity = {
    id: m.id,
    memoryType: m.memoryType,
    topic: m.topic,
    project: m.project,
    scope: m.scope,
    status: m.status,
    validFrom: m.recordedAt,
    validTo: m.validTo,
    recordedAt: m.recordedAt,
    createdAt: m.recordedAt,
    isCurrent: m.supersededBy === null && m.status === 'active',
    lifecycleState: m.supersededBy
      ? 'superseded'
      : m.status === 'archived'
        ? 'archived'
        : 'current',
  }
  return {
    status: 200,
    body: {
      memory: identity,
      lineage: { nodes: [identity], edges: [], truncated: false },
      directRelationships: { predecessors: [], successors: [], truncated: false },
      auditEvents: [],
      eventsTruncated: false,
      createdBySessionRunId: null,
      lastResolutionReason: null,
    },
  }
}

type SessionBody = { agent?: string; sessionId?: string }

function session(store: Store, account: Account, op: string, body: SessionBody): RestReply {
  const agent = body.agent ?? ''
  const sessionId = body.sessionId ?? ''
  const row = store.sessions.find(
    (s) => s.account === account.id && s.agent === agent && s.sessionId === sessionId,
  )
  if (op === 'open') {
    if (row)
      return {
        status: 200,
        body: { sessionRunId: row.runId, activationEpoch: 1, created: false, reopened: false },
      }
    const runId = randomUUID()
    store.sessions.push({ account: account.id, agent, sessionId, runId, closed: false })
    return {
      status: 200,
      body: { sessionRunId: runId, activationEpoch: 1, created: true, reopened: false },
    }
  }
  if (!row) return { status: 404, body: { error: 'not_found' } }
  if (op === 'heartbeat')
    return { status: 200, body: { sessionRunId: row.runId, resurrected: false } }
  row.closed = true
  return { status: 200, body: { sessionRunId: row.runId } }
}

/** Answers one REST request, or undefined when the path is not a REST route. */
export function handleRest(
  store: Store,
  method: string,
  url: URL,
  apiKey: string | undefined,
  body: unknown,
): RestReply | undefined {
  if (!url.pathname.startsWith('/api/v1/')) return undefined
  const account = accountByApiKey(store, apiKey)
  if (!account) return { status: 401, body: { error: 'unauthorized' } }
  const path = url.pathname.slice('/api/v1/'.length)
  const memory = /^memories\/([^/]+)(\/history)?$/.exec(path)
  if (method === 'GET' && path === 'me')
    return { status: 200, body: { id: account.id, email: account.email } }
  if (method === 'GET' && path === 'briefing') return getBriefing(store, account, url.searchParams)
  if (method === 'GET' && memory?.[2]) return history(account, memory[1] as string)
  if (method === 'GET' && memory) {
    const detail = memoryDetail(account, memory[1] as string)
    return detail ? { status: 200, body: detail } : { status: 404, body: { error: 'not_found' } }
  }
  if (method === 'GET' && path === 'proposals') {
    return { status: 200, body: { proposals: [], count: 0, totals: { edge: 0 }, hasMore: false } }
  }
  if (method === 'POST' && path === 'search') {
    // The hosted route parses the body with searchQuerySchema before searching.
    const query = searchQuerySchema.safeParse(body ?? {})
    if (!query.success) throw new InputError(query.error.issues.map((i) => i.message).join('; '))
    return { status: 200, body: search(account, query.data as SearchInput) }
  }
  const sessionOp = /^agent-sessions\/(open|heartbeat|close)$/.exec(path)
  if (method === 'POST' && sessionOp)
    return session(store, account, sessionOp[1] as string, (body ?? {}) as SessionBody)
  return { status: 404, body: { error: 'not_found' } }
}
