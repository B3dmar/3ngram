// SPDX-License-Identifier: Apache-2.0
// Account-deletion PII erasure (GDPR Art. 17). SQL ONLY
// (hard rule 5): the core wrapper (delete-account.ts) owns the withTenant
// boundary, the cancellation port, and the idempotency policy; the REST transport
// stays thin.
//
// APPEND-ONLY RECONCILIATION (docs/concepts/memory-model.mdx + Hard Rule 1): this NEVER physically
// DELETEs a memory-domain row — it cannot, by grant: the runtime role has
// SELECT/INSERT/UPDATE but NO DELETE on memories/facts/commitments/edges/proposals
// (packages/db/provision-roles.sql). Erasure is a redact-in-place UPDATE that
// clears the PII columns while the structural skeleton (ids, edges, validity
// windows, status) survives — exactly the "PII tombstone" mechanism. The
// redacted email doubles as the durable deletion marker for idempotency.
//
// GRANT-DERIVED SCOPE NOTE: `memory_events` is INSERT/SELECT-only for the runtime
// role (append-only audit trail), so `memory_events.payload` CANNOT be redacted on
// this path. Its erasure mechanism is still undecided (a
// SECURITY DEFINER resolver or an admin path); it is intentionally out of scope of
// this runtime-role function and is recorded as a known gap.
//
// Observability (hard rule 6): logs NOTHING; callers log the id hash + counts only.
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import {
  lockAccountLifecycle,
  lockEmailVerification,
  lockPasswordReset,
  type TenantTx,
} from './client.js'
import { agentSessions } from './schema/agent-sessions.js'
import {
  apiKeys,
  emailVerificationTokens,
  oauthCodes,
  oauthTokens,
  passwordResetTokens,
  userJudgmentPolicy,
  userProfileAttributes,
  userRetrievalPolicy,
  userSessions,
  users,
  userWriteScopePolicy,
} from './schema/identity.js'
import {
  commitments,
  consolidationProposals,
  factProposals,
  facts,
  memories,
  resolutionProposals,
} from './schema/memory.js'

/** Redaction sentinel written into erased text PII columns. */
export const ERASED_PII = '[erased]'

/** The deterministic post-deletion email — also the idempotency marker. */
export function deletedEmail(userId: string): string {
  return `deleted-${userId}@deleted.invalid`
}

/** An unusable password-hash sentinel (no plaintext can verify against it). */
export const ERASED_PASSWORD_HASH = '!erased'

/**
 * True when a user row is a deletion tombstone: its email has been rewritten to
 * the deterministic deletion marker, or its password hash is the erased sentinel.
 * The credential-issuance paths consult this UNDER the account-lifecycle advisory
 * lock to refuse minting a live credential on a deleted account (resurrection
 * race).
 */
export function isAccountTombstoned(
  userId: string,
  user: { email: string; passwordHash: string },
): boolean {
  return user.email === deletedEmail(userId) || user.passwordHash === ERASED_PASSWORD_HASH
}

/** Per-table row counts touched by an erasure, for an audit tombstone (no PII). */
export interface AccountErasureResult {
  /** True when the account was already erased (idempotent re-run). */
  alreadyErased: boolean
  memories: number
  facts: number
  commitments: number
  proposals: number
  /** Staged fact proposals awaiting review — user content, erased like `facts`. */
  factProposals: number
  /** Session-control rows — excerpt/topics/selector redacted in place (no DELETE). */
  agentSessions: number
  sessionsDeleted: number
  apiKeysRevoked: number
  /** Its own live tokens plus those it authorized for other accounts (#506). */
  oauthTokensRevoked: number
  oauthCodesDeleted: number
  passwordResetTokensDeleted: number
  emailVerificationTokensDeleted: number
}

/**
 * Erase the caller's PII in place and revoke their credentials, inside the
 * provided withTenant transaction (RLS scopes the memory-domain UPDATEs to the
 * tenant; the `users` row is keyed by id). Idempotent: a second run detects the
 * deletion-marker email and returns `alreadyErased: true` without re-touching
 * rows. Returns `undefined` when the user row does not exist (the core wrapper
 * decides whether that is an invariant break or an idempotent success).
 *
 * NEVER deletes a memory-domain row (append-only; the grant forbids it). Does NOT
 * erase `memory_events.payload` (INSERT/SELECT-only for the runtime role) — see
 * the file header.
 */
