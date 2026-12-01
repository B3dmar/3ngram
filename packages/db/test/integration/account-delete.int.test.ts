// SPDX-License-Identifier: Apache-2.0
// Integration coverage for account-deletion PII erasure
// through the RUNTIME role (app_user, NOBYPASSRLS) — the real RLS + grant path.
//
// Proves the append-only reconciliation END TO END:
//   - PII columns are redacted in place (memories/facts/fact_proposals/
//     commitments owner + last_resolution_reason/users)
//   - NO memory-domain row is physically deleted (row counts unchanged) — the
//     runtime grant has no DELETE on memory data, so erasure CANNOT delete it
//   - sessions are deleted; api keys + oauth tokens are revoked (revoked_at)
//   - a second run is idempotent (already-erased marker short-circuits)
//   - RLS scopes erasure to the tenant (user B is untouched)
import { drizzle } from 'drizzle-orm/node-postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  AccountDeletedError,
  closeDb,
  deletedEmail,
  ERASED_PII,
  eraseAccountData,
  insertApiKey,
  insertOauthTokenPair,
  insertPasswordResetToken,
  type NewOauthToken,
  resetPasswordAtomic,
  type TenantTx,
  transitionCommitment,
  withTenant,
  writeMemory,
} from '../../src/index.js'
import { closePools, ownerPool, resetDomainTables, seedUser } from './helpers.js'

let userA: string
let userB: string
const NOW = new Date('2026-06-27T00:00:00.000Z')

async function seedMemory(userId: string, topic: string, content: string): Promise<string> {
  const r = await ownerPool.query(
    `INSERT INTO memories (user_id, memory_type, topic, content, scope, tags, content_hash)
     VALUES ($1, 'note', $2, $3, 'work', '["t"]'::jsonb, encode(sha256($4::bytea), 'hex'))
     RETURNING id`,
    [userId, topic, content, content],
  )
  return r.rows[0].id as string
}

async function seedFact(userId: string, memoryId: string, value: string): Promise<void> {
  await ownerPool.query(
    `INSERT INTO facts (user_id, memory_id, subject, predicate, value)
     VALUES ($1, $2, 'subj', 'pred', $3)`,
    [userId, memoryId, value],
  )
}

// A staged fact proposal: user content that is NOT a `facts` row. The users row
// is tombstoned rather than deleted, so the FK's ON DELETE CASCADE never fires
// and this survives erasure unless it is redacted explicitly.
async function seedFactProposal(userId: string, memoryId: string, value: string): Promise<void> {
  await ownerPool.query(
    `INSERT INTO fact_proposals (user_id, memory_id, subject, predicate, value, memory_type, rationale)
     VALUES ($1, $2, 'proposed-subj', 'proposed-pred', $3, 'note', 'extracted by the model')`,
    [userId, memoryId, value],
  )
}

// agent_sessions is user-owned (excerpt, briefing topics, selector) and the
// users row is tombstoned, so the FK cascade never fires.
async function seedAgentSession(
  userId: string,
  sessionId: string,
  excerpt: string,
  topic: string,
): Promise<void> {
  await ownerPool.query(
    `INSERT INTO agent_sessions
       (user_id, agent, session_id, source, project, scope, selector, briefed_memories,
        last_message_excerpt, needs_look, closer_failure_count, closer_next_attempt_at)
     VALUES ($1, 'codex', $2, 'startup', '3ngram', 'work', '{"kind":"all"}'::jsonb, $3::jsonb, $4,
             true, 2, now() + interval '1 hour')`,
    [
      userId,
      sessionId,
      JSON.stringify([{ id: crypto.randomUUID(), topic, status: 'open' }]),
      excerpt,
    ],
  )
}

async function countRows(table: string, userId: string): Promise<number> {
  const r = await ownerPool.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [
    userId,
  ])
  return r.rows[0].n as number
}

