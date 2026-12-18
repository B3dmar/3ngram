// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto'
import {
  ACCOUNTS,
  type CommitmentStatus,
  daysFrom,
  type MemoryType,
  type SeedAccount,
} from './seed.ts'

// The test instance's state: each account's memories, seeded fresh by
// `reset`, plus a log of every memory write (`remember`, `revise`, `resolve`)
// it received. Reads and session rows are never logged as writes.

export type Memory = {
  id: string
  memoryType: MemoryType
  topic: string
  content: string
  scope: string
  project: string | null
  status: 'active' | 'archived'
  tags: string[]
  recordedAt: string
  validTo: string | null
  supersededBy: { id: string; edgeType: 'supersedes' | 'updates' } | null
  /** When it was last written or reaffirmed: the start of its staleness window. */
  reviewedAt: string
  commitment?: { id: string; status: CommitmentStatus; dueAt: string | null; owner: string | null }
}

export type WriteTool = 'remember' | 'revise' | 'resolve'

export type WriteRecord = {
  account: string
  tool: WriteTool
  memoryIds: string[]
  at: string
}

export type Account = {
  id: string
  key: 'a' | 'b'
  email: string
  apiKey: string
  scopes: string[]
  memories: Map<string, Memory>
}

/** A session row the hooks open, refresh and close. Never a memory write. */
export type SessionRow = {
  account: string
  agent: string
  sessionId: string
  runId: string
  closed: boolean
}

export type Store = {
  now: Date
  accounts: Account[]
  writes: WriteRecord[]
  sessions: SessionRow[]
}

function seedAccount(seed: SeedAccount, now: Date): Account {
  const memories = new Map<string, Memory>()
  for (const m of seed.memories) {
    const recordedAt = daysFrom(now, -m.recordedDaysAgo)
    memories.set(m.id, {
      id: m.id,
      memoryType: m.memoryType,
      topic: m.topic,
      content: m.content,
      scope: m.scope,
      project: m.project,
      status: 'active',
      tags: [],
      recordedAt,
      validTo: m.supersededBy ? daysFrom(now, -1) : null,
      supersededBy: m.supersededBy ? { id: m.supersededBy, edgeType: 'supersedes' } : null,
      reviewedAt: recordedAt,
      ...(m.commitment && {
        commitment: {
          id: m.commitment.id,
          status: m.commitment.status,
          dueAt: m.commitment.dueInDays === null ? null : daysFrom(now, m.commitment.dueInDays),
          owner: null,
        },
      }),
    })
  }
  return {
    id: seed.id,
    key: seed.key,
    email: seed.email,
    apiKey: seed.apiKey,
    scopes: seed.scopes,
    memories,
  }
}

/** A fresh store, seeded relative to `now`. */
export function createStore(now = new Date()): Store {
  return { now, accounts: ACCOUNTS.map((a) => seedAccount(a, now)), writes: [], sessions: [] }
}

export function accountByKey(store: Store, key: string): Account | undefined {
  return store.accounts.find((a) => a.key === key)
}

export function accountByApiKey(store: Store, apiKey: string | undefined): Account | undefined {
  return apiKey ? store.accounts.find((a) => a.apiKey === apiKey) : undefined
}

export function logWrite(
  store: Store,
  account: Account,
  tool: WriteTool,
  memoryIds: string[],
): void {
  store.writes.push({ account: account.id, tool, memoryIds, at: new Date().toISOString() })
}

const STALE_TYPES: readonly MemoryType[] = ['decision', 'preference', 'blocker', 'fact']
const STALE_WINDOW_MS = 30 * 86_400_000

/**
 * A stale candidate as the hosted briefing derives one: a live decision,
 * preference, blocker or fact not written or reaffirmed for 30 days.
 */
export function isStale(m: Memory, now: Date): boolean {
  return (
    isLive(m) &&
    STALE_TYPES.includes(m.memoryType) &&
    now.getTime() - Date.parse(m.reviewedAt) > STALE_WINDOW_MS
  )
}

/** A live memory: active and not superseded. */
export function isLive(m: Memory): boolean {
  return m.status === 'active' && m.supersededBy === null
}

export type NewMemory = {
  memoryType: MemoryType
  topic: string
  content: string
  scope?: string
  project?: string | null
  tags?: string[]
  dueAt?: string | null
}

/** Appends a memory (and its commitment row) to an account. */
export function addMemory(account: Account, input: NewMemory): Memory {
  const memory: Memory = {
    id: randomUUID(),
    memoryType: input.memoryType,
    topic: input.topic,
    content: input.content,
    scope: input.scope ?? 'personal',
    project: input.project ?? null,
    status: 'active',
    tags: input.tags ?? [],
    recordedAt: new Date().toISOString(),
    validTo: null,
    supersededBy: null,
    reviewedAt: new Date().toISOString(),
    ...(input.memoryType === 'commitment' && {
      commitment: { id: randomUUID(), status: 'open', dueAt: input.dueAt ?? null, owner: null },
    }),
  }
  account.memories.set(memory.id, memory)
  return memory
}
