// SPDX-License-Identifier: Apache-2.0

import { type Account, isLive, isStale, type Memory, type Store } from './store.ts'

// The read side of the test instance: what describe_environment, briefing,
// search and get_memories answer, in the shapes the hosted server's output
// schemas define (checked by spec/fixture-server.spec.ts).

export const TOOL_NAMES = [
  'describe_environment',
  'briefing',
  'search',
  'get_memories',
  'remember',
  'revise',
  'resolve',
] as const

const SECTIONS = [
  'commitments',
  'overdue',
  'blockers',
  'staleCandidates',
  'recentDecisions',
  'preferences',
] as const
type Section = (typeof SECTIONS)[number]

export type Selector =
  | { kind: 'all' }
  | { kind: 'scope'; scope: string }
  | { kind: 'project'; project: string }
  | { kind: 'scope_project'; scope: string; project: string; includeUnscoped?: boolean }

export class InputError extends Error {}

function live(account: Account): Memory[] {
  return [...account.memories.values()].filter(isLive)
}

export function describeEnvironment(store: Store, account: Account): object {
  const memories = [...account.memories.values()]
  const byType: Record<string, number> = {}
  const byStatus: Record<string, number> = {}
  for (const m of memories.filter(isLive)) {
    byType[m.memoryType] = (byType[m.memoryType] ?? 0) + 1
    if (m.commitment) byStatus[m.commitment.status] = (byStatus[m.commitment.status] ?? 0) + 1
  }
  const projects = [...new Set(live(account).flatMap((m) => (m.project ? [m.project] : [])))]
  return {
    capabilities: {
      tools: [...TOOL_NAMES],
      toolCount: TOOL_NAMES.length,
      version: 'test-instance',
    },
    scopes: account.scopes.map((name, i) => ({
      id: `0193f000-0000-7000-a000-${account.key}0000000000${i}`,
      name,
      aliases: [],
      createdAt: store.now.toISOString(),
    })),
    stats: {
      memoriesByType: byType,
      activeMemories: memories.filter(isLive).length,
      supersededMemories: memories.filter((m) => m.supersededBy !== null).length,
      archivedMemories: memories.filter((m) => m.status === 'archived').length,
      commitmentsByStatus: byStatus,
    },
    retrievalScopePolicy: { mode: 'off', scope: null },
    account: { id: account.id },
    facets: {
      scopes: [...new Set(live(account).map((m) => m.scope))].sort(),
      projects: projects.sort(),
      truncated: { scopes: false, projects: false },
    },
    writeScopePolicy: { mode: 'off', scope: null },
  }
}

function inSelector(m: Memory, s: Selector): boolean {
  switch (s.kind) {
    case 'all':
      return true
    case 'scope':
      return m.scope === s.scope
    case 'project':
      return m.project === s.project
    case 'scope_project':
      return (
        m.scope === s.scope &&
        (m.project === s.project || (s.includeUnscoped === true && m.project === null))
      )
  }
}

function commitmentItem(m: Memory, now: Date): object {
  const c = m.commitment as NonNullable<Memory['commitment']>
  return {
    id: c.id,
    memoryId: m.id,
    topic: m.topic,
    status: c.status,
    dueAt: c.dueAt,
    overdue: c.dueAt !== null && Date.parse(c.dueAt) < now.getTime(),
    owner: c.owner,
    scope: m.scope,
    project: m.project,
  }
}

function memoryItem(m: Memory): object {
  return {
    id: m.id,
    memoryType: m.memoryType,
    topic: m.topic,
    scope: m.scope,
    project: m.project,
    recordedAt: m.recordedAt,
    updatedAt: m.recordedAt,
  }
}