beforeAll(async () => {
  userA = await seedUser('acct-del-a@test.local')
  userB = await seedUser('acct-del-b@test.local')
})
beforeEach(async () => {
  await resetDomainTables()
  // resetDomainTables truncates memory data only; restore both users' rows so the
  // identity erasure can run (seedUser upserts).
  userA = await seedUser('acct-del-a@test.local')
  userB = await seedUser('acct-del-b@test.local')
  // Identity credential tables are NOT in resetDomainTables — clear this suite's
  // own rows so a re-run does not collide on a unique hash (owner connection).
  await ownerPool.query('DELETE FROM user_sessions WHERE user_id = ANY($1)', [[userA, userB]])
  await ownerPool.query('DELETE FROM oauth_codes WHERE user_id = ANY($1)', [[userA, userB]])
  await ownerPool.query('DELETE FROM oauth_tokens WHERE user_id = ANY($1)', [[userA, userB]])
  await ownerPool.query('DELETE FROM password_reset_tokens WHERE user_id = ANY($1)', [
    [userA, userB],
  ])
  await ownerPool.query('DELETE FROM email_verification_tokens WHERE user_id = ANY($1)', [
    [userA, userB],
  ])
  await ownerPool.query('DELETE FROM api_keys WHERE user_id = ANY($1)', [[userA, userB]])
})
afterAll(async () => {
  await resetDomainTables()
  // Remove both the live test users AND any user this suite erased (its email was
  // rewritten to the deletion marker). DELETE cascades to their credential rows.
  await ownerPool.query("DELETE FROM users WHERE email LIKE 'acct-del-%'")
  await ownerPool.query("DELETE FROM users WHERE email LIKE 'deleted-%@deleted.invalid'")
  await closeDb()
  await closePools()
})

