// SPDX-License-Identifier: Apache-2.0
// What happened to the memories a session was shown, since it was last told
// (issue #773, docs/concepts/session-continuity.mdx "Memory changes").
//
// The watermark is the STATE last delivered per memory, not an instant: a
// change is a difference between that state and the current one, so no clock or
// commit order can hide one. Delivering a change stores the new state in the
// same transaction, which makes delivery at-most-once: a response lost on the
// way back is not repeated.
//
// SQL ONLY — core validates and wraps this in withTenant(). It locks the
// session row, takes no advisory lock, and never touches the lease or the epoch.
import {
  type AgentSessionNaturalKey,
  MAX_SESSION_MEMORY_CHANGES,
  type SessionMemoryChange,
  type WatchedMemory,
} from '@3ngram/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { TenantTx } from './client.js'
import { newestRevisionEdge } from './memory-read.js'
import { agentSessions } from './schema/agent-sessions.js'
import { commitments, memories } from './schema/memory.js'
import { AgentSessionNotFoundError, naturalKeyPredicate, readByKey } from './session-lifecycle.js'

const SETTLED = ['archived', 'resolved', 'expired'] as const
type Settled = (typeof SETTLED)[number]
const isSettled = (state: string): state is Settled =>
  (SETTLED as readonly string[]).includes(state)

interface CurrentMemory {
  id: string
  topic: string
  state: string
  /** Set only when superseded, by the same rule as get_memories' supersededBy. */
  successorId: string | null
}

async function readCurrent(tx: TenantTx, userId: string, ids: string[]): Promise<CurrentMemory[]> {
  const successor = newestRevisionEdge(tx)
  const rows = await tx
    .select({
      id: memories.id,
      topic: memories.topic,
      status: memories.status,
      validTo: memories.validTo,
      commitmentStatus: commitments.status,
      successorId: successor.successorId,
    })
    .from(memories)
    .leftJoin(
      commitments,
      and(eq(commitments.userId, memories.userId), eq(commitments.memoryId, memories.id)),
    )
    .leftJoinLateral(successor, sql`true`)
    .where(and(eq(memories.userId, userId), inArray(memories.id, ids)))
  return rows.map((row) => {
    const archived = row.status === 'archived'
    return {
      id: row.id,
      topic: row.topic,
      state: archived ? 'archived' : (row.commitmentStatus ?? 'active'),
      successorId: archived || row.validTo === null ? null : row.successorId,
    }
  })
}

/**
 * The given memories and every successor on the way to each chain's end, in one
 * statement however long a chain is. UNION drops repeats, so it always ends.
 * The step rule is readCurrent's: only a live-status row with closed validity
 * is superseded, by its newest revision edge.
 */
async function walkChains(tx: TenantTx, userId: string, ids: string[]): Promise<string[]> {
  const result = await tx.execute<{ id: string }>(sql`
    WITH RECURSIVE walk(id) AS (
      SELECT unnest(${sql.param(ids)}::uuid[])
      UNION
      SELECT successor.from_id
      FROM walk
      JOIN memories m ON m.user_id = ${userId}::uuid AND m.id = walk.id
        AND m.status <> 'archived' AND m.valid_to IS NOT NULL
      CROSS JOIN LATERAL (
        SELECT e.from_id FROM memory_edges e
        WHERE e.user_id = m.user_id AND e.to_id = m.id
          AND e.edge_type IN ('supersedes', 'updates')
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 1
      ) successor
    )
    SELECT id FROM walk`)
  return result.rows.map(({ id }) => id)
}

/** Everything {@link chainEnd} needs, by id. */
async function readChains(tx: TenantTx, userId: string, ids: string[]) {
  const known = new Map<string, CurrentMemory>()
  let next = ids
  // A second round runs only when a revision committed between the two reads.
  while (next.length > 0) {
    const found = await readCurrent(tx, userId, await walkChains(tx, userId, next))
    for (const row of found) known.set(row.id, row)
    next = found
      .map(({ successorId }) => successorId)
      .filter((id): id is string => id !== null && !known.has(id))
  }
  return known
}

function chainEnd(known: Map<string, CurrentMemory>, start: CurrentMemory): CurrentMemory {
  let end = start
  const seen = new Set([start.id])
  while (end.successorId !== null && !seen.has(end.successorId)) {
    const next = known.get(end.successorId)
    if (next === undefined) break
    seen.add(next.id)
    end = next
  }
  return end
}

function changeOf(
  watched: WatchedMemory,
  current: CurrentMemory,
  end: CurrentMemory,
): SessionMemoryChange | undefined {
  const base = { memoryId: current.id, topic: current.topic, successor: null }
  if (end.id !== current.id) {
    return {
      ...base,
      kind: 'superseded',
      successor: { id: end.id, topic: end.topic, state: end.state },
    }
  }
  if (current.state === watched.state) return undefined
  if (isSettled(current.state)) return { ...base, kind: current.state }
  return isSettled(watched.state) ? { ...base, kind: 'reopened' } : undefined
}

export interface SessionChangesResult {
  sessionRunId: string
  tracked: boolean
  changes: SessionMemoryChange[]
  remaining: number
}

/**
 * Take the undelivered changes, at most {@link MAX_SESSION_MEMORY_CHANGES}, and
 * advance the watermark past exactly those. A superseded memory is replaced on
 * the watermark by its successor, so a later change to the successor is
 * delivered too. A move between live states (open to waiting) is stored but
 * is not a change. An id with no row is left alone.
 */
export async function takeSessionChanges(
  tx: TenantTx,
  userId: string,
  key: AgentSessionNaturalKey,
): Promise<SessionChangesResult> {
  const row = await readByKey(tx, userId, key, { forUpdate: true })
  if (row === undefined) throw new AgentSessionNotFoundError(key)
  const watched = row.watchedMemories
  if (watched === null) {
    return { sessionRunId: row.id, tracked: false, changes: [], remaining: 0 }
  }

  const known = await readChains(
    tx,
    userId,
    watched.map(({ id }) => id),
  )
  const changes: SessionMemoryChange[] = []
  const next = new Map<string, WatchedMemory>()
  let remaining = 0
  for (const entry of watched) {
    const current = known.get(entry.id)
    const end = current && chainEnd(known, current)
    const change = current && end && changeOf(entry, current, end)
    if (change !== undefined && changes.length >= MAX_SESSION_MEMORY_CHANGES) {
      remaining += 1
      next.set(entry.id, entry)
      continue
    }
    if (change !== undefined) changes.push(change)
    const after = end === undefined ? entry : { id: end.id, state: end.state }
    // Two memories merged into one successor leave one entry. An entry held
    // back above keeps its older state, or its change would be lost.
    if (!next.has(after.id)) next.set(after.id, after)
  }

  const updated = [...next.values()]
  if (JSON.stringify(updated) !== JSON.stringify(watched)) {
    await tx
      .update(agentSessions)
      .set({ watchedMemories: updated })
      .where(naturalKeyPredicate(userId, key))
  }
  return { sessionRunId: row.id, tracked: true, changes, remaining }
}
