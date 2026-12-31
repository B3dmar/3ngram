// SPDX-License-Identifier: Apache-2.0
// The changes read (issue #773) against real writes, the runtime role and real
// RLS: every state here is produced by the function that produces it in
// production, so a change in how a revise or an archive is stored fails this.
import { MAX_SESSION_MEMORY_CHANGES } from '@3ngram/schema'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  AgentSessionNotFoundError,
  archiveMemory,
  closeDb,
  closeSession,
  openSession,
  readUserDataExport,
  reviseMemory,
  takeSessionChanges,
  transitionCommitment,
  withTenant,
  writeMemory,
} from '../../src/index.js'
import { closePools, ownerPool, resetDomainTables, seedUser } from './helpers.js'

const ACTOR = 'user_api' as const
const NOW = new Date('2026-12-31T12:00:00.000Z')
const KEY = { agent: 'claude-code', sessionId: 'conv-changes' }

let uid: string
let other: string

beforeEach(async () => {
  await resetDomainTables()
  uid = await seedUser('session-changes@test.local')
  other = await seedUser('session-changes-other@test.local')
})
afterAll(async () => {
  await resetDomainTables()
  await closeDb()
  await closePools()
})

const filing = { scope: 'work', project: '3ngram', tags: [], actorKind: ACTOR }

async function write(topic: string, memoryType: 'decision' | 'commitment' = 'decision') {
  const { id } = await writeMemory({
    ...filing,
    userId: uid,
    memoryType,
    topic,
    content: topic,
    contentHash: crypto.randomUUID(),
  })
  return id
}

async function revise(
  predecessorId: string,
  topic: string,
  memoryType: 'decision' | 'commitment' = 'decision',
) {
  const { id } = await reviseMemory({
    ...filing,
    userId: uid,
    predecessorId,
    memoryType,
    topic,
    content: topic,
    contentHash: crypto.randomUUID(),
    edgeType: 'supersedes',
  })
  return id
}

async function settle(memoryId: string, to: 'open' | 'waiting' | 'resolved') {
  const found = await ownerPool.query('SELECT id FROM commitments WHERE memory_id = $1', [memoryId])
  await transitionCommitment({ userId: uid, commitmentId: found.rows[0].id, to, actorKind: ACTOR })
}

const open = (
  watchedMemories?: Array<{ id: string; state: string }>,
  source: 'startup' | 'resume' = 'startup',
) =>
  withTenant(uid, (tx) =>
    openSession(tx, uid, { ...KEY, source, selector: { kind: 'all' }, watchedMemories }, NOW),
  )
const take = (userId = uid) => withTenant(userId, (tx) => takeSessionChanges(tx, userId, KEY))
const none = { tracked: true, changes: [], remaining: 0 }

