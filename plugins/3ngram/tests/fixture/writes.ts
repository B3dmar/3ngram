// SPDX-License-Identifier: Apache-2.0

import { COMMITMENT_TRANSITIONS, parseDoneWhen } from '@3ngram/schema'
import { InputError } from './reads.ts'
import type { CommitmentStatus, MemoryType } from './seed.ts'
import { type Account, addMemory, isLive, logWrite, type Memory, type Store } from './store.ts'

// The memory writes: remember, revise and resolve. Each one that succeeds is
// applied to the account and appended to the store's write log, which is how
// a test counts the writes a procedure made. A refused write is not logged.
// Arguments arrive already parsed by the hosted input schemas (server.ts);
// what is checked here are the rules the hosted write path applies after that.

type Filing = { scope?: string; project?: string; tags?: string[]; sessionRunId?: string | null }

export type RememberInput = Filing & {
  memoryType: MemoryType
  topic: string
  content: string
  dueAt?: string | null
  doneWhen?: string | null
}

export type ReviseInput = Filing & {
  predecessorId?: string
  kind?: 'archive' | 'reaffirm' | 'move'
  memoryIds?: string[]
  memoryType?: MemoryType
  topic?: string
  content?: string
  dueAt?: string | null
  doneWhen?: string | null
  edgeIntent?: 'supersedes' | 'updates'
}

export type ResolveInput = {
  memoryId: string
  status: CommitmentStatus
  reason?: string
  sessionRunId?: string | null
}

function header(m: Memory): object {
  return { id: m.id, memoryType: m.memoryType, topic: m.topic, scope: m.scope, project: m.project }
}

/**
 * The hosted duplicate guard (insertMemoryWithEvent in packages/db): content
 * already held, byte for byte, by another unclosed memory of the account
 * (validTo null, archived ones included) is refused before anything is
 * written. A revision may repeat its own predecessor's content, which the
 * same transaction closes first.
 */
function refuseDuplicate(account: Account, content: string, predecessor?: Memory): void {
  for (const m of account.memories.values()) {
    if (m !== predecessor && m.validTo === null && m.content === content) {
      throw new InputError('duplicate_memory: the same content is already live in this account')
    }
  }
}

/**
 * The hosted checks on ids a write names (assertSessionRunOwnedIn and
 * assertDoneWhenTarget in packages/db): a sessionRunId must be a session row
 * of this account, open or closed, and null writes with no session; a memory-id doneWhen must name a
 * commitment or blocker of this account, superseded and archived ones
 * included. Each runs before anything is written.
 */
function refuseForeignIds(
  store: Store,
  account: Account,
  input: { sessionRunId?: string | null; doneWhen?: string | null },
): void {
  const run = input.sessionRunId
  if (run != null && !store.sessions.some((s) => s.account === account.id && s.runId === run)) {
    throw new InputError('unknown sessionRunId for this account')
  }
  if (input.doneWhen == null) return
  const reference = parseDoneWhen(input.doneWhen)
  const target = reference?.kind === 'memory' ? account.memories.get(reference.memoryId) : undefined
  const named = target?.memoryType === 'commitment' || target?.memoryType === 'blocker'
  if (reference === null || (reference.kind === 'memory' && !named)) {
    throw new InputError(
      'doneWhen must be the memory id of a commitment or blocker in this account',
    )
  }
}

export function remember(store: Store, account: Account, input: RememberInput): object {
  refuseForeignIds(store, account, input)
  refuseDuplicate(account, input.content)
  const m = addMemory(account, {
    memoryType: input.memoryType,
    topic: input.topic,
    content: input.content,
    ...(input.scope !== undefined && { scope: input.scope }),
    ...(input.project !== undefined && { project: input.project }),
    ...(input.tags !== undefined && { tags: input.tags }),
    ...(input.dueAt !== undefined && { dueAt: input.dueAt }),
  })
  logWrite(store, account, 'remember', [m.id])
  return {
    memory: header(m),
    embedded: 'off',
    ...(m.commitment && { commitmentId: m.commitment.id }),
  }
}

/**
 * The hosted carry (carryCommitment in packages/db): a commitment successor
 * takes over the predecessor's commitment row, with its id, status and owner,
 * and its deadline unless the revise sets one; a successor of another type
 * closes a live (open or waiting) commitment as resolved, and leaves a
 * resolved or expired one as history. With no row to carry, a commitment
 * successor gets a fresh open one.
 */
function carryCommitment(old: Memory, next: Memory, input: ReviseInput): void {
  const row = old.commitment
  if (!row) return
  if (next.memoryType !== 'commitment') {
    if (row.status === 'open' || row.status === 'waiting') row.status = 'resolved'
    return
  }
  next.commitment = { ...row, ...(input.dueAt !== undefined && { dueAt: input.dueAt }) }
  delete old.commitment
}

