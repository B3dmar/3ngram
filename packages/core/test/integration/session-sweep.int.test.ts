// SPDX-License-Identifier: Apache-2.0
// The lease sweep against a real database.
//
// The sweep must close crashed sessions and never touch a live or ended one.
import { closeDb } from '@3ngram/db'
import { SESSION_LEASE_MS, SESSION_SWEEP_GRACE_MS } from '@3ngram/schema'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
} from '../../../db/test/integration/helpers.js'
import { dbSessionSweepRepo, sweepSessions } from '../../src/admin/session-sweep.js'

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
      (user_id, agent, session_id, source, selector, opened_at, last_seen_at, closed_at)
     VALUES ($1, 'claude-code', $2, 'startup', '{"kind":"all"}', $3, $3, $4)
     RETURNING id`,
    [user, sessionId, lastSeenAt, closedAt],
  )
  return (result.rows[0] as { id: string }).id
}

async function closedAt(id: string): Promise<Date | null> {
  const result = await ownerPool.query('SELECT closed_at FROM agent_sessions WHERE id = $1', [id])
  return (result.rows[0] as { closed_at: Date | null }).closed_at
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
  it('closes crashed runs and leaves ended and live ones alone', async () => {
    const crashed = await seedSession('crashed', QUIET, null)
    const ended = await seedSession('ended', RECENT, RECENT)
    const live = await seedSession('live', NOW, null)

    const result = await sweepSessions(dbSessionSweepRepo(), NOW)

    expect(result).toMatchObject({ implicitlyClosed: 1 })
    expect(await closedAt(crashed)).not.toBeNull()
    expect(await closedAt(ended)).toEqual(RECENT)
    expect(await closedAt(live)).toBeNull()
  })
})
