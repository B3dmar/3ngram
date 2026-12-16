// SPDX-License-Identifier: Apache-2.0

import { InputError } from './reads.ts'
import type { CommitmentStatus, MemoryType } from './seed.ts'
import { type Account, addMemory, isLive, logWrite, type Memory, type Store } from './store.ts'

// The memory writes: remember, revise and resolve. Each one that succeeds is
// applied to the account and appended to the store's write log, which is how
// a test counts the writes a procedure made. A refused write is not logged.

type Filing = { scope?: string; project?: string; tags?: string[] }

export type RememberInput = Filing & {
  memoryType: MemoryType
  topic: string
  content: string
  dueAt?: string | null
}

export type ReviseInput = Filing & {
  predecessorId?: string
  kind?: 'archive' | 'reaffirm' | 'move'
  memoryIds?: string[]
  memoryType?: MemoryType
  topic?: string
  content?: string
  edgeIntent?: 'supersedes' | 'updates'
}

export type ResolveInput = { memoryId: string; status: CommitmentStatus }

const MEMORY_TYPES: readonly string[] = [
  'decision',
  'commitment',
  'blocker',
  'fact',
  'preference',
  'pattern',
  'note',
  'event',
]
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SCOPE = /^[a-z0-9][a-z0-9-]*$/

// The hosted commitment state machine (COMMITMENT_TRANSITIONS in
// packages/schema): an illegal transition is refused, never applied.
const TRANSITIONS: Record<CommitmentStatus, readonly CommitmentStatus[]> = {
  open: ['waiting', 'resolved', 'expired'],
  waiting: ['open', 'resolved', 'expired'],
  resolved: ['open'],
  expired: ['open'],
}

function memoryType(value: unknown): MemoryType {
  if (typeof value !== 'string' || !MEMORY_TYPES.includes(value)) {
    throw new InputError('memoryType is not a memory type')
  }
  return value as MemoryType
}

function uuid(value: unknown, name: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new InputError(`${name} is not a uuid`)
  return value
}

function filing(input: Filing): void {
  if (input.scope !== undefined && !SCOPE.test(input.scope)) throw new InputError('invalid scope')
  if (input.project !== undefined && (input.project.length < 1 || input.project.length > 256)) {
    throw new InputError('invalid project')
  }
}

function header(m: Memory): object {
  return { id: m.id, memoryType: m.memoryType, topic: m.topic, scope: m.scope, project: m.project }
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new InputError(`${name} is required`)
  return value
}

export function remember(store: Store, account: Account, input: RememberInput): object {
  filing(input)
  const m = addMemory(account, {
    memoryType: memoryType(input.memoryType),
    topic: required(input.topic, 'topic'),
    content: required(input.content, 'content'),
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

function supersede(store: Store, account: Account, input: ReviseInput, old: Memory): object {
  if (!isLive(old)) throw new InputError('predecessor is not live')
  filing(input)
  const next = addMemory(account, {
    memoryType: memoryType(input.memoryType),
    topic: required(input.topic, 'topic'),
    content: required(input.content, 'content'),
    scope: input.scope ?? old.scope,
    project: input.project ?? old.project,
    tags: input.tags ?? old.tags,
  })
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
  m.status = 'archived'
  return { memoryId: id, outcome: 'archived' }
}

function reaffirmOne(m: Memory | undefined, id: string): Outcome {
  if (!m) return { memoryId: id, outcome: 'rejected', reason: 'not_found' }
  if (m.supersededBy) return { memoryId: id, outcome: 'rejected', reason: 'superseded' }
  if (m.status === 'archived') return { memoryId: id, outcome: 'rejected', reason: 'archived' }
  m.reviewedAt = new Date().toISOString()
  return { memoryId: id, outcome: 'reaffirmed' }
}

/** Archive or reaffirm: each id gets its own outcome; only changed ids are logged. */
function dispose(store: Store, account: Account, input: ReviseInput): object {
  const ids = input.memoryIds ?? []
  if (ids.length === 0) throw new InputError('memoryIds is required')
  const one = input.kind === 'archive' ? archiveOne : reaffirmOne
  const outcomes = ids.map((id) => one(account.memories.get(id), id))
  const changed = outcomes.filter((o) => o.outcome === 'archived' || o.outcome === 'reaffirmed')
  if (changed.length > 0)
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
  const old = account.memories.get(uuid(input.predecessorId, 'predecessorId'))
  if (!old) throw new InputError('predecessor not found')
  if (input.kind === 'move') {
    filing(input)
    old.scope = input.scope ?? old.scope
    old.project = input.project ?? old.project
    old.tags = input.tags ?? old.tags
    logWrite(store, account, 'revise', [old.id])
    return { memory: header(old), embedded: 'off' }
  }
  return supersede(store, account, input, old)
}

/**
 * A commitment moves along the hosted state machine; a blocker is archived
 * whatever status is passed, and the result reports `archived`.
 */
export function resolve(store: Store, account: Account, input: ResolveInput): object {
  const m = account.memories.get(uuid(input.memoryId, 'memoryId'))
  if (m?.memoryType === 'blocker') {
    if (m.status === 'archived' || m.supersededBy) throw new InputError('blocker is not active')
    m.status = 'archived'
    logWrite(store, account, 'resolve', [m.id])
    return { commitmentId: m.id, status: 'archived' }
  }
  if (!m?.commitment) throw new InputError('not a commitment or blocker of this account')
  if (!TRANSITIONS[m.commitment.status].includes(input.status)) {
    throw new InputError(`illegal transition ${m.commitment.status} -> ${input.status}`)
  }
  m.commitment.status = input.status
  logWrite(store, account, 'resolve', [m.id])
  return { commitmentId: m.commitment.id, status: input.status }
}
