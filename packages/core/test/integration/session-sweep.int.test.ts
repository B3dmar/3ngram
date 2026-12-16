// SPDX-License-Identifier: Apache-2.0
// The lease sweep against a real database, with the closer off and on.
//
// The Stop heartbeat stores an excerpt whatever SESSION_CLOSER_ENABLED says, and
// the sweep is the only thing that clears it. So with the closer off the sweep
// must still close crashed sessions and clear excerpts, enqueue nothing, and
// never touch a live row.
import { closeDb } from '@3ngram/db'
import { SESSION_LEASE_MS, SESSION_SWEEP_GRACE_MS } from '@3ngram/schema'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
} from '../../../db/test/integration/helpers.js'
import {
  type CloserEnqueueRequest,
  dbSessionSweepRepo,
  sweepSessions,
} from '../../src/admin/session-sweep.js'

const NOW = new Date()
const QUIET = new Date(NOW.getTime() - SESSION_LEASE_MS - SESSION_SWEEP_GRACE_MS - 60_000)
const RECENT = new Date(NOW.getTime() - 60_000)

let user: string

/** One agent_sessions row; owner pool, because this is fixture setup. */
async function seedSession(
  sessionId: string,
  lastSeenAt: Date,
  closedAt: Date | null,
): Promise<string> {
  const result = await ownerPool.query(
    `INSERT INTO agent_sessions
      (user_id, agent, session_id, source, selector, opened_at, last_seen_at, closed_at,
       last_message_excerpt)
     VALUES ($1, 'claude-code', $2, 'startup', '{"kind":"all"}', $3, $3, $4, 'fixture excerpt')
     RETURNING id`,
    [user, sessionId, lastSeenAt, closedAt],
  )
  return (result.rows[0] as { id: string }).id
}

async function row(id: string): Promise<{ closed_at: Date | null; excerpt: string | null }> {
  const result = await ownerPool.query(
    'SELECT closed_at, last_message_excerpt AS excerpt FROM agent_sessions WHERE id = $1',
    [id],
  )
  return result.rows[0] as { closed_at: Date | null; excerpt: string | null }
}

beforeAll(async () => {
  user = await seedUser('session-sweep@test.local')
})
beforeEach(async () => {
  await resetDomainTables()
})
afterAll(async () => {
  await resetDomainTables()
  await closeDb()
  await closePools()
})

describe('sweepSessions with the db-backed repo', () => {
  it('with the closer off, closes and clears crashed and ended runs and leaves a live one', async () => {
    const crashed = await seedSession('crashed', QUIET, null)
    const ended = await seedSession('ended', RECENT, RECENT)
    const live = await seedSession('live', NOW, null)

    // No enqueue port: the default refuses, so an enqueue would fail the pass.
    const result = await sweepSessions(dbSessionSweepRepo(), NOW, { closerEnabled: false })

    expect(result).toMatchObject({ implicitlyClosed: 1, enqueued: 0, excerptsExpired: 2 })
    expect(await row(crashed)).toMatchObject({ excerpt: null })
    expect((await row(crashed)).closed_at).not.toBeNull()
    expect(await row(ended)).toMatchObject({ excerpt: null })
    expect(await row(live)).toEqual({ closed_at: null, excerpt: 'fixture excerpt' })
  })

  it('with the closer on, enqueues both runs and keeps excerpts inside the TTL', async () => {
    const crashed = await seedSession('crashed', QUIET, null)
    const ended = await seedSession('ended', RECENT, RECENT)
    const enqueued: CloserEnqueueRequest[] = []

    const result = await sweepSessions(
      dbSessionSweepRepo(async (request) => {
        enqueued.push(request)
      }),
      NOW,
    )

    expect(result).toMatchObject({ implicitlyClosed: 1, enqueued: 2, excerptsExpired: 0 })
    expect(enqueued.map((request) => request.sessionRunId).sort()).toEqual([crashed, ended].sort())
    expect(await row(crashed)).toMatchObject({ excerpt: 'fixture excerpt' })
    expect(await row(ended)).toMatchObject({ excerpt: 'fixture excerpt' })
  })
})