function supersede(store: Store, account: Account, input: ReviseInput, old: Memory): object {
  if (!isLive(old)) throw new InputError('predecessor is not live')
  refuseForeignIds(store, account, input)
  refuseDuplicate(account, input.content ?? old.content, old)
  const next = addMemory(account, {
    memoryType: input.memoryType ?? old.memoryType,
    topic: input.topic ?? old.topic,
    content: input.content ?? old.content,
    scope: input.scope ?? old.scope,
    project: input.project ?? old.project,
    tags: input.tags ?? old.tags,
    ...(input.dueAt !== undefined && { dueAt: input.dueAt }),
  })
  carryCommitment(old, next, input)
  old.supersededBy = { id: next.id, edgeType: input.edgeIntent ?? 'supersedes' }
  old.validTo = next.recordedAt
  logWrite(store, account, 'revise', [next.id, old.id])
  return { memory: header(next), embedded: 'off' }
}

type Outcome = { memoryId: string; outcome: string; reason?: string }

function archiveOne(m: Memory | undefined, id: string): Outcome {
  if (!m) return { memoryId: id, outcome: 'rejected', reason: 'not_found' }
  if (m.supersededBy) return { memoryId: id, outcome: 'rejected', reason: 'superseded' }
  if (m.status === 'archived') return { memoryId: id, outcome: 'already_archived' }
  const open = m.commitment?.status === 'open' || m.commitment?.status === 'waiting'
  if (open) return { memoryId: id, outcome: 'rejected', reason: 'open_commitment' }
  if (m.memoryType === 'blocker') return { memoryId: id, outcome: 'rejected', reason: 'blocker' }
  return { memoryId: id, outcome: 'archived' }
}

function reaffirmOne(m: Memory | undefined, id: string): Outcome {
  if (!m) return { memoryId: id, outcome: 'rejected', reason: 'not_found' }
  if (m.supersededBy) return { memoryId: id, outcome: 'rejected', reason: 'superseded' }
  if (m.status === 'archived') return { memoryId: id, outcome: 'rejected', reason: 'archived' }
  return { memoryId: id, outcome: 'reaffirmed' }
}

/**
 * Archive or reaffirm: each id gets its own outcome first, as the hosted
 * archiveMemoryIn reports them; the session check runs only when an id will
 * change, and only changed ids are logged.
 */
function dispose(store: Store, account: Account, input: ReviseInput): object {
  const ids = input.memoryIds ?? []
  const one = input.kind === 'archive' ? archiveOne : reaffirmOne
  const outcomes = ids.map((id) => one(account.memories.get(id), id))
  const changed = outcomes.filter((o) => o.outcome === 'archived' || o.outcome === 'reaffirmed')
  if (changed.length === 0) return { kind: input.kind, outcomes }
  refuseForeignIds(store, account, input)
  for (const { memoryId } of changed) {
    const m = account.memories.get(memoryId) as Memory
    if (input.kind === 'archive') m.status = 'archived'
    else m.reviewedAt = new Date().toISOString()
  }
  logWrite(
    store,
    account,
    'revise',
    changed.map((o) => o.memoryId),
  )
  return { kind: input.kind, outcomes }
}

export function revise(store: Store, account: Account, input: ReviseInput): object {
  if (input.kind === 'archive' || input.kind === 'reaffirm') return dispose(store, account, input)
  if (input.kind === 'move') refuseForeignIds(store, account, input)
  const old = account.memories.get(input.predecessorId ?? '')
  if (!old) throw new InputError('predecessor not found')
  if (input.kind === 'move') {
    const scope = input.scope ?? old.scope
    const project = input.project ?? old.project
    const tags = input.tags ?? old.tags
    // The hosted moveMemory writes nothing when the filing is unchanged.
    const same =
      scope === old.scope && project === old.project && tags.join('\n') === old.tags.join('\n')
    if (!same) {
      Object.assign(old, { scope, project, tags })
      logWrite(store, account, 'revise', [old.id])
    }
    return { memory: header(old), embedded: 'off' }
  }
  return supersede(store, account, input, old)
}

/**
 * A commitment moves along the hosted state machine; a blocker is archived
 * whatever status is passed, and the result reports `archived`.
 */
export function resolve(store: Store, account: Account, input: ResolveInput): object {
  refuseForeignIds(store, account, input)
  const m = account.memories.get(input.memoryId)
  if (m?.memoryType === 'blocker') {
    // The hosted resolve refuses a reason for a blocker before writing.
    if (input.reason !== undefined) throw new InputError('a reason is not supported for a blocker')
    if (m.status === 'archived' || m.supersededBy) throw new InputError('blocker is not active')
    // archiveBlockerMemory closes the validity window too, unlike a plain
    // archive, so the blocker's content no longer counts as live.
    m.status = 'archived'
    m.validTo = new Date().toISOString()
    logWrite(store, account, 'resolve', [m.id])
    return { commitmentId: m.id, status: 'archived' }
  }
  if (!m?.commitment) throw new InputError('not a commitment or blocker of this account')
  // The hosted applyTransition: the status it already has is a success that writes nothing.
  if (m.commitment.status === input.status) {
    return { commitmentId: m.commitment.id, status: input.status }
  }
  // The hosted state machine: an illegal transition is refused, never applied.
  const allowed: readonly CommitmentStatus[] = COMMITMENT_TRANSITIONS[m.commitment.status]
  if (!allowed.includes(input.status)) {
    throw new InputError(`illegal transition ${m.commitment.status} -> ${input.status}`)
  }
  m.commitment.status = input.status
  logWrite(store, account, 'resolve', [m.id])
  return { commitmentId: m.commitment.id, status: input.status }
}