export async function eraseAccountData(
  tx: TenantTx,
  userId: string,
  now: Date,
): Promise<AccountErasureResult | undefined> {
  // Serialize against EVERY concurrent credential path so none can mint a live
  // credential (or set a real password) on this account after we revoke +
  // tombstone it (resurrection race). Three per-user advisory locks, taken in
  // a fixed order (lifecycle, password-reset, email-verification: the order
  // disableLogin uses) to avoid deadlock:
  //  - account-lifecycle: OAuth token issuance/rotation, API-key issuance,
  //    session creation, oauth-code / reset-token / verification-token minting —
  //    each takes this lock and, once it wins, refuses to write on a tombstoned
  //    user (so it either commits-then-gets-revoked-here, or runs after us and is
  //    rejected by the marker check).
  //  - auth_reset_password: the forgotten-password resolver + change-password
  //    path, which UPDATE users.password_hash by id — taking their lock here makes
  //    a password write either commit-then-get-erased-here, or run after us with
  //    its token already burned and the row tombstoned.
  //  - auth_verify_email (issue #585): the SQL functions that touch the
  //    verification links. Below, this deletes the links and then writes
  //    `users`; a verification locks a link and then `users`, and a signup
  //    retry locks `users` and then the links, so for an account that never
  //    verified its email no statement order is safe against both. Those
  //    functions take only this lock, so the order cannot cycle.
  await lockAccountLifecycle(tx, userId)
  await lockPasswordReset(tx, userId)
  await lockEmailVerification(tx, userId)
  const [user] = await tx
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  if (user === undefined) return undefined
  if (user.email === deletedEmail(userId)) {
    return {
      alreadyErased: true,
      memories: 0,
      facts: 0,
      commitments: 0,
      proposals: 0,
      factProposals: 0,
      agentSessions: 0,
      sessionsDeleted: 0,
      apiKeysRevoked: 0,
      oauthTokensRevoked: 0,
      oauthCodesDeleted: 0,
      passwordResetTokensDeleted: 0,
      emailVerificationTokensDeleted: 0,
    }
  }

  // Redact PII in place. Every statement below carries an explicit user_id
  // predicate (issue #494) on top of RLS, which stays the primary boundary
  // (hard rule 3): a caller connected as a role that bypasses RLS (a table
  // owner, a migration, an operator script) still erases only this tenant.
  // content_hash is
  // left intact — it is a structural fingerprint, not PII, and the partial-unique
  // live index keys on it, so leaving it avoids any constraint churn.
  const erasedMemories = await tx
    .update(memories)
    .set({ content: ERASED_PII, topic: ERASED_PII, tags: [], updatedAt: now })
    .where(eq(memories.userId, userId))
    .returning({ id: memories.id })
  const erasedFacts = await tx
    .update(facts)
    .set({ subject: ERASED_PII, predicate: ERASED_PII, value: ERASED_PII })
    .where(eq(facts.userId, userId))
    .returning({ id: facts.id })
  const erasedCommitments = await tx
    .update(commitments)
    // last_resolution_reason (issue #234) is user-written evidence text and
    // done_when (issue #662) a user-declared reference: redact both with the
    // owner, the same in-place treatment as memories.content.
    .set({ owner: null, lastResolutionReason: null, doneWhen: null, updatedAt: now })
    .where(eq(commitments.userId, userId))
    .returning({ id: commitments.id })
  const erasedProposals = await tx
    .update(consolidationProposals)
    .set({ rationale: null })
    .where(eq(consolidationProposals.userId, userId))
    .returning({ id: consolidationProposals.id })
  // Staged fact proposals carry the SAME user content as `facts` (subject,
  // predicate, value) plus a generated rationale, and they outlive the account:
  // the users row is tombstoned rather than deleted, so the FK's ON DELETE
  // CASCADE never fires and an un-reviewed proposal would survive the erasure
  // with its content intact. Redacted in place (no DELETE grant), matching the
  // facts + consolidation_proposals treatment above. The structural skeleton
  // (ids, memory_id, status, decided_at, validity window) survives.
  const erasedFactProposals = await tx
    .update(factProposals)
    .set({ subject: ERASED_PII, predicate: ERASED_PII, value: ERASED_PII, rationale: null })
    .where(eq(factProposals.userId, userId))
    .returning({ id: factProposals.id })
  // agent_sessions is user-owned content (excerpt, briefing topics, selector)
  // and the users row is tombstoned rather than deleted, so the FK cascade
  // never fires. No DELETE grant — redact in place, keep the structural
  // skeleton (id, natural key, lease, triage).
  // INVARIANT: this is the ONLY writer of agent_sessions.project, and it only
  // moves it old→NULL, once. The re-lock loop in session-provenance.ts
  // (attachKnownRun) keys its advisory lock on project and depends on that
  // one-way, one-time mutation for lock-order convergence — any new writer of
  // project must revisit that locking first.
  //
  // INVARIANT: erasure is the FINAL content write for this account. The one
  // other writer of user content on this table lives in session-lifecycle.ts:
  // `open`, which takes lockAccountLifecycleShared, then re-checks the deletion
  // tombstone, and REFUSES outright (AccountDeletedError) because its INSERT
  // carries the selector and briefing rows and a reopening startup restamps them.
  // This tx holds the same key EXCLUSIVELY (`lockAccountLifecycle`, taken first), so it cannot write content
  // back after this redaction commits. The heartbeat used to be a second writer
  // (it stored `last_message_excerpt` and dropped it on a tombstone); since closer
  // deprecation step 2 it ignores the field and writes no content, so it takes no
  // lock. Any new writer of user content on this table must take that shared lock
  // and re-check too, or the redaction below stops being final.
  //
  // INVARIANT (issue #185): this UPDATE also increments `activation_epoch` on
  // EVERY row, in the SAME statement as the content redaction above. The closer
  // (packages/core/src/admin/session-closer.ts) fences its claim and its
  // pre-gateway dispatch on that epoch, and its final write-back is fenced on
  // epoch + attempt token (session-closer.ts below); an in-flight pass that
  // observed the pre-erasure epoch therefore either never claims, or is caught
  // by the pre-gateway re-check before it sends the excerpt/topics being
  // redacted here, or — if it already dispatched — has its resolves and
  // write-back rejected once the pass reaches its own epoch re-checks. This is
  // the SAME bump this table already gets on startup/resume/resurrect
  // (docs/concepts/session-continuity.mdx); erasure is simply a fourth writer,
  // and folding it into this one statement is what makes it atomic with the
  // redaction instead of racing it.
  //
  // RESIDUAL, disclosed rather than hidden. The closer's pre-gateway epoch
  // check and its dispatch to the gateway are ADJACENT statements — no
  // awaited work sits between them, and the check runs AFTER the closer
  // reserves its budget slot rather than before, so an unbounded advisory-
  // lock wait on that reservation can never inflate this window
  // (session-closer.ts's `closeSessionRun` documents why the check sits where
  // it does). But the check is a READ, not a lock: it narrows the window to
  // "adjacent", it does not serialize the dispatch against this UPDATE's
  // commit, so "adjacent" is a source-code property, not a wall-clock
  // guarantee under adversarial scheduling. The honest shape is PER PASS, not
  // account-wide: the claim (claimSessionTriage) is a fence, not an exclusive
  // lease, so more than one of this account's runs can be claimed and mid-pass
  // at once — ONE RACING DISPATCH PER CONCURRENTLY-EXECUTING CLOSER PASS,
  // bounded by worker concurrency (one job at a time per replica today,
  // apps/worker/src/queues.ts takes BullMQ's Worker default) times however
  // many replicas are running, never a single request across the whole
  // account. Nothing erasure does can recall a dispatch already under way —
  // the fence only stops a pass from LANDING resolves or bookkeeping on the
  // redacted row, not from completing a round trip already under way — so
  // each one that does race this UPDATE's commit is on the wire for up to the
  // gateway's request timeout (30s default, packages/llm/src/openai.ts)
  // before it completes. This is a narrowing fence, not a serialized handoff.
  // Closing the gap fully would require holding a lock (the account-lifecycle
  // lock, or an equivalent) across every in-flight pass's network call — the
  // design memo's option 2, which the owner rejected because it couples
  // erasure latency to the gateway's and inverts the repo's
  // no-lock-across-network-call rule.
  const erasedAgentSessions = await tx
    .update(agentSessions)
    .set({
      project: null,
      scope: null,
      selector: { kind: 'all' as const },
      lastTriagedEventIds: [],
      briefedMemories: [],
      lastMessageExcerpt: ERASED_PII,
      // Reset alongside the state it is derived from. `needs_look` means "this
      // run may hold an event outside last_triaged_event_ids" (session-closer.ts),
      // and the line above discards that watermark — leaving the flag set would
      // point it at a set that no longer exists, and would keep a tombstoned
      // account's whole session history in the closer's candidate index forever.
      // Not user content, so the finality argument above does not apply to it;
      // its only other writers are the attach heartbeat, already tombstone-gated,
      // and the triage stampers, which cannot run on a tombstoned account.
      needsLook: false,
      // Same reset, DIFFERENT justification (issue #184 audit F7 — the
      // original comment here overclaimed "no writer left"). `recordCloserFailure`
      // IS a writer that can still fire post-erasure: a closer pass already
      // in flight when erasure commits can fail afterward and stamp a backoff
      // on this row. It is neutralized, not prevented — `briefedMemories: []`
      // above means every post-erasure pass finds nothing briefed and settles
      // via `nothing-briefed` (a permanent, non-throwing skip) before it ever
      // reaches the code that could throw and call `recordCloserFailure`,
      // UNLESS the read that decides that (`listEvents`) itself throws first,
      // which is not something this write can rule out. So the reset below is
      // for a genuinely stale value from BEFORE erasure — not a guarantee that
      // nothing writes these columns again.
      closerFailureCount: 0,
      closerNextAttemptAt: null,
      // Fourth writer of activation_epoch (see the invariant note above). Folded
      // into this UPDATE rather than a second statement so it is atomic with the
      // redaction: a closer pass can never observe the erased content at the
      // pre-erasure epoch, or vice versa.
      activationEpoch: sql`${agentSessions.activationEpoch} + 1`,
    })
    .where(eq(agentSessions.userId, userId))
    .returning({ id: agentSessions.id })
  // resolution_proposals: an evidence proposal (issue #662) copies the
  // commitment's done_when into evidence_reference, its one text column, so it
  // is cleared the same way. NULL, not a sentinel: resolution_proposals_evidence_uq
  // keys on the reference and NULLs are distinct, so redacting two rows of one
  // commitment can never collide. The rest of the row (ids, source, the observed
  // state and time, a probability, status, timestamps) stays as the skeleton the
  // other proposal tables keep, with no DELETE grant. The one writer of the
  // reference, the evidence staging route, takes guardEvidenceStaging first
  // (evidence-proposals.ts), so it cannot write one back after this commits.
  // retention_proposals (the forgetting pass) are left alone: ids, an action,
  // probabilities keyed by action names and item refs, the judge's model name,
  // status and timestamps, and no user text.
  await tx
    .update(resolutionProposals)
    .set({ evidenceReference: null })
    .where(
      and(eq(resolutionProposals.userId, userId), isNotNull(resolutionProposals.evidenceReference)),
    )

  // Revoke credentials. Sessions are deletable (not append-only memory); api keys
  // and oauth tokens are revoked in place (revoked_at) — only the still-live ones.
  // Pending authorization codes are DELETED, not just revoked: an unexchanged code
  // issued just before deletion would otherwise still mint fresh tokens AFTER the
  // account reports every credential revoked. oauth_codes is single-use and
  // DELETE-granted to the runtime role, so deleting it closes that window.
  //
  // Pending password-reset + email-verification tokens are DELETED for the same
  // reason, but the reset token is a HARDER bypass: the reset resolver
  // (migration 0020) sets users.password_hash by user id WITHOUT checking the
  // deletion marker, so a stale reset link minted before deletion could overwrite
  // the `!erased` hash afterward and re-enable login to the tombstoned account
  // (the marker email + user id are deterministic). Burning the tokens here, in
  // the same erasure tx, removes the only input that resolver consumes.
  // Onboarding profiling is user-owned data; erase it IN PLACE (the runtime role
  // is UPDATE-only on this table — no DELETE grant, matching the memory domain).
  // Account deletion tombstones the users row, so the FK ON DELETE CASCADE never
  // fires; this UPDATE is the only thing that clears the survey answers. Scoped
  // by an explicit user_id predicate and RLS, like the memory erasures above; a
  // never-answered user has no row, so it is a no-op.
  await tx
    .update(userProfileAttributes)
    .set({ role: null, useCase: null, aiTools: null, referralSource: null, updatedAt: now })
    .where(eq(userProfileAttributes.userId, userId))
  // The users row is tombstoned rather than deleted, so its FK cascade never
  // clears the stored retrieval policy. Remove the user-supplied scope and
  // restore the inert default in this same transaction.
  await tx
    .update(userRetrievalPolicy)
    .set({ mode: 'off', defaultScope: null, updatedAt: now })
    .where(eq(userRetrievalPolicy.userId, userId))
  // Same for the write-scope policy (issue #235): drop the scope label and
  // restore the inert 'off' default.
  await tx
    .update(userWriteScopePolicy)
    .set({ mode: 'off', defaultScope: null, updatedAt: now })
    .where(eq(userWriteScopePolicy.userId, userId))
  // Judgment opt-in (issue #225): an erased account must not keep sending
  // derived text to the judgment provider, so restore the 'off' default.
  await tx
    .update(userJudgmentPolicy)
    .set({ mode: 'off', updatedAt: now })
    .where(eq(userJudgmentPolicy.userId, userId))
  const deletedSessions = await tx
    .delete(userSessions)
    .where(eq(userSessions.userId, userId))
    .returning({ id: userSessions.id })
  const revokedKeys = await tx
    .update(apiKeys)
    .set({ revokedAt: now })
    .where(and(eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id })
  const deletedResetTokens = await tx
    .delete(passwordResetTokens)
    .where(eq(passwordResetTokens.userId, userId))
    .returning({ id: passwordResetTokens.id })
  const deletedVerificationTokens = await tx
    .delete(emailVerificationTokens)
    .where(eq(emailVerificationTokens.userId, userId))
    .returning({ id: emailVerificationTokens.id })

  // Erase account identity last, flipping the email to the deletion marker so the
  // run is idempotent and the password can never again authenticate.
  await tx
    .update(users)
    .set({
      email: deletedEmail(userId),
      passwordHash: ERASED_PASSWORD_HASH,
      emailVerifiedAt: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId))
  // The live tokens this login authorized for OTHER accounts (issue #506).
  // RLS confines this transaction to its own tenant, so the one cross-tenant
  // write goes through a narrow SECURITY DEFINER function (migration 0049)
  // that revokes only an erased actor's grants. It runs AFTER the tombstone:
  // an exchange or refresh holding the actor's users row FOR SHARE commits
  // before the UPDATE above, so its pair is visible here and revoked.
  //
  // LOCK ORDER: token rows in id order, then code rows in id order. The
  // function locks this account's own live tokens with the rest in one
  // id-ordered acquisition, so they are revoked only here, after it, and the
  // codes are locked and deleted last. Concurrent erasures of logins with
  // reciprocal grants, a disconnect (revokeClientForUser), a withdrawal
  // (revokeActorGrantsOnAccount) and a password reset (auth_reset_password,
  // 0051) all take tokens in id order and then codes in id order, so none of
  // them can deadlock with another on these rows (issue #574).
  const revokedActorTokens = await tx.execute<{ n: number }>(
    sql`SELECT auth_revoke_actor_oauth_tokens(${userId}) AS n`,
  )
  // The accounts this login may authorize, and the logins that may authorize
  // this account (issue #639). The users row stays as a tombstone, so the
  // foreign keys never cascade; the table is closed to the runtime role, so
  // the delete goes through its definer, which acts only after the tombstone
  // above. LOCK ORDER: this users row, then grant rows in key order, as
  // auth_grant_account and auth_withdraw_account take them.
  await tx.execute(sql`SELECT auth_drop_account_grants(${userId})`)
  const revokedTokens = await tx
    .update(oauthTokens)
    .set({ revokedAt: now })
    .where(and(eq(oauthTokens.userId, userId), isNull(oauthTokens.revokedAt)))
    .returning({ id: oauthTokens.id })
  await tx
    .select({ id: oauthCodes.id })
    .from(oauthCodes)
    .where(eq(oauthCodes.userId, userId))
    .orderBy(asc(oauthCodes.id))
    .for('update')
  const deletedCodes = await tx
    .delete(oauthCodes)
    .where(eq(oauthCodes.userId, userId))
    .returning({ id: oauthCodes.id })

  return {
    alreadyErased: false,
    memories: erasedMemories.length,
    facts: erasedFacts.length,
    commitments: erasedCommitments.length,
    proposals: erasedProposals.length,
    factProposals: erasedFactProposals.length,
    agentSessions: erasedAgentSessions.length,
    sessionsDeleted: deletedSessions.length,
    apiKeysRevoked: revokedKeys.length,
    oauthTokensRevoked: revokedTokens.length + Number(revokedActorTokens.rows[0]?.n ?? 0),
    oauthCodesDeleted: deletedCodes.length,
    passwordResetTokensDeleted: deletedResetTokens.length,
    emailVerificationTokensDeleted: deletedVerificationTokens.length,
  }
}
