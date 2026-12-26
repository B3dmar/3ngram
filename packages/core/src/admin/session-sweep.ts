// SPDX-License-Identifier: Apache-2.0
// Lease-expiry sweep policy (docs/concepts/session-continuity.mdx, "Lease").
//
// This is the BUSINESS LOGIC the apps/worker BullMQ harness invokes on a
// repeatable schedule; the harness only schedules/invokes/shuts down (hard rule
// 5). Lease-at-read resurrects a row when something touches it, but a killed
// terminal touches nothing, so without a sweeper that session would stay open
// forever. A pass closes lease-expired rows. (It once also cleared stored
// excerpts; the excerpt column is no longer read or written, issue #673.)
//
// CROSS-TENANT, WITHOUT A PRIVILEGED HANDLE. `agent_sessions` is user-owned with
// RLS + FORCE, so an admin-handle scan would return zero rows by design. The
// sanctioned pattern — the one consolidate() and surface() already use — is the
// single pre-tenant read `listTenantIds()` (the RLS-less `users` system table)
// followed by a per-tenant fan-out where every statement runs inside
// `withTenant()`. This module copies that shape exactly and adds no new
// privilege path.
//
// Observability (hard rule 6): tenant/row COUNTS only. No session id, no
// project.
import { listTenantIds, type SweptSession, sweepExpiredLeases, withTenant } from '@3ngram/db'
import { MAX_SESSION_SWEEP_BATCH } from '@3ngram/schema'

/**
 * The data seam the sweep needs, injectable so the policy is unit-tested against
 * fakes with NO database. The default implementation ({@link dbSessionSweepRepo})
 * wraps the @3ngram/db helpers in withTenant().
 */
export interface SessionSweepRepo {
  /** Every tenant's user id (the per-tenant fan-out seed). */
  listTenantIds(): Promise<string[]>
  /** Stamp implicit `closed_at` on this tenant's lease-expired rows; return them. */
  sweepExpiredLeases(userId: string, now: Date, limit: number): Promise<SweptSession[]>
}

/** Tunables for one sweep pass. */
export interface SessionSweepOptions {
  /** Rows closed per tenant per pass. Defaults to the schema bound. */
  limitPerTenant?: number
}

/** Per-run outcome, content-free — safe to log. */
export interface SessionSweepResult {
  tenantsScanned: number
  /** Rows this pass stamped with an implicit `closed_at`. */
  implicitlyClosed: number
}

/**
 * Run one lease-expiry sweep across all tenants. Per tenant: stamp `closed_at` on
 * rows quiet for lease + grace. The stamp lands strictly outside the
 * `closed_at <= last_seen_at + lease` window, so the row classifies as an
 * IMPLICIT close and stays resurrectable.
 *
 * A per-tenant failure is NOT swallowed: it propagates so BullMQ marks the job
 * failed and retries, rather than reporting a falsely-green pass. The step is
 * idempotent under that retry — a re-close is guarded by `closed_at IS NULL`.
 */
export async function sweepSessions(
  repo: SessionSweepRepo,
  now: Date,
  options: SessionSweepOptions = {},
): Promise<SessionSweepResult> {
  const limitPerTenant = options.limitPerTenant ?? MAX_SESSION_SWEEP_BATCH
  const tenants = await repo.listTenantIds()
  let implicitlyClosed = 0
  for (const userId of tenants) {
    const closed = await repo.sweepExpiredLeases(userId, now, limitPerTenant)
    implicitlyClosed += closed.length
  }
  return { tenantsScanned: tenants.length, implicitlyClosed }
}

/**
 * Build the production {@link SessionSweepRepo}: the @3ngram/db helpers wrapped
 * in withTenant() (hard rule 3 — RLS scopes every per-tenant read/write). Tenant
 * enumeration is the one pre-tenant read (listTenantIds, system table).
 */
export function dbSessionSweepRepo(): SessionSweepRepo {
  return {
    listTenantIds,
    sweepExpiredLeases: (userId, now, limit) =>
      withTenant(userId, (tx) => sweepExpiredLeases(tx, userId, now, limit)),
  }
}
