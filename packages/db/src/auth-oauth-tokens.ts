// SPDX-License-Identifier: Apache-2.0
// Typed wrapper over the oauth_tokens credential path (docs/concepts/data-model.mdx).
//
// resolveOauthToken(): a PRE-TENANT lookup — a presented access-token hash must
// resolve to a user_id BEFORE any tenant context exists. oauth_tokens has RLS
// ON, so this goes through the SECURITY DEFINER `auth_resolve_oauth_token`
// resolver (migrations/0003_auth_resolvers.sql), the one narrow audited path.
// The unscoped admin handle calls the function; the function (owned by the
// migration role) is what bypasses RLS, not us. The resolver filters
// `revoked_at IS NULL AND expires_at > now()`, so a revoked or grant-expired
// token never resolves — the RS-side revocation check.
//
// getAdminDb stays internal to this package (the barrel does not re-export it,
// audit) — callers get this narrow typed surface only.
//
// The token hash is hashed in packages/core (same SHA-256 input the issuer
// stored); it never leaves the auth layer (hard rule 6).
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import { isAccountTombstoned } from './account-delete.js'
import { getAdminDb, lockAccountLifecycle, type TenantTx, withTenant } from './client.js'
import { userIsLiveForIssuance } from './credential-guard.js'
import { ResourceLimitExceededError } from './resource-limits.js'
import { oauthCodes, oauthTokens, users } from './schema/identity.js'

/**
 * Has this user EVER been issued an OAuth token (onboarding connection
 * detection, contracts §onboarding)? True iff at least one oauth_tokens row
 * exists for the caller — the durable "an agent completed DCR + the code
 * exchange for me" signal. Counts revoked AND expired rows on purpose: the
 * onboarding step asks "did the user ever connect an agent", not "is a grant
 * live right now" (that is listClientsAuthorizedByUser). Runs through
 * withTenant(userId) so oauth_tokens RLS scopes the existence check to the
 * caller's own rows (hard rule 3) — user A can never read user B's connection
 * state. IDs/booleans only ever leave this path (hard rule 6).
 */
export async function userHasOauthToken(userId: string): Promise<boolean> {
  return withTenant(userId, async (tx) => {
    const [row] = await tx
      .select({ exists: sql<boolean>`true` })
      .from(oauthTokens)
      .where(eq(oauthTokens.userId, userId))
      .limit(1)
    return row !== undefined
  })
}

/** A resolved, non-revoked, non-expired OAuth token: identity + grant metadata. */
export interface ResolvedOauthToken {
  userId: string
  clientId: string
  kind: string
  scope: string
  expiresAt: Date
}

/**
 * Resolve an access-token hash to its grant via the SECURITY DEFINER resolver.
 * Returns undefined when the hash is unknown, the token is revoked, or the grant
 * has expired (the function filters both), so a stale or revoked grant never
 * resolves. The caller (core verifyAccessToken) still checks `kind === 'access'`.
 */
export async function resolveOauthToken(
  tokenHash: string,
): Promise<ResolvedOauthToken | undefined> {
  // Raw `execute` rows bypass drizzle's column type mapping, so expires_at
  // arrives as a string from pg; coerce to Date at the boundary to honour the
  // typed wrapper contract (user_id/client_id/kind/scope are already strings).
  // TRUSTED: pre-tenant token lookup via SECURITY DEFINER auth_resolve_oauth_token
  const result = await getAdminDb().execute<{
    user_id: string
    client_id: string
    kind: string
    scope: string
    expires_at: string
  }>(sql`SELECT user_id, client_id, kind, scope, expires_at
         FROM auth_resolve_oauth_token(${tokenHash})`)
  const row = result.rows[0]
  if (!row) return undefined
  return {
    userId: row.user_id,
    clientId: row.client_id,
    kind: row.kind,
    scope: row.scope,
    expiresAt: new Date(row.expires_at),
  }
}

// --- OAuth AS: issuance + refresh rotation. Tenant-scoped
// writes — the user just authenticated (consent POST) or was resolved from the
// presented refresh token, so each runs through withTenant(userId) and the
// oauth_tokens RLS WITH CHECK enforces user_id == app.user_id. ---

/** Insert shape: core supplies the pre-hashed token (hard rule 6) and TTL. */
export interface NewOauthToken {
  tokenHash: string
  kind: 'access' | 'refresh'
  clientId: string
  scope: string
  expiresAt: Date
}