// The hosted section order (packages/db/src/briefing-read.ts), applied before
// the section limit: commitments by due date (nextSurfacingAt, which comes
// first on the hosted server, is not modelled), overdue by due date, blockers,
// decisions and preferences newest first, stale candidates by their project's
// second most recent UTC day with a write (any memory in `all`; one day alone
// ranks last), then its latest write, then least recently written or
// reaffirmed; ties by id.
function sectionRows(rows: Memory[], all: Memory[], name: Section, now: Date): object[] {
  const open = (m: Memory) => m.commitment?.status === 'open' || m.commitment?.status === 'waiting'
  const due = (m: Memory) => Date.parse(m.commitment?.dueAt ?? '9999-12-31T00:00:00Z')
  const byId = (x: Memory, y: Memory) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
  const byDue = (x: Memory, y: Memory) => due(x) - due(y) || byId(x, y)
  const newest = (x: Memory, y: Memory) =>
    Date.parse(y.recordedAt) - Date.parse(x.recordedAt) || byId(x, y)
  const group = (m: Memory) => JSON.stringify([m.scope, m.project])
  const writes = new Map<string, number[]>()
  for (const m of all) {
    writes.set(group(m), [...(writes.get(group(m)) ?? []), Date.parse(m.recordedAt)])
  }
  const lastWrite = (m: Memory) => Math.max(0, ...(writes.get(group(m)) ?? []))
  const activeDay = (m: Memory) => {
    const days = new Set((writes.get(group(m)) ?? []).map((at) => Math.floor(at / 86_400_000)))
    return [...days].sort((a, b) => b - a)[1] ?? -1
  }
  const byActivity = (x: Memory, y: Memory) =>
    activeDay(y) - activeDay(x) ||
    lastWrite(y) - lastWrite(x) ||
    group(x).localeCompare(group(y)) ||
    Date.parse(x.reviewedAt) - Date.parse(y.reviewedAt) ||
    byId(x, y)
  const ofType = (type: Memory['memoryType']) =>
    rows
      .filter((m) => m.memoryType === type)
      .sort(newest)
      .map(memoryItem)
  const pick: Record<Section, () => object[]> = {
    commitments: () =>
      rows
        .filter(open)
        .sort(byDue)
        .map((m) => commitmentItem(m, now)),
    overdue: () =>
      rows
        .filter((m) => open(m) && due(m) < now.getTime())
        .sort(byDue)
        .map((m) => commitmentItem(m, now)),
    blockers: () => ofType('blocker'),
    staleCandidates: () =>
      rows
        .filter((m) => isStale(m, now))
        .sort(byActivity)
        .map(memoryItem),
    recentDecisions: () => ofType('decision'),
    preferences: () => ofType('preference'),
  }
  return pick[name]()
}

export type BriefingInput = {
  selector: Selector
  mode?: 'brief' | 'full'
  sections?: string[]
  sectionLimit?: number
}

export function briefing(store: Store, account: Account, input: BriefingInput): object {
  const mode = input.mode ?? 'brief'
  // The hosted defaults: DEFAULT_BRIEFING_TOP (3) in brief mode, 25 in full mode.
  const limit = input.sectionLimit ?? (mode === 'full' ? 25 : 3)
  const wanted = input.sections ?? [...SECTIONS]
  if (wanted.some((s) => !SECTIONS.includes(s as Section))) throw new InputError('unknown section')
  const rows = live(account).filter((m) => inSelector(m, input.selector))
  const selector =
    input.selector.kind === 'scope_project'
      ? { ...input.selector, includeUnscoped: input.selector.includeUnscoped === true }
      : input.selector
  const written = [...account.memories.values()]
  const out: Record<string, unknown> = { selector, mode, generatedAt: store.now.toISOString() }
  for (const name of SECTIONS.filter((s) => wanted.includes(s))) {
    const all = sectionRows(rows, written, name, store.now)
    const items = all.slice(0, limit)
    out[name] = { count: all.length, items, hasMore: all.length > items.length }
  }
  return out
}

export function getMemories(account: Account, ids: string[]): object {
  const found = ids.flatMap((id) => {
    const m = account.memories.get(id)
    return m ? [m] : []
  })
  return {
    memories: found.map((m) => ({
      id: m.id,
      memoryType: m.memoryType,
      topic: m.topic,
      content: m.content,
      contentLength: m.content.length,
      truncated: false,
      scope: m.scope,
      project: m.project,
      status: m.status,
      supersededBy: m.supersededBy,
      tags: m.tags,
      validFrom: m.recordedAt,
      validTo: m.validTo,
      recordedAt: m.recordedAt,
      ...(m.commitment && { commitmentStatus: m.commitment.status }),
    })),
    count: found.length,
    notFound: ids.filter((id) => !account.memories.has(id)),
  }
}

/** GET /api/v1/memories/:id, as the REST route answers it. */
export function memoryDetail(account: Account, id: string): object | undefined {
  const m = account.memories.get(id)
  if (!m) return undefined
  return {
    id: m.id,
    memoryType: m.memoryType,
    topic: m.topic,
    content: m.content,
    scope: m.scope,
    project: m.project,
    status: m.status,
    ...(m.commitment && { commitmentStatus: m.commitment.status }),
    tags: m.tags,
    validFrom: m.recordedAt,
    validTo: m.validTo,
    recordedAt: m.recordedAt,
    createdAt: m.recordedAt,
  }
}