describe('eraseAccountData — PII erasure (runtime role, real RLS + grants)', () => {
  it('redacts PII in place WITHOUT deleting memory rows, and revokes credentials', async () => {
    const m1 = await seedMemory(userA, 'secret topic', 'secret body one')
    await seedMemory(userA, 'second', 'secret body two')
    await seedFact(userA, m1, 'secret value')
    await seedFactProposal(userA, m1, 'secret proposed value')
    await seedAgentSession(userA, 'sess-a', 'secret last message', 'secret briefing topic')
    // A second session, explicitly CLOSED, to prove the epoch bump lands on
    // EVERY row of the account (issue #185) — open and closed alike — not just
    // the one row the other PII assertions below happen to inspect.
    await seedAgentSession(userA, 'sess-a2', 'second secret message', 'second briefing topic')
    await ownerPool.query(
      `UPDATE agent_sessions SET closed_at = now() WHERE user_id = $1 AND session_id = 'sess-a2'`,
      [userA],
    )
    await ownerPool.query(
      `INSERT INTO user_retrieval_policy (user_id, mode, default_scope)
       VALUES ($1, 'default', 'private')`,
      [userA],
    )
    await ownerPool.query(
      `INSERT INTO user_write_scope_policy (user_id, mode, default_scope)
       VALUES ($1, 'default', 'private-writes')`,
      [userA],
    )
    await ownerPool.query(`INSERT INTO user_judgment_policy (user_id, mode) VALUES ($1, 'on')`, [
      userA,
    ])
    // Credentials: a session (deletable) + an api key + an oauth client/token.
    // Unique hashes per run — an erased user orphans (its email is rewritten), so
    // a fixed hash would collide on the unique constraint across runs.
    const uniq = crypto.randomUUID()
    const clientId = `c-del-${uniq}`
    await ownerPool.query(
      `INSERT INTO user_sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, now() + interval '1 day')`,
      [userA, `sess-${uniq}`],
    )
    await ownerPool.query(
      `INSERT INTO api_keys (user_id, name, key_hash, prefix)
       VALUES ($1, 'k', $2, 'pfx')`,
      [userA, `key-${uniq}`],
    )
    await ownerPool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
       VALUES ($1, 'c', '[]'::jsonb)`,
      [clientId],
    )
    await ownerPool.query(
      `INSERT INTO oauth_tokens (user_id, token_hash, kind, client_id, scope, expires_at)
       VALUES ($1, $2, 'access', $3, 'memory:read', now() + interval '1 hour')`,
      [userA, `tok-${uniq}`, clientId],
    )
    // A pending, unexchanged authorization code — must NOT survive deletion, else
    // it could still mint fresh tokens after every credential reports revoked.
    await ownerPool.query(
      `INSERT INTO oauth_codes (user_id, code_hash, client_id, redirect_uri, code_challenge, scope, expires_at)
       VALUES ($1, $2, $3, 'https://app.test/cb', 'chal', 'memory:read', now() + interval '10 minutes')`,
      [userA, `code-${uniq}`, clientId],
    )
    // A pending password-reset token + email-verification token. The reset token
    // is the dangerous one: its resolver sets password_hash by user id WITHOUT a
    // deletion-marker check, so a stale link could re-enable login to the
    // tombstoned account. Both must be burned in the erasure tx.
    await ownerPool.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, now() + interval '1 hour')`,
      [userA, `reset-${uniq}`],
    )
    await ownerPool.query(
      `INSERT INTO email_verification_tokens (user_id, token_hash, client_proof_hash, expires_at)
       VALUES ($1, $2, encode(sha256($3::bytea), 'hex'), now() + interval '1 hour')`,
      [userA, `verify-${uniq}`, `proof-${uniq}`],
    )

    const memoriesBefore = await countRows('memories', userA)
    const result = await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))

    expect(result?.alreadyErased).toBe(false)
    expect(result?.memories).toBe(2)
    expect(result?.facts).toBe(1)
    expect(result?.factProposals).toBe(1)
    expect(result?.agentSessions).toBe(2)
    expect(result?.sessionsDeleted).toBe(1)
    expect(result?.apiKeysRevoked).toBe(1)
    expect(result?.oauthTokensRevoked).toBe(1)
    expect(result?.oauthCodesDeleted).toBe(1)
    expect(result?.passwordResetTokensDeleted).toBe(1)
    expect(result?.emailVerificationTokensDeleted).toBe(1)

    // NO memory-domain row was physically deleted — append-only intact.
    expect(await countRows('memories', userA)).toBe(memoriesBefore)
    expect(await countRows('facts', userA)).toBe(1)
    expect(await countRows('fact_proposals', userA)).toBe(1)
    expect(await countRows('agent_sessions', userA)).toBe(2)

    // PII is redacted in place.
    const mem = await ownerPool.query(
      'SELECT content, topic, tags FROM memories WHERE user_id = $1',
      [userA],
    )
    for (const row of mem.rows) {
      expect(row.content).toBe(ERASED_PII)
      expect(row.topic).toBe(ERASED_PII)
      expect(row.tags).toEqual([])
    }
    const fact = await ownerPool.query('SELECT subject, value FROM facts WHERE user_id = $1', [
      userA,
    ])
    expect(fact.rows[0].subject).toBe(ERASED_PII)
    expect(fact.rows[0].value).toBe(ERASED_PII)
    // A staged proposal carries the same content shape as a fact plus a
    // rationale; none of it may survive an erasure.
    const proposal = await ownerPool.query(
      'SELECT subject, predicate, value, rationale FROM fact_proposals WHERE user_id = $1',
      [userA],
    )
    expect(proposal.rows[0].subject).toBe(ERASED_PII)
    expect(proposal.rows[0].predicate).toBe(ERASED_PII)
    expect(proposal.rows[0].value).toBe(ERASED_PII)
    expect(proposal.rows[0].rationale).toBeNull()
    const session = await ownerPool.query(
      `SELECT project, scope, selector, briefed_memories, last_message_excerpt, needs_look,
              closer_failure_count, closer_next_attempt_at
       FROM agent_sessions WHERE user_id = $1 AND session_id = 'sess-a'`,
      [userA],
    )
    expect(session.rows[0].project).toBeNull()
    expect(session.rows[0].scope).toBeNull()
    expect(session.rows[0].selector).toEqual({ kind: 'all' })
    expect(session.rows[0].briefed_memories).toEqual([])
    expect(session.rows[0].last_message_excerpt).toBe(ERASED_PII)
    // Reset with the watermark it is derived from: leaving it raised would park a
    // tombstoned account's whole session history in the closer's candidate index.
    expect(session.rows[0].needs_look).toBe(false)
    // Same reasoning for the closer backoff (issue #184): a tombstoned account
    // has no writer left that could ever clear a stale one.
    expect(session.rows[0].closer_failure_count).toBe(0)
    expect(session.rows[0].closer_next_attempt_at).toBeNull()

    // EPOCH FENCE (issue #185): every row of the account is bumped by this same
    // UPDATE, open or closed — this is the closer's fence against sending
    // stale (or now-redacted) content to the gateway on an in-flight pass.
    // Both seeded rows started at the schema default (1), so a single erasure
    // bumps each to 2.
    const epochs = await ownerPool.query(
      `SELECT session_id, activation_epoch FROM agent_sessions
        WHERE user_id = $1 ORDER BY session_id`,
      [userA],
    )
    expect(epochs.rows).toEqual([
      { session_id: 'sess-a', activation_epoch: 2 },
      { session_id: 'sess-a2', activation_epoch: 2 },
    ])

    // Identity erased; the email becomes the deletion marker.
    const user = await ownerPool.query('SELECT email, password_hash FROM users WHERE id = $1', [
      userA,
    ])
    expect(user.rows[0].email).toBe(deletedEmail(userA))
    expect(user.rows[0].password_hash).not.toBe('x')

    // Sessions gone; credentials revoked.
    expect(await countRows('user_sessions', userA)).toBe(0)
    const key = await ownerPool.query('SELECT revoked_at FROM api_keys WHERE user_id = $1', [userA])
    expect(key.rows[0].revoked_at).not.toBeNull()
    const tok = await ownerPool.query('SELECT revoked_at FROM oauth_tokens WHERE user_id = $1', [
      userA,
    ])
    expect(tok.rows[0].revoked_at).not.toBeNull()

    // No pending authorization code survives — the exchange window is closed.
    expect(await countRows('oauth_codes', userA)).toBe(0)
    // No reset / verification token survives — the reset resolver can't rehydrate
    // the tombstoned account (auth-bypass closed).
    expect(await countRows('password_reset_tokens', userA)).toBe(0)
    expect(await countRows('email_verification_tokens', userA)).toBe(0)
    const policy = await ownerPool.query(
      'SELECT mode, default_scope FROM user_retrieval_policy WHERE user_id = $1',
      [userA],
    )
    expect(policy.rows[0]).toMatchObject({ mode: 'off', default_scope: null })
    // The write-scope policy's scope label is erased too (issue #235).
    const writePolicy = await ownerPool.query(
      'SELECT mode, default_scope FROM user_write_scope_policy WHERE user_id = $1',
      [userA],
    )
    expect(writePolicy.rows[0]).toMatchObject({ mode: 'off', default_scope: null })
    // An erased account stops opting in to the judgment provider (issue #225).
    const judgment = await ownerPool.query(
      'SELECT mode FROM user_judgment_policy WHERE user_id = $1',
      [userA],
    )
    expect(judgment.rows[0]).toMatchObject({ mode: 'off' })

    await ownerPool.query('DELETE FROM oauth_codes WHERE client_id = $1', [clientId])
    await ownerPool.query('DELETE FROM oauth_tokens WHERE client_id = $1', [clientId])
    await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = $1', [clientId])
  })

  it("redacts a commitment's resolution reason in place; B's survives (#234)", async () => {
    // Written through the runtime role exactly as resolve writes it.
    const seed = async (userId: string, reason: string): Promise<string> => {
      const written = await writeMemory({
        userId,
        memoryType: 'commitment',
        topic: 'obligation',
        content: `obligation ${reason}`,
        scope: 'work',
        tags: [],
        contentHash: `hash-${crypto.randomUUID()}`,
        actorKind: 'user_api',
      })
      if (written.commitmentId === undefined) throw new Error('expected a commitment')
      await transitionCommitment({
        userId,
        commitmentId: written.commitmentId,
        to: 'resolved',
        actorKind: 'user_api',
        resolutionReason: reason,
      })
      return written.commitmentId
    }
    const aCommitment = await seed(userA, 'secret evidence A')
    const bCommitment = await seed(userB, 'evidence B')

    const result = await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))
    expect(result?.commitments).toBe(1)

    const rows = await ownerPool.query(
      'SELECT id, status, last_resolution_reason FROM commitments WHERE id = ANY($1)',
      [[aCommitment, bCommitment]],
    )
    const byId = new Map(rows.rows.map((r) => [r.id, r]))
    // The skeleton (row + status) survives; the reason text does not.
    expect(byId.get(aCommitment)).toMatchObject({
      status: 'resolved',
      last_resolution_reason: null,
    })
    expect(byId.get(bCommitment)?.last_resolution_reason).toBe('evidence B')
    // And nothing unerasable was left behind: the append-only event payloads
    // never carried the reason in the first place.
    const events = await ownerPool.query('SELECT payload FROM memory_events WHERE user_id = $1', [
      userA,
    ])
    expect(JSON.stringify(events.rows)).not.toContain('secret evidence A')
  })

  it('is idempotent: a second erasure short-circuits on the deletion marker', async () => {
    await seedMemory(userA, 't', 'body')
    await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))
    const second = await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))
    expect(second?.alreadyErased).toBe(true)
    expect(second?.memories).toBe(0)
  })

  it('RLS scopes erasure to the tenant — user B is untouched', async () => {
    await seedMemory(userA, 'a-topic', 'a-body')
    await seedMemory(userB, 'b-topic', 'b-body')
    await seedAgentSession(userB, 'sess-b', 'b last message', 'b briefing')

    await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))

    // B's memory keeps its PII; B's identity is unchanged.
    const bMem = await ownerPool.query('SELECT content, topic FROM memories WHERE user_id = $1', [
      userB,
    ])
    expect(bMem.rows[0].content).toBe('b-body')
    expect(bMem.rows[0].topic).toBe('b-topic')
    const bUser = await ownerPool.query('SELECT email FROM users WHERE id = $1', [userB])
    expect(bUser.rows[0].email).toBe('acct-del-b@test.local')
    const bSession = await ownerPool.query(
      'SELECT last_message_excerpt, project FROM agent_sessions WHERE user_id = $1',
      [userB],
    )
    expect(bSession.rows[0].last_message_excerpt).toBe('b last message')
    expect(bSession.rows[0].project).toBe('3ngram')
  })
})