/**
 * An issued pair's provenance: the login that authorized it for the token's
 * user when the two differ (issue #506), else null. Ids only (hard rule 6).
 */
export interface IssuedOauthGrant {
  actorUserId: string | null
}

/**
 * A grant's actor if it may still be issued tokens: null (a login's own grant)
 * passes, and undefined means refuse — the actor is hard-deleted or erased.
 * Must run BEFORE any token row is locked (issue #531). FOR SHARE on the
 * actor's users row conflicts with both the erasure's tombstone UPDATE and a
 * hard DELETE, so either finishes first and is seen here, or waits for this
 * transaction to commit: a DELETE then cascades to what it wrote, and an
 * erasure that revokes after its tombstone UPDATE will see it. FOR KEY SHARE
 * would also conflict today, but only because the tombstone rewrites the
 * uniquely indexed email; FOR SHARE does not depend on which column marks it.
 */
async function liveActor(
  tx: TenantTx,
  actorUserId: string | null | undefined,
): Promise<string | null | undefined> {
  if (actorUserId === null || actorUserId === undefined) return actorUserId
  const [actor] = await tx
    .select({ email: users.email, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, actorUserId))
    .for('share')
  return actor === undefined || isAccountTombstoned(actorUserId, actor) ? undefined : actorUserId
}

/** Live client ids, newest grant/rotation first with a stable id tiebreak. */
async function liveClientRecency(
  tx: TenantTx,
  userId: string,
): Promise<Array<{ clientId: string; lastIssuedAt: Date }>> {
  const lastIssuedAt = sql<Date>`max(${oauthTokens.createdAt})`
  const rows = await tx
    .select({ clientId: oauthTokens.clientId, lastIssuedAt })
    .from(oauthTokens)
    .where(
      and(
        eq(oauthTokens.userId, userId),
        isNull(oauthTokens.revokedAt),
        sql`${oauthTokens.expiresAt} > now()`,
      ),
    )
    .groupBy(oauthTokens.clientId)
    .orderBy(desc(lastIssuedAt), asc(oauthTokens.clientId))
  return rows.map((row) => ({ ...row, lastIssuedAt: new Date(row.lastIssuedAt) }))
}

async function assertClientCanBeIssued(
  tx: TenantTx,
  userId: string,
  clientId: string,
  maxActiveMcpClients: number | undefined,
): Promise<void> {
  if (maxActiveMcpClients === undefined) return
  const activeClients = await liveClientRecency(tx, userId)
  const isActive = activeClients.some((client) => client.clientId === clientId)
  if (isActive) {
    const retainedClients = activeClients.slice(0, maxActiveMcpClients)
    if (
      activeClients.length <= maxActiveMcpClients ||
      retainedClients.some((client) => client.clientId === clientId)
    ) {
      return
    }
    throw new ResourceLimitExceededError('active_mcp_clients')
  }
  if (activeClients.length >= maxActiveMcpClients) {
    throw new ResourceLimitExceededError('active_mcp_clients')
  }
}

async function assertClientCanRotate(
  tx: TenantTx,
  userId: string,
  clientId: string,
  maxActiveMcpClients: number | undefined,
): Promise<void> {
  if (maxActiveMcpClients === undefined) return
  const retainedClients = (await liveClientRecency(tx, userId)).slice(0, maxActiveMcpClients)
  if (!retainedClients.some((client) => client.clientId === clientId)) {
    throw new ResourceLimitExceededError('active_mcp_clients')
  }
}

/**
 * Persist a freshly minted access token — and its refresh token when one was
 * issued — in one transaction, serialized against account deletion by the
 * account-lifecycle advisory lock.
 * Returns undefined WITHOUT inserting when the user is a deletion tombstone —
 * the caller maps that to invalid_grant, so a code-exchange that raced a
 * deletion never resurrects a live credential on the deleted account.
 *
 * `codeHash` names the consumed code the pair is exchanged for: its actor is
 * stamped on both rows, and a code that is gone or whose actor is no longer a
 * live login refuses the pair the same way. Without it the pair has no actor.
 *
 * `refresh` is undefined for a client that never advertised the refresh_token
 * grant. Storing a hash for a token no client was ever handed would leave a row
 * that can never be presented and never rotated, so it is simply not written.
 */