describe('takeSessionChanges', () => {
  it('delivers each kind once, with the successor of a superseded memory', async () => {
    const [kept, superseded, archived] = [await write('kept'), await write('old'), await write('a')]
    const done = await write('ship it', 'commitment')
    await open([
      { id: kept, state: 'active' },
      { id: superseded, state: 'active' },
      { id: archived, state: 'active' },
      { id: done, state: 'open' },
    ])
    expect(await take()).toMatchObject(none)

    const successor = await revise(superseded, 'new')
    await archiveMemory(uid, archived, ACTOR)
    await settle(done, 'resolved')

    const taken = await take()
    expect(taken).toMatchObject({ tracked: true, remaining: 0 })
    expect(taken.changes).toEqual([
      {
        memoryId: superseded,
        topic: 'old',
        kind: 'superseded',
        successor: { id: successor, topic: 'new', state: 'active' },
      },
      { memoryId: archived, topic: 'a', kind: 'archived', successor: null },
      { memoryId: done, topic: 'ship it', kind: 'resolved', successor: null },
    ])
    expect(await take()).toMatchObject(none)
  })

  it('names the end of a revision chain and then follows that successor', async () => {
    const first = await write('v1', 'commitment')
    await open([{ id: first, state: 'open' }])
    const third = await revise(await revise(first, 'v2', 'commitment'), 'v3', 'commitment')

    expect((await take()).changes).toEqual([
      {
        memoryId: first,
        topic: 'v1',
        kind: 'superseded',
        successor: { id: third, topic: 'v3', state: 'open' },
      },
    ])
    await settle(third, 'resolved')
    expect((await take()).changes).toEqual([
      { memoryId: third, topic: 'v3', kind: 'resolved', successor: null },
    ])
  })

  it('names the current end however long the chain is', async () => {
    const first = await write('v0')
    await open([{ id: first, state: 'active' }])
    let last = first
    for (let i = 1; i <= 25; i++) last = await revise(last, `v${i}`)
    const { changes, remaining } = await take()
    expect(changes.map(({ successor }) => successor)).toEqual([
      { id: last, topic: 'v25', state: 'active' },
    ])
    expect(remaining).toBe(0)
    expect(await take()).toMatchObject(none)
  })

  it('counts a memory once, however often or in whatever case its id was sent', async () => {
    const id = await write('twice')
    await open([
      { id, state: 'active' },
      { id: id.toUpperCase(), state: 'active' },
      { id, state: 'active' },
    ])
    await archiveMemory(uid, id, ACTOR)
    expect((await take()).changes).toHaveLength(1)
    expect(await take()).toMatchObject(none)
  })

  it('stops tracking when a new activation brings a briefing without a list', async () => {
    const id = await write('previous activation')
    await open([{ id, state: 'active' }])
    await withTenant(uid, (tx) => closeSession(tx, uid, KEY, NOW))
    await open(undefined, 'startup')
    expect(await take()).toMatchObject({ tracked: false })
  })

  it('reports a reopened commitment, but not a move between live states', async () => {
    const id = await write('c', 'commitment')
    await open([{ id, state: 'open' }])
    await settle(id, 'waiting')
    expect(await take()).toMatchObject(none)
    await settle(id, 'resolved')
    expect((await take()).changes.map(({ kind }) => kind)).toEqual(['resolved'])
    await settle(id, 'open')
    expect((await take()).changes.map(({ kind }) => kind)).toEqual(['reopened'])
  })

  it('holds back what the cap leaves out and delivers it next time', async () => {
    const ids: string[] = []
    for (let i = 0; i < MAX_SESSION_MEMORY_CHANGES + 2; i++) ids.push(await write(`m${i}`))
    await open(ids.map((id) => ({ id, state: 'active' })))
    for (const id of ids) await archiveMemory(uid, id, ACTOR)

    const first = await take()
    const second = await take()
    expect([first.changes.length, first.remaining]).toEqual([MAX_SESSION_MEMORY_CHANGES, 2])
    expect([second.changes.length, second.remaining]).toEqual([2, 0])
    expect([...first.changes, ...second.changes].map(({ memoryId }) => memoryId)).toEqual(ids)
  })

  it('delivers a change to only one of two concurrent reads', async () => {
    const id = await write('raced')
    await open([{ id, state: 'active' }])
    await archiveMemory(uid, id, ACTOR)
    const taken = await Promise.all([take(), take(), take()])
    expect(taken.flatMap(({ changes }) => changes)).toHaveLength(1)
  })

  it('says a run is not tracked until an open brings a watermark', async () => {
    const id = await write('late')
    await open()
    expect(await take()).toMatchObject({ tracked: false, changes: [], remaining: 0 })
    // A resume fills a missing watermark, and never replaces one.
    await open([{ id, state: 'active' }], 'resume')
    await archiveMemory(uid, id, ACTOR)
    await open([{ id, state: 'archived' }], 'resume')
    expect((await take()).changes).toHaveLength(1)
  })

  it('leaves the lease and the epoch alone', async () => {
    const id = await write('quiet')
    const { row } = await open([{ id, state: 'active' }])
    await archiveMemory(uid, id, ACTOR)
    await take()
    const exported = await withTenant(uid, (tx) => readUserDataExport(tx, uid))
    expect(exported?.agentSessions).toEqual([
      expect.objectContaining({
        lastSeenAt: row.lastSeenAt,
        activationEpoch: 1,
        watchedMemories: [{ id, state: 'archived' }],
      }),
    ])
  })

  it('hides other accounts: their session is absent, and so are their memories', async () => {
    const foreign = await write('mine')
    await open([{ id: foreign, state: 'active' }])
    await expect(take(other)).rejects.toBeInstanceOf(AgentSessionNotFoundError)

    await withTenant(other, (tx) =>
      openSession(
        tx,
        other,
        {
          ...KEY,
          source: 'startup',
          selector: { kind: 'all' },
          watchedMemories: [{ id: foreign, state: 'active' }],
        },
        NOW,
      ),
    )
    await archiveMemory(uid, foreign, ACTOR)
    expect(await take(other)).toMatchObject(none)
  })
})