// Issue #494: every statement in eraseAccountData carries an explicit user_id
// predicate, so erasure stays scoped to one tenant even on a connection that
// BYPASSES row-level security (a table owner, a migration, an operator script).
// RLS remains the primary boundary; this proves the predicate is a real second
// one. Before #494, 13 statements relied on RLS alone and this test erased B.
describe('eraseAccountData — explicit tenant predicates (#494)', () => {
  // One row per RLS-dependent table the erasure writes, all tagged with `tag`.
  async function seedEveryTable(userId: string, tag: string, clientId: string): Promise<void> {
    const uniq = `${tag}-${crypto.randomUUID()}`
    const m1 = await seedMemory(userId, `${tag}-topic`, `${tag}-body`)
    const m2 = await seedMemory(userId, `${tag}-topic-2`, `${tag}-body-2`)
    await seedFact(userId, m1, `${tag}-value`)
    await seedFactProposal(userId, m1, `${tag}-proposed`)
    await seedAgentSession(userId, `sess-${tag}`, `${tag} last message`, `${tag} briefing`)
    await ownerPool.query(
      `INSERT INTO consolidation_proposals (user_id, from_id, to_id, edge_type, memory_type, similarity, rationale)
       VALUES ($1, $2, $3, 'extends', 'note', 0.93, $4)`,
      [userId, m2, m1, `${tag} rationale`],
    )
    const written = await writeMemory({
      userId,
      memoryType: 'commitment',
      topic: `${tag} obligation`,
      content: `${tag} obligation body`,
      scope: 'work',
      tags: [],
      contentHash: `hash-${uniq}`,
      actorKind: 'user_api',
    })
    if (written.commitmentId === undefined) throw new Error('expected a commitment')
    await ownerPool.query('UPDATE commitments SET owner = $2 WHERE id = $1', [
      written.commitmentId,
      `${tag}-owner`,
    ])
    await ownerPool.query(
      `INSERT INTO user_profile_attributes (user_id, role, use_case, ai_tools, referral_source)
       VALUES ($1, 'engineer', 'dev', ARRAY['codex'], 'search')`,
      [userId],
    )
    await ownerPool.query(
      `INSERT INTO user_sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, now() + interval '1 day')`,
      [userId, `sess-${uniq}`],
    )
    await ownerPool.query(
      `INSERT INTO api_keys (user_id, name, key_hash, prefix) VALUES ($1, 'k', $2, 'pfx')`,
      [userId, `key-${uniq}`],
    )
    await ownerPool.query(
      `INSERT INTO oauth_tokens (user_id, token_hash, kind, client_id, scope, expires_at)
       VALUES ($1, $2, 'access', $3, 'memory:read', now() + interval '1 hour')`,
      [userId, `tok-${uniq}`, clientId],
    )
    await ownerPool.query(
      `INSERT INTO oauth_codes (user_id, code_hash, client_id, redirect_uri, code_challenge, scope, expires_at)
       VALUES ($1, $2, $3, 'https://app.test/cb', 'chal', 'memory:read', now() + interval '10 minutes')`,
      [userId, `code-${uniq}`, clientId],
    )
    await ownerPool.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, now() + interval '1 hour')`,
      [userId, `reset-${uniq}`],
    )
    await ownerPool.query(
      `INSERT INTO email_verification_tokens (user_id, token_hash, client_proof_hash, expires_at)
       VALUES ($1, $2, encode(sha256($3::bytea), 'hex'), now() + interval '1 hour')`,
      [userId, `verify-${uniq}`, `proof-${uniq}`],
    )
  }

  it('erases only the target tenant on a connection that bypasses RLS', async () => {
    // Precondition: the owner connection really bypasses RLS here, or this test
    // proves nothing (helpers.ts: owner = DATABASE_URL_UNPOOLED).
    const role = await ownerPool.query(
      'SELECT rolsuper OR rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user',
    )
    expect(role.rows[0].bypass).toBe(true)

    const clientId = `c-494-${crypto.randomUUID()}`
    await ownerPool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, 'c', '[]'::jsonb)`,
      [clientId],
    )
    await ownerPool.query('DELETE FROM user_profile_attributes WHERE user_id = ANY($1)', [
      [userA, userB],
    ])
    await seedEveryTable(userA, 'a', clientId)
    await seedEveryTable(userB, 'b', clientId)

    // The erasure itself runs on the OWNER connection, not through withTenant.
    const ownerDb = drizzle(ownerPool)
    const result = await ownerDb.transaction((tx) =>
      eraseAccountData(tx as unknown as TenantTx, userA, NOW),
    )

    // A's counts are A's rows only (each table was seeded once per user, memories twice).
    expect(result).toMatchObject({
      alreadyErased: false,
      memories: 3, // two notes + the commitment's memory
      facts: 1,
      commitments: 1,
      proposals: 1,
      factProposals: 1,
      agentSessions: 1,
      sessionsDeleted: 1,
      apiKeysRevoked: 1,
      oauthTokensRevoked: 1,
      oauthCodesDeleted: 1,
      passwordResetTokensDeleted: 1,
      emailVerificationTokensDeleted: 1,
    })

    // B is untouched in every table the erasure writes.
    const one = async (q: string): Promise<Record<string, unknown>> =>
      (await ownerPool.query(q, [userB])).rows[0] as Record<string, unknown>
    expect(
      (
        await ownerPool.query('SELECT content FROM memories WHERE user_id = $1', [userB])
      ).rows.every((r) => r.content !== ERASED_PII),
    ).toBe(true)
    expect(await one('SELECT value FROM facts WHERE user_id = $1')).toEqual({ value: 'b-value' })
    expect(await one('SELECT value, rationale FROM fact_proposals WHERE user_id = $1')).toEqual({
      value: 'b-proposed',
      rationale: 'extracted by the model',
    })
    expect(await one('SELECT owner FROM commitments WHERE user_id = $1')).toEqual({
      owner: 'b-owner',
    })
    expect(await one('SELECT rationale FROM consolidation_proposals WHERE user_id = $1')).toEqual({
      rationale: 'b rationale',
    })
    expect(
      await one(
        'SELECT last_message_excerpt, project, activation_epoch FROM agent_sessions WHERE user_id = $1',
      ),
    ).toEqual({ last_message_excerpt: 'b last message', project: '3ngram', activation_epoch: 1 })
    expect(await one('SELECT role FROM user_profile_attributes WHERE user_id = $1')).toEqual({
      role: 'engineer',
    })
    expect(await countRows('user_sessions', userB)).toBe(1)
    expect(await one('SELECT revoked_at FROM api_keys WHERE user_id = $1')).toEqual({
      revoked_at: null,
    })
    expect(await one('SELECT revoked_at FROM oauth_tokens WHERE user_id = $1')).toEqual({
      revoked_at: null,
    })
    expect(await countRows('oauth_codes', userB)).toBe(1)
    expect(await countRows('password_reset_tokens', userB)).toBe(1)
    expect(await countRows('email_verification_tokens', userB)).toBe(1)
    expect(await one('SELECT email FROM users WHERE id = $1')).toEqual({
      email: 'acct-del-b@test.local',
    })

    await ownerPool.query('DELETE FROM user_profile_attributes WHERE user_id = ANY($1)', [
      [userA, userB],
    ])
    await ownerPool.query('DELETE FROM oauth_codes WHERE client_id = $1', [clientId])
    await ownerPool.query('DELETE FROM oauth_tokens WHERE client_id = $1', [clientId])
    await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = $1', [clientId])
  })
})