export async function insertOauthTokenPair(
  userId: string,
  access: NewOauthToken,
  refresh: NewOauthToken | undefined,
  maxActiveMcpClients?: number,
  codeHash?: string,
): Promise<IssuedOauthGrant | undefined> {
  return withTenant(userId, async (tx) => {
    await lockAccountLifecycle(tx, userId)
    if (!(await userIsLiveForIssuance(tx, userId))) return undefined
    let actorUserId: string | null | undefined = null
    const readCode = (hash: string) =>
      tx
        .select({ actorUserId: oauthCodes.actorUserId })
        .from(oauthCodes)
        .where(and(eq(oauthCodes.userId, userId), eq(oauthCodes.codeHash, hash)))
    if (codeHash !== undefined) {
      actorUserId = await liveActor(tx, (await readCode(codeHash))[0]?.actorUserId)
    }
    // A password reset of the account or of the actor deletes this code and
    // revokes their tokens (auth_reset_password, issue #567). It writes the
    // users row before either, so FOR SHARE on both rows (liveActor holds the
    // actor's) orders the two: the reset either waits for this transaction and
    // then revokes the pair, or has committed, and the code is gone.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('share')
    if (codeHash !== undefined && (await readCode(codeHash)).length === 0) actorUserId = undefined
    if (actorUserId === undefined) return undefined
    await assertClientCanBeIssued(tx, userId, access.clientId, maxActiveMcpClients)
    const rows = [{ ...access, userId, actorUserId }]
    if (refresh !== undefined) rows.push({ ...refresh, userId, actorUserId })
    await tx.insert(oauthTokens).values(rows)
    return { actorUserId }
  })
}

/**
 * One-time refresh rotation (rotating, one-time-use), atomically:
 * revoke the predecessor (UPDATE ... WHERE revoked_at IS NULL — exactly one
 * winner under concurrency) and insert the successor pair, the new refresh
 * carrying rotated_from = predecessor id (the partial unique index on
 * rotated_from is the schema-level backstop against a double rotation).
 * Returns undefined — nothing inserted — when the predecessor was already
 * revoked or rotated, so reuse of a rotated refresh token fails closed.
 *
 * Also serialized against account deletion by the account-lifecycle advisory
 * lock and gated on the deletion marker: a rotation that races a
 * deletion either commits-then-gets-revoked-by-deletion, or runs after it and is
 * refused here — so it cannot resurrect a live credential on a deleted account.
 * Ordered the same way against a password reset or a revoking password change
 * by reading the account's users row FOR SHARE (issue #591).
 */
export async function rotateOauthRefreshToken(
  userId: string,
  predecessorHash: string,
  access: NewOauthToken,
  refresh: NewOauthToken,
  maxActiveMcpClients?: number,
): Promise<IssuedOauthGrant | undefined> {
  return withTenant(userId, async (tx) => {
    await lockAccountLifecycle(tx, userId)
    if (!(await userIsLiveForIssuance(tx, userId))) return undefined
    await assertClientCanRotate(tx, userId, access.clientId, maxActiveMcpClients)
    const isPredecessor = and(
      eq(oauthTokens.userId, userId),
      eq(oauthTokens.tokenHash, predecessorHash),
      eq(oauthTokens.kind, 'refresh'),
      isNull(oauthTokens.revokedAt),
    )
    // The successor pair inherits the predecessor's actor (issue #506), so a
    // refresh can neither drop nor change who authorized the grant; an actor
    // erased or deleted since refuses it, as at the code exchange.
    const [prior] = await tx
      .select({ actorUserId: oauthTokens.actorUserId })
      .from(oauthTokens)
      .where(isPredecessor)
    const actorUserId = await liveActor(tx, prior?.actorUserId ?? null)
    if (actorUserId === undefined) return undefined
    // The account's own users row too, after the actor's (the exchange's
    // order) and before the predecessor is touched (issue #591). A password
    // reset, and a password change that revokes grants, write this row before
    // they lock tokens in id order and take no account-lifecycle lock, so
    // without this read only the token row ordered them against a rotation:
    // a successor committed during the reset's id-ordered pass was revoked
    // outside that order. Now the reset either waits here and its pass sees
    // the successor, or has committed and the predecessor is revoked.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('share')
    const revoked = await tx
      .update(oauthTokens)
      .set({ revokedAt: sql`now()` })
      .where(isPredecessor)
      .returning({ id: oauthTokens.id })
    const predecessor = revoked[0]
    if (predecessor === undefined) return undefined
    await tx.insert(oauthTokens).values([
      { ...access, userId, actorUserId },
      { ...refresh, userId, actorUserId, rotatedFrom: predecessor.id },
    ])
    return { actorUserId }
  })
}
