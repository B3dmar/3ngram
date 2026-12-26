// SPDX-License-Identifier: Apache-2.0
// Migration 0060 (closer deprecation step 3, issue #673): every stored
// `agent_sessions.last_message_excerpt` is NULLed, FORCE ROW LEVEL SECURITY is
// back on afterwards, and the column itself is still there (a later release (#728) drops it).
//
// WHAT THE REPLAY PROVES. `agent_sessions` is FORCE RLS and its policy matches no
// row while `app.user_id` is unset, so an owner UPDATE that is NOT a superuser
// silently updates ZERO rows. CI's owner is a superuser, which would hide that
// and make a plain UPDATE look correct. So the replay below runs the shipped
// statements as a freshly created NOSUPERUSER table owner, inside one
// transaction that is always rolled back (CREATE ROLE and ALTER ... OWNER are
// transactional), and first shows that a plain UPDATE by that role clears nothing.
//
// WHAT IT CANNOT PROVE. It starts from a fully migrated database, so the rows
// are seeded AFTER 0060 already ran and the migration is replayed from its
// shipped .sql file (the 0037 backfill test does the same). The harness cannot
// stop the migrator at 0059, seed, and run 0060 for real.
import { readFileSync } from 'node:fs'
import { getTableColumns } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { agentSessions } from '../../src/schema/agent-sessions.js'
import { closePools, ownerPool, seedUser } from './helpers.js'

const STATEMENTS = readFileSync(
  new URL('../../migrations/0060_clear_session_excerpts.sql', import.meta.url),
  'utf8',
)
  .split('--> statement-breakpoint')
  .map((part) => part.trim())
  .filter((part) => part.length > 0)

const MIGRATOR = 'excerpt_clear_test_owner'

afterAll(closePools)

async function forceRls(conn: pg.Pool | pg.PoolClient): Promise<boolean> {
  const result = await conn.query(
    `SELECT relforcerowsecurity AS forced FROM pg_class
      WHERE relname = 'agent_sessions' AND relnamespace = 'public'::regnamespace`,
  )
  return (result.rows[0] as { forced: boolean }).forced
}

describe('migration 0060 clears session excerpts', () => {
  it('has the five statements the header describes, in order', () => {
    expect(STATEMENTS).toHaveLength(5)
    expect(STATEMENTS[0]).toContain("SET LOCAL lock_timeout = '5s'")
    expect(STATEMENTS[1]).toContain('NO FORCE ROW LEVEL SECURITY')
    expect(STATEMENTS[2]).toContain('SET "last_message_excerpt" = NULL')
    expect(STATEMENTS[3]).toContain('RAISE EXCEPTION')
    expect(STATEMENTS[4]).toContain('FORCE ROW LEVEL SECURITY')
    expect(STATEMENTS[4]).not.toContain('NO FORCE')
  })

  it('leaves FORCE ROW LEVEL SECURITY on after the migrations ran', async () => {
    expect(await forceRls(ownerPool)).toBe(true)
  })

  it('keeps the column in the database but out of the Drizzle schema', async () => {
    // The column drops in a later release (#728). Until then v1.18.0 code, which still names it,
    // runs against this schema, and v1.19.0 code must not (Drizzle INSERTs name
    // every column in the TS table).
    const result = await ownerPool.query(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'agent_sessions'
          AND column_name = 'last_message_excerpt'`,
    )
    expect(result.rows).toEqual([{ is_nullable: 'YES' }])
    expect(Object.keys(getTableColumns(agentSessions))).not.toContain('lastMessageExcerpt')
  })

  it('NULLs every excerpt as a non-superuser owner and restores FORCE', async () => {
    const userA = await seedUser(`excerpt-clear-a-${Date.now()}@example.test`)
    const userB = await seedUser(`excerpt-clear-b-${Date.now()}@example.test`)
    const conn = await ownerPool.connect()
    try {
      await conn.query('BEGIN')
      await conn.query(`CREATE ROLE ${MIGRATOR} NOSUPERUSER NOBYPASSRLS`)
      await conn.query(`ALTER TABLE agent_sessions OWNER TO ${MIGRATOR}`)
      for (const [user, sessionId, closed] of [
        [userA, 'open', null],
        [userA, 'closed', new Date()],
        [userB, 'other-tenant', null],
      ] as const) {
        await conn.query(
          `INSERT INTO agent_sessions
             (user_id, agent, session_id, source, selector, closed_at, last_message_excerpt)
           VALUES ($1, 'claude-code', $2, 'startup', '{"kind":"all"}', $3, 'stored excerpt')`,
          [user, sessionId, closed],
        )
      }
      const stored = () =>
        conn.query(
          `SELECT count(*)::int AS n FROM agent_sessions WHERE last_message_excerpt IS NOT NULL`,
        )

      await conn.query(`SET LOCAL ROLE ${MIGRATOR}`)

      // NEGATIVE CONTROL: with FORCE on, the owner's own plain UPDATE matches no
      // row, which is exactly the silent no-op the migration must not rely on.
      const plain = await conn.query(
        `UPDATE agent_sessions SET last_message_excerpt = NULL WHERE last_message_excerpt IS NOT NULL`,
      )
      expect(plain.rowCount).toBe(0)

      for (const statement of STATEMENTS) await conn.query(statement)
      expect(await forceRls(conn)).toBe(true)

      await conn.query('RESET ROLE')
      expect((await stored()).rows[0]).toEqual({ n: 0 })
      const rows = await conn.query(
        `SELECT count(*)::int AS n FROM agent_sessions WHERE user_id IN ($1, $2)`,
        [userA, userB],
      )
      // Cleared in every tenant, open and closed rows alike, and nothing deleted.
      expect(rows.rows[0]).toEqual({ n: 3 })
    } finally {
      await conn.query('ROLLBACK').catch(() => {})
      conn.release()
    }
    // The role and the ownership change were transactional.
    expect(await forceRls(ownerPool)).toBe(true)
    const left = await ownerPool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [MIGRATOR])
    expect(left.rows).toHaveLength(0)
  })

  it('fails the migration when a value survives the clear', async () => {
    const conn = await ownerPool.connect()
    try {
      await conn.query('BEGIN')
      const user = await seedUser(`excerpt-clear-fail-${Date.now()}@example.test`)
      await conn.query(
        `INSERT INTO agent_sessions
           (user_id, agent, session_id, source, selector, last_message_excerpt)
         VALUES ($1, 'claude-code', 'survivor', 'startup', '{"kind":"all"}', 'stored excerpt')`,
        [user],
      )
      // Run only the check: nothing cleared the row, so it must raise.
      await expect(conn.query(STATEMENTS[3] as string)).rejects.toThrow(/0060/)
    } finally {
      await conn.query('ROLLBACK').catch(() => {})
      conn.release()
    }
  })
})