// Credential-resurrection race: OAuth token issuance runs in SEPARATE
// db steps from the code consume. If a deletion lands between them, a naive insert
// would mint a LIVE token on the tombstoned user. insertOauthTokenPair takes the
// account-lifecycle advisory lock (the SAME one eraseAccountData takes) and
// refuses to insert when the user is tombstoned, so the two serialize: an
// issuance either commits-then-gets-revoked-by-deletion, or runs after deletion
// and is refused. Proven here against the runtime role + real RLS.
describe('OAuth issuance vs deletion — credential-resurrection race', () => {
  function tokenPair(clientId: string, uniq: string): [NewOauthToken, NewOauthToken] {
    const hourOut = new Date(Date.now() + 3_600_000)
    return [
      {
        tokenHash: `acc-${uniq}`,
        kind: 'access',
        clientId,
        scope: 'memory:read',
        expiresAt: hourOut,
      },
      {
        tokenHash: `ref-${uniq}`,
        kind: 'refresh',
        clientId,
        scope: 'memory:read',
        expiresAt: hourOut,
      },
    ]
  }
  async function countLiveTokens(userId: string): Promise<number> {
    const r = await ownerPool.query(
      `SELECT count(*)::int AS n FROM oauth_tokens
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [userId],
    )
    return r.rows[0].n as number
  }

  it('normal issuance succeeds when no deletion is happening', async () => {
    const uniq = crypto.randomUUID()
    const clientId = `c-race-${uniq}`
    await ownerPool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, 'c', '[]'::jsonb)`,
      [clientId],
    )
    const [access, refresh] = tokenPair(clientId, uniq)
    const issued = await insertOauthTokenPair(userA, access, refresh)
    expect(issued).toEqual({ actorUserId: null })
    // One issuance = a live access + refresh pair (two rows).
    expect(await countLiveTokens(userA)).toBe(2)

    await ownerPool.query('DELETE FROM oauth_tokens WHERE client_id = $1', [clientId])
    await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = $1', [clientId])
  })

  it('refuses issuance AFTER deletion — no live token resurrects the account', async () => {
    const uniq = crypto.randomUUID()
    const clientId = `c-race-${uniq}`
    await ownerPool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, 'c', '[]'::jsonb)`,
      [clientId],
    )
    // Simulate consume-done-then-deletion-then-insert: the userId is already in
    // hand (as if a code was just consumed), deletion commits, THEN the issuance
    // insert runs. The marker guard refuses it.
    await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))
    const [access, refresh] = tokenPair(clientId, uniq)
    const issued = await insertOauthTokenPair(userA, access, refresh)
    expect(issued).toBeUndefined()
    expect(await countLiveTokens(userA)).toBe(0)

    await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = $1', [clientId])
  })

  it('a token minted just BEFORE deletion is revoked by the deletion', async () => {
    const uniq = crypto.randomUUID()
    const clientId = `c-race-${uniq}`
    await ownerPool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, 'c', '[]'::jsonb)`,
      [clientId],
    )
    const [access, refresh] = tokenPair(clientId, uniq)
    expect(await insertOauthTokenPair(userA, access, refresh)).toBeDefined()
    // Deletion (winning the lock after issuance committed) revokes every live token.
    await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))
    expect(await countLiveTokens(userA)).toBe(0)

    await ownerPool.query('DELETE FROM oauth_tokens WHERE client_id = $1', [clientId])
    await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = $1', [clientId])
  })
})

