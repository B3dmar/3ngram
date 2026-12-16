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

function header(m: Memory): object {
  return { id: m.id, memoryType: m.memoryType, topic: m.topic, scope: m.scope, project: m.project }
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new InputError(`${name} is required`)
  return value
}

export function remember(store: Store, account: Account, input: RememberInput): object {
  const m = addMemory(account, {
    memoryType: input.memoryType,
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
  const next = addMemory(account, {
    memoryType: required(input.memoryType, 'memoryType') as MemoryType,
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

function dispose(store: Store, account: Account, input: ReviseInput): object {
  const ids = input.memoryIds ?? []
  if (ids.length === 0) throw new InputError('memoryIds is required')
  const outcomes = ids.map((id) => {
    const m = account.memories.get(id)
    if (!m) return { memoryId: id, outcome: 'rejected', reason: 'not_found' }
    if (input.kind === 'reaffirm') return { memoryId: id, outcome: 'reaffirmed' }
    if (m.status === 'archived') return { memoryId: id, outcome: 'already_archived' }
    m.status = 'archived'
    return { memoryId: id, outcome: 'archived' }
  })
  logWrite(store, account, 'revise', ids)
  return { kind: input.kind, outcomes }
}

export function revise(store: Store, account: Account, input: ReviseInput): object {
  if (input.kind === 'archive' || input.kind === 'reaffirm') return dispose(store, account, input)
  const old = account.memories.get(required(input.predecessorId, 'predecessorId'))
  if (!old) throw new InputError('predecessor not found')
  if (input.kind === 'move') {
    old.scope = input.scope ?? old.scope
    old.project = input.project ?? old.project
    old.tags = input.tags ?? old.tags
    logWrite(store, account, 'revise', [old.id])
    return { memory: header(old), embedded: 'off' }
  }
  return supersede(store, account, input, old)
}

export function resolve(store: Store, account: Account, input: ResolveInput): object {
  const m = account.memories.get(required(input.memoryId, 'memoryId'))
  if (!m?.commitment) throw new InputError('not a commitment of this account')
  m.commitment.status = input.status
  logWrite(store, account, 'resolve', [m.id])
  return { commitmentId: m.commitment.id, status: input.status }
}