// API-key issuance vs deletion (the path Codex flagged): POST /auth/api-keys is
// session-authed, but a deletion can land between the auth resolve and the
// insertApiKey write. insertApiKey takes the account-lifecycle lock and refuses
// on a tombstoned user, so no live key is minted on a deleted account.
describe('API-key issuance vs deletion — credential-resurrection race', () => {
  async function countLiveKeys(userId: string): Promise<number> {
    const r = await ownerPool.query(
      `SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    )
    return r.rows[0].n as number
  }

  it('normal issuance succeeds when no deletion is happening', async () => {
    const uniq = crypto.randomUUID()
    const { id } = await insertApiKey(userA, 'live-key', `kh-${uniq}`, 'pfx')
    expect(id).toBeTruthy()
    expect(await countLiveKeys(userA)).toBe(1)
    await ownerPool.query('DELETE FROM api_keys WHERE user_id = $1', [userA])
  })

  it('refuses issuance AFTER deletion — AccountDeletedError, no live key', async () => {
    const uniq = crypto.randomUUID()
    await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))
    await expect(insertApiKey(userA, 'ghost-key', `kh-${uniq}`, 'pfx')).rejects.toBeInstanceOf(
      AccountDeletedError,
    )
    expect(await countLiveKeys(userA)).toBe(0)
  })
})

// Password-reset vs deletion: the resolver UPDATEs users.password_hash by id. A
// reset validated just before deletion must not set a real hash on the tombstone
// and re-enable login. Deletion takes the SAME auth_reset_password lock AND burns
// reset tokens, and the resolver refuses on the tombstone marker — so a post-
// deletion reset sets nothing and the password stays the erased sentinel.
describe('password-reset vs deletion — no password set on a tombstone', () => {
  async function passwordHashOf(userId: string): Promise<string> {
    const r = await ownerPool.query('SELECT password_hash FROM users WHERE id = $1', [userId])
    return r.rows[0].password_hash as string
  }

  it('a reset attempted AFTER deletion sets no password (token burned + tombstoned)', async () => {
    const uniq = crypto.randomUUID()
    const tokenHash = `rh-${uniq}`
    await insertPasswordResetToken(userA, {
      tokenHash,
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    // Deletion burns the reset token, tombstones the row, erases the password.
    await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))
    const erasedHash = await passwordHashOf(userA)

    // The reset now finds no consumable token (burned) and would be refused by the
    // resolver's tombstone guard regardless — returns undefined, password unchanged.
    const resolved = await resetPasswordAtomic(tokenHash, 'argon2-new-hash')
    expect(resolved).toBeUndefined()
    expect(await passwordHashOf(userA)).toBe(erasedHash)
    expect(erasedHash).not.toBe('argon2-new-hash')
  })

  it('refuses to mint a reset token on a tombstoned account', async () => {
    await withTenant(userA, (tx) => eraseAccountData(tx, userA, NOW))
    await expect(
      insertPasswordResetToken(userA, {
        tokenHash: `rh-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    ).rejects.toBeInstanceOf(AccountDeletedError)
  })
})
