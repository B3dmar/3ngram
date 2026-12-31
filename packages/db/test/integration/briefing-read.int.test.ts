// SPDX-License-Identifier: Apache-2.0
// Briefing/handoff orientation read layer exercised through
// the RUNTIME role via withTenant() — the production path. Owner bypasses RLS and
// would prove nothing (docs/concepts/testing.mdx). Rows are seeded directly (owner connection),
// precedent: facts-read.int.test.ts / search.int.test.ts.
//
// Proves the query-layer invariants unit tests (mocked db) cannot:
//   - open/waiting commitments join their LIVE riding memory, ordered by urgency
//   - blocker/decision/preference sections filter by type AND liveness AND status
//   - stale candidates filter by updated_at < cutoff AND the caller's type allowlist
//   - every list is BOUNDED by its limit (no-firehose)
//   - RLS scopes every read to the tenant (tenant isolation)
//
// SINGLE-STATEMENT EXACT COUNT (Codex P2, comment 3372242177): each section query
// returns BOTH its capped `items` AND the exact `totalCount` from a `count(*)
// OVER()` window in ONE statement. That single statement runs against ONE snapshot,
// so `totalCount` is provably consistent with the slice it ships with — unlike a
// SEPARATE COUNT(*), which under READ COMMITTED (client.ts default) would take its
// own snapshot and could diverge if a concurrent write landed between the two
// reads. These tests assert the contract: `totalCount` is the full predicate total
// even when `items` is capped at the limit.
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  activeBlockers,
  activePreferences,
  openCommitments,
  overdueCommitments,
  recentDecisions,
  staleCandidates,
} from '../../src/briefing-read.js'
import { withTenant } from '../../src/client.js'
import { staleSingles } from '../../src/forgetting-candidates.js'
import { closePools, ownerPool, resetDomainTables, seedUser } from './helpers.js'

let userA: string
let userB: string

let memCounter = 0

/** Seed a live memory (owner connection); returns its id. */
async function seedMemory(
  userId: string,
  memoryType: string,
  opts: {
    scope?: string
    project?: string | null
    updatedAt?: string
    recordedAt?: string
    status?: string
  } = {},
): Promise<string> {
  memCounter += 1
  const r = await ownerPool.query(
    `INSERT INTO memories (user_id, memory_type, topic, content, content_hash, scope, project, status, updated_at, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::timestamptz, now()),
       COALESCE($10::timestamptz, now()))
     RETURNING id`,
    [
      userId,
      memoryType,
      `topic-${memCounter}`,
      `content-${memCounter}`,
      `briefing-${userId}-${memCounter}`,
      opts.scope ?? 'work',
      opts.project ?? null,
      opts.status ?? 'active',
      opts.updatedAt ?? null,
      opts.recordedAt ?? null,
    ],
  )
  return r.rows[0].id
}

/** Seed a commitment riding `memoryId` (owner connection). */
async function seedCommitment(
  userId: string,
  memoryId: string,
  opts: {
    status?: string
    dueAt?: string | null
    nextSurfacingAt?: string | null
    owner?: string | null
  } = {},
): Promise<string> {
  const r = await ownerPool.query(
    `INSERT INTO commitments (user_id, memory_id, status, due_at, next_surfacing_at, owner)
     VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6) RETURNING id`,
    [
      userId,
      memoryId,
      opts.status ?? 'open',
      opts.dueAt ?? null,
      opts.nextSurfacingAt ?? null,
      opts.owner ?? null,
    ],
  )
  return r.rows[0].id
}

beforeAll(async () => {
  userA = await seedUser('briefing-a@test.local')
  userB = await seedUser('briefing-b@test.local')
})
beforeEach(resetDomainTables)
afterAll(async () => {
  await resetDomainTables()
  await closePools()
})

const ALL = { kind: 'all' } as const

// Mirrors core's STALE_CANDIDATE_TYPES policy constant (packages/core cannot be
// imported here — db must not depend on core). The query layer takes the list
// as a parameter; this suite proves the SQL honours whatever allowlist it gets.
const STALE_TYPES = ['decision', 'preference', 'blocker', 'fact'] as const

describe('openCommitments (runtime role, real withTenant)', () => {
  it('returns open + waiting commitments joined to their live memory, excludes resolved', async () => {
    const m1 = await seedMemory(userA, 'commitment')
    const m2 = await seedMemory(userA, 'commitment')
    const m3 = await seedMemory(userA, 'commitment')
    await seedCommitment(userA, m1, { status: 'open' })
    await seedCommitment(userA, m2, { status: 'waiting' })
    await seedCommitment(userA, m3, { status: 'resolved' })

    const page = await withTenant(userA, (tx) => openCommitments(tx, userA, ALL, 25))
    const ids = page.items.map((r) => r.memoryId)
    expect(ids).toContain(m1)
    expect(ids).toContain(m2)
    expect(ids).not.toContain(m3)
  })

  it('narrows by scope and bounds by limit', async () => {
    const work = await seedMemory(userA, 'commitment', { scope: 'work' })
    const personal = await seedMemory(userA, 'commitment', { scope: 'personal' })
    await seedCommitment(userA, work)
    await seedCommitment(userA, personal)

    const scoped = await withTenant(userA, (tx) =>
      openCommitments(tx, userA, { kind: 'scope', scope: 'work' }, 25),
    )
    expect(scoped.items.map((r) => r.memoryId)).toEqual([work])

    // Seed enough to test the limit clause.
    for (let i = 0; i < 3; i += 1) {
      const m = await seedMemory(userA, 'commitment', { scope: 'work' })
      await seedCommitment(userA, m)
    }
    const bounded = await withTenant(userA, (tx) =>
      openCommitments(tx, userA, { kind: 'scope', scope: 'work' }, 2),
    )
    expect(bounded.items).toHaveLength(2)
  })

  it('RLS isolates: B does not see A commitments', async () => {
    const m = await seedMemory(userA, 'commitment')
    await seedCommitment(userA, m)
    const page = await withTenant(userB, (tx) => openCommitments(tx, userB, ALL, 25))
    expect(page.items).toHaveLength(0)
    expect(page.totalCount).toBe(0)
  })

  it('excludes an archived-but-not-superseded commitment (status liveness, valid_to NULL)', async () => {
    // The riding memory is archived (status != 'active') yet NOT superseded
    // (valid_to IS NULL). Without the status check this would still surface,
    // contradicting the two-condition liveness the rest of the module enforces.
    const live = await seedMemory(userA, 'commitment', { status: 'active' })
    const archived = await seedMemory(userA, 'commitment', { status: 'archived' })
    await seedCommitment(userA, live, { status: 'open' })
    await seedCommitment(userA, archived, { status: 'open' })

    const page = await withTenant(userA, (tx) => openCommitments(tx, userA, ALL, 25))
    const ids = page.items.map((r) => r.memoryId)
    expect(ids).toContain(live)
    expect(ids).not.toContain(archived)
  })
})

describe('overdueCommitments (runtime role)', () => {
  const NOW = new Date('2026-06-06T12:00:00.000Z')
  const PAST = '2026-06-01T00:00:00.000Z'
  const FUTURE = '2026-07-01T00:00:00.000Z'

  it('returns past-due open/waiting commitments, ordered most-overdue first', async () => {
    const earlier = await seedMemory(userA, 'commitment')
    const later = await seedMemory(userA, 'commitment')
    const future = await seedMemory(userA, 'commitment')
    const noDue = await seedMemory(userA, 'commitment')
    await seedCommitment(userA, earlier, { dueAt: '2026-05-01T00:00:00.000Z' })
    await seedCommitment(userA, later, { dueAt: PAST })
    await seedCommitment(userA, future, { dueAt: FUTURE })
    await seedCommitment(userA, noDue, { dueAt: null })

    const page = await withTenant(userA, (tx) => overdueCommitments(tx, userA, ALL, NOW, 25))
    // Only the two past-due; ordered by due_at ASC (most overdue leads).
    expect(page.items.map((r) => r.memoryId)).toEqual([earlier, later])
  })

  it('excludes resolved and archived-riding-memory commitments (liveness)', async () => {
    const resolvedMem = await seedMemory(userA, 'commitment')
    const archivedMem = await seedMemory(userA, 'commitment', { status: 'archived' })
    await seedCommitment(userA, resolvedMem, { status: 'resolved', dueAt: PAST })
    await seedCommitment(userA, archivedMem, { status: 'open', dueAt: PAST })

    const page = await withTenant(userA, (tx) => overdueCommitments(tx, userA, ALL, NOW, 25))
    expect(page.items).toHaveLength(0)
    expect(page.totalCount).toBe(0)
  })

  it('P1: an overdue commitment sorting AFTER the general cap is still surfaced, count exact', async () => {
    // Seed CAP+1 open commitments. The OVERDUE one is given the LATEST surfacing
    // instant so it sorts LAST in openCommitments (ordered by next_surfacing_at);
    // every other commitment surfaces sooner and is NOT overdue. With a cap of CAP,
    // the general slice drops the overdue row — the Codex P1 bug. The dedicated
    // overdue query must still surface it, and the count must be exact (= 1).
    const CAP = 25
    // Inserts are independent; sort order is driven by the deterministic
    // next_surfacing_at values below, not insertion order, so seed in parallel
    // to cut wall time against remote Neon.
    await Promise.all(
      Array.from({ length: CAP }, async (_, i) => {
        const m = await seedMemory(userA, 'commitment')
        // Sooner surfacing than the overdue row, future due (not overdue).
        await seedCommitment(userA, m, {
          dueAt: FUTURE,
          nextSurfacingAt: `2026-06-06T0${i % 9}:00:00.000Z`,
        })
      }),
    )
    const overdueMem = await seedMemory(userA, 'commitment')
    await seedCommitment(userA, overdueMem, {
      dueAt: PAST,
      // Latest surfacing → sorts last in the general ordering → dropped by the cap.
      nextSurfacingAt: '2026-12-31T23:59:00.000Z',
    })

    // The general slice, capped at CAP, must NOT contain the overdue commitment.
    const general = await withTenant(userA, (tx) => openCommitments(tx, userA, ALL, CAP))
    expect(general.items).toHaveLength(CAP)
    expect(general.items.map((r) => r.memoryId)).not.toContain(overdueMem)

    // The dedicated overdue query surfaces it regardless of the general cap, and
    // ships the exact total in the SAME statement.
    const overdue = await withTenant(userA, (tx) => overdueCommitments(tx, userA, ALL, NOW, CAP))
    expect(overdue.items.map((r) => r.memoryId)).toContain(overdueMem)
    expect(overdue.totalCount).toBe(1)
  })

  it('narrows by scope and bounds the list by limit; totalCount is unbounded-exact', async () => {
    for (let i = 0; i < 3; i += 1) {
      const m = await seedMemory(userA, 'commitment', { scope: 'work' })
      await seedCommitment(userA, m, { dueAt: PAST })
    }
    const personal = await seedMemory(userA, 'commitment', { scope: 'personal' })
    await seedCommitment(userA, personal, { dueAt: PAST })

    const scoped = { kind: 'scope', scope: 'work' } as const
    // List capped at 2, but the window count in the SAME statement reports all 3.
    const bounded = await withTenant(userA, (tx) => overdueCommitments(tx, userA, scoped, NOW, 2))
    expect(bounded.items).toHaveLength(2)
    expect(bounded.totalCount).toBe(3)
  })

  it('RLS isolates: B does not see A overdue commitments', async () => {
    const m = await seedMemory(userA, 'commitment')
    await seedCommitment(userA, m, { dueAt: PAST })
    const page = await withTenant(userB, (tx) => overdueCommitments(tx, userB, ALL, NOW, 25))
    expect(page.items).toHaveLength(0)
    expect(page.totalCount).toBe(0)
  })
})

// Issue #261: each commitment row carries its owner and its riding memory's
// filing from the SAME join, so a reader never reads the memories back per row.
describe('commitment owner and filing (runtime role, issue #261)', () => {
  const NOW = new Date('2026-06-15T12:00:00Z')
  const PAST = '2026-06-01T00:00:00Z'

  async function seed() {
    const owned = await seedMemory(userA, 'commitment', { scope: 'work', project: 'p1' })
    const unscoped = await seedMemory(userA, 'commitment', { scope: 'work', project: null })
    const otherScope = await seedMemory(userA, 'commitment', { scope: 'personal', project: 'p1' })
    const otherUnscoped = await seedMemory(userA, 'commitment', {
      scope: 'personal',
      project: null,
    })
    const resolved = await seedMemory(userA, 'commitment', { scope: 'work', project: 'p1' })
    await seedCommitment(userA, owned, { owner: 'release-captain', dueAt: PAST })
    await seedCommitment(userA, unscoped, { dueAt: PAST })
    await seedCommitment(userA, otherScope, { owner: 'someone', dueAt: PAST })
    await seedCommitment(userA, otherUnscoped, { dueAt: PAST })
    await seedCommitment(userA, resolved, { status: 'resolved', owner: 'x', dueAt: PAST })
    return { owned, unscoped, otherScope, otherUnscoped, resolved }
  }

  const byMemory = <T extends { memoryId: string }>(items: T[], id: string) =>
    items.find((r) => r.memoryId === id)

  it('returns owner (null when unrecorded), scope and nullable project on open and overdue rows', async () => {
    const { owned, unscoped, otherScope } = await seed()

    const [open, overdue] = await withTenant(userA, async (tx) => [
      await openCommitments(tx, userA, ALL, 25),
      await overdueCommitments(tx, userA, ALL, NOW, 25),
    ])

    for (const page of [open, overdue]) {
      expect(byMemory(page.items, owned)).toMatchObject({
        owner: 'release-captain',
        scope: 'work',
        project: 'p1',
      })
      expect(byMemory(page.items, unscoped)).toMatchObject({
        owner: null,
        scope: 'work',
        project: null,
      })
      expect(byMemory(page.items, otherScope)).toMatchObject({ scope: 'personal', project: 'p1' })
      expect(page.totalCount).toBe(4)
    }
  })

  it("scope_project is a strict intersection; includeUnscoped adds only that scope's NULL-project rows", async () => {
    const { owned, unscoped, otherScope, otherUnscoped, resolved } = await seed()
    const strict = {
      kind: 'scope_project',
      scope: 'work',
      project: 'p1',
      includeUnscoped: false,
    } as const
    const widened = { ...strict, includeUnscoped: true }

    const [strictPage, widenedPage, overdueWidened] = await withTenant(userA, async (tx) => [
      await openCommitments(tx, userA, strict, 25),
      await openCommitments(tx, userA, widened, 25),
      await overdueCommitments(tx, userA, widened, NOW, 25),
    ])

    expect(strictPage.items.map((r) => r.memoryId)).toEqual([owned])
    expect(strictPage.totalCount).toBe(1)
    expect(widenedPage.items.map((r) => r.memoryId).sort()).toEqual([owned, unscoped].sort())
    expect(byMemory(widenedPage.items, unscoped)?.project).toBeNull()
    expect(widenedPage.totalCount).toBe(2)
    expect(overdueWidened.totalCount).toBe(2)
    for (const page of [strictPage, widenedPage, overdueWidened]) {
      const ids = page.items.map((r) => r.memoryId)
      expect(ids).not.toContain(otherScope)
      expect(ids).not.toContain(otherUnscoped)
      expect(ids).not.toContain(resolved)
    }
  })

  it("a scope selector keeps that scope's rows with and without a project; hasMore-style counts stay exact", async () => {
    const { owned, unscoped } = await seed()

    const page = await withTenant(userA, (tx) =>
      openCommitments(tx, userA, { kind: 'scope', scope: 'work' }, 1),
    )

    expect(page.items).toHaveLength(1)
    expect(page.totalCount).toBe(2)
    expect([owned, unscoped]).toContain(page.items[0]?.memoryId)
  })

  it("never exposes another tenant's owner or filing", async () => {
    await seed()

    const [open, overdue] = await withTenant(userB, async (tx) => [
      await openCommitments(tx, userB, ALL, 25),
      await overdueCommitments(tx, userB, ALL, NOW, 25),
    ])

    expect(open).toEqual({ items: [], totalCount: 0 })
    expect(overdue).toEqual({ items: [], totalCount: 0 })
  })
})

describe('typed memory sections (runtime role)', () => {
  it('activeBlockers returns only live active blocker-type memories', async () => {
    const blocker = await seedMemory(userA, 'blocker')
    await seedMemory(userA, 'decision')
    await seedMemory(userA, 'blocker', { status: 'archived' })
    const page = await withTenant(userA, (tx) => activeBlockers(tx, userA, ALL, 25))
    expect(page.items.map((r) => r.id)).toEqual([blocker])
  })

  it('recentDecisions and activePreferences filter by their type', async () => {
    const decision = await seedMemory(userA, 'decision')
    const preference = await seedMemory(userA, 'preference')
    const decisions = await withTenant(userA, (tx) => recentDecisions(tx, userA, ALL, 25))
    const preferences = await withTenant(userA, (tx) => activePreferences(tx, userA, ALL, 25))
    expect(decisions.items.map((r) => r.id)).toEqual([decision])
    expect(preferences.items.map((r) => r.id)).toEqual([preference])
  })
})

describe('staleCandidates (runtime role)', () => {
  it('returns allowlisted memories untouched before the cutoff, excluding commitments', async () => {
    const cutoff = '2026-01-01T00:00:00.000Z'
    const stale = await seedMemory(userA, 'fact', { updatedAt: '2025-06-01T00:00:00.000Z' })
    const fresh = await seedMemory(userA, 'fact', { updatedAt: '2026-06-01T00:00:00.000Z' })
    // A stale-but-commitment memory must NOT surface here (own list).
    const staleCommitment = await seedMemory(userA, 'commitment', {
      updatedAt: '2025-01-01T00:00:00.000Z',
    })
    await seedCommitment(userA, staleCommitment)

    const page = await withTenant(userA, (tx) =>
      staleCandidates(tx, userA, ALL, new Date(cutoff), 25, STALE_TYPES),
    )
    const ids = page.items.map((r) => r.id)
    expect(ids).toContain(stale)
    expect(ids).not.toContain(fresh)
    expect(ids).not.toContain(staleCommitment)
  })

  it('a review stamp counts as freshness: GREATEST(updated_at, last_reviewed_at) (issue #218)', async () => {
    const cutoff = new Date('2026-01-01T00:00:00.000Z')
    const neverReviewed = await seedMemory(userA, 'fact', { updatedAt: '2025-03-01T00:00:00.000Z' })
    const reviewedRecently = await seedMemory(userA, 'fact', {
      updatedAt: '2025-01-01T00:00:00.000Z',
    })
    const reviewedLongAgo = await seedMemory(userA, 'decision', {
      updatedAt: '2025-01-01T00:00:00.000Z',
    })
    const reviewStamps: [string, string][] = [
      [reviewedRecently, '2026-02-01T00:00:00.000Z'],
      [reviewedLongAgo, '2025-06-01T00:00:00.000Z'],
    ]
    for (const [id, at] of reviewStamps) {
      await ownerPool.query('UPDATE memories SET last_reviewed_at = $2 WHERE id = $1', [id, at])
    }

    const page = await withTenant(userA, (tx) =>
      staleCandidates(tx, userA, ALL, cutoff, 25, STALE_TYPES),
    )
    // Reviewed after the cutoff: out. Never reviewed: judged by updated_at, as
    // before. Reviewed before the cutoff: still stale, ranked by its review
    // (2025-06) — AFTER the never-reviewed row (2025-03), though its updated_at
    // (2025-01) is older: least-fresh first.
    expect(page.items.map((r) => r.id)).toEqual([neverReviewed, reviewedLongAgo])
    expect(page.totalCount).toBe(2)
  })

  it('type allowlist: of all 8 types stale, exactly the reviewable 4 surface (issue #44)', async () => {
    // One stale row per memory type. The predicate is memory_type IN (allowlist):
    // decision/preference/blocker/fact are IN; commitment/pattern/note/event are
    // OUT — the imported event/note rows that flooded the prod briefing stay out.
    const allTypes = [
      'decision',
      'commitment',
      'blocker',
      'fact',
      'preference',
      'pattern',
      'note',
      'event',
    ] as const
    const seeded = new Map<string, string>()
    for (const t of allTypes) {
      seeded.set(t, await seedMemory(userA, t, { updatedAt: '2025-06-01T00:00:00.000Z' }))
    }

    const page = await withTenant(userA, (tx) =>
      staleCandidates(tx, userA, ALL, new Date('2026-01-01T00:00:00.000Z'), 25, STALE_TYPES),
    )
    const ids = new Set(page.items.map((r) => r.id))
    for (const t of STALE_TYPES) {
      expect(ids.has(seeded.get(t) as string), `${t} should be a stale candidate`).toBe(true)
    }
    for (const t of ['commitment', 'pattern', 'note', 'event']) {
      expect(ids.has(seeded.get(t) as string), `${t} should NOT be a stale candidate`).toBe(false)
    }
    expect(page.totalCount).toBe(STALE_TYPES.length)
  })

  it('back-compat: omitting memoryTypes keeps the legacy NOT-commitment filter', async () => {
    // A 0.6.2 positional caller passes five args (no allowlist). That call must
    // keep its exact prior semantics: every non-commitment stale row surfaces,
    // including note/event (Codex P1, comment 3702700238).
    const staleNote = await seedMemory(userA, 'note', { updatedAt: '2025-06-01T00:00:00.000Z' })
    const staleCommitment = await seedMemory(userA, 'commitment', {
      updatedAt: '2025-06-01T00:00:00.000Z',
    })
    await seedCommitment(userA, staleCommitment)

    const page = await withTenant(userA, (tx) =>
      staleCandidates(tx, userA, ALL, new Date('2026-01-01T00:00:00.000Z'), 25),
    )
    const ids = page.items.map((r) => r.id)
    expect(ids).toContain(staleNote)
    expect(ids).not.toContain(staleCommitment)
  })

  it('RLS isolates: B does not see A stale memories', async () => {
    await seedMemory(userA, 'fact', { updatedAt: '2025-06-01T00:00:00.000Z' })
    const page = await withTenant(userB, (tx) =>
      staleCandidates(tx, userB, ALL, new Date('2026-01-01T00:00:00.000Z'), 25, STALE_TYPES),
    )
    expect(page.items).toHaveLength(0)
    expect(page.totalCount).toBe(0)
  })
})

describe('staleCandidates project-activity order (runtime role)', () => {
  const CUTOFF = new Date('2026-01-01T00:00:00.000Z')
  const month = (m: number) => `2025-${String(m).padStart(2, '0')}-01T00:00:00.000Z`

  /** A stale fact touched in month `touched`, recorded then unless said otherwise. */
  const stale = (
    project: string | null,
    touched: number,
    opts: { scope?: string; userId?: string; recordedAt?: string } = {},
  ) =>
    seedMemory(opts.userId ?? userA, 'fact', {
      project,
      ...(opts.scope ? { scope: opts.scope } : {}),
      updatedAt: month(touched),
      recordedAt: opts.recordedAt ?? month(touched),
    })

  /** A write that is never a candidate: it only dates its project's activity. */
  const write = (
    project: string | null,
    recorded: number,
    opts: { scope?: string; userId?: string; status?: string } = {},
  ) =>
    seedMemory(opts.userId ?? userA, 'note', {
      project,
      ...(opts.scope ? { scope: opts.scope } : {}),
      ...(opts.status ? { status: opts.status } : {}),
      recordedAt: month(recorded),
    })

  const read = (limit = 25, selector: Parameters<typeof staleCandidates>[2] = ALL) =>
    withTenant(userA, (tx) => staleCandidates(tx, userA, selector, CUTOFF, limit, STALE_TYPES))
  const ids = async () => (await read()).items.map((r) => r.id)

  it('ranks the active project first, most stale first inside it', async () => {
    const dormant = await stale('dormant', 1)
    const newer = await stale('active', 4)
    const older = await stale('active', 3)
    // Archived and non-reviewable rows are still writes.
    await write('active', 9, { status: 'archived' })

    expect(await ids()).toEqual([older, newer, dormant])

    const page = await read(1)
    expect(page.items.map((r) => r.id)).toEqual([older])
    expect(page.totalCount).toBe(3)
  })

  it('keeps the forgetting pass most stale first across projects', async () => {
    const dormant = await stale('dormant', 1)
    const active = await stale('active', 3)
    await write('active', 9)

    const singles = await withTenant(userA, (tx) =>
      staleSingles(tx, userA, {
        staleBefore: CUTOFF,
        memoryTypes: STALE_TYPES,
        limit: 25,
        contentChars: 100,
      }),
    )
    expect(singles.map((r) => r.id)).toEqual([dormant, active])
  })

  it('places the NULL-project group by its own latest write', async () => {
    const unfiled = await stale(null, 4)
    const older = await stale('older', 1)
    const newer = await stale('newer', 5)
    await write('older', 6)
    await write(null, 7)
    await write('newer', 8)

    expect(await ids()).toEqual([newer, unfiled, older])
    const filed = { kind: 'scope_project', scope: 'work', project: 'older' } as const
    const page = await read(25, { ...filed, includeUnscoped: true })
    expect(page.items.map((r) => r.id)).toEqual([unfiled, older])
  })

  it('keeps one project name in two scopes apart', async () => {
    const workRow = await stale('shared', 1)
    const personal = await stale('shared', 4, { scope: 'personal' })
    const other = await stale('other', 3)
    await write('other', 7)
    await write('shared', 9, { scope: 'personal' })

    expect(await ids()).toEqual([personal, other, workRow])
  })

  it('does not let one day of writes promote a retired project, however many', async () => {
    const retired = await stale('retired', 1)
    await write('retired', 2)
    // Quiet too, but written on two later days.
    const quiet = await stale('quiet', 3)
    await write('quiet', 4)
    for (const time of ['00:30', '08:00', '16:00', '23:30']) {
      await seedMemory(userA, 'note', {
        project: 'retired',
        recordedAt: `2025-09-01T${time}:00.000Z`,
      })
    }
    expect(await ids()).toEqual([quiet, retired])
    // Days are UTC days, whatever the session's time zone.
    const shifted = await withTenant(userA, async (tx) => {
      await tx.execute(sql`SET LOCAL TIME ZONE 'Pacific/Kiritimati'`)
      return staleCandidates(tx, userA, ALL, CUTOFF, 25, STALE_TYPES)
    })
    expect(shifted.items.map((r) => r.id)).toEqual([quiet, retired])

    // A second day is activity again.
    await write('retired', 8)
    expect(await ids()).toEqual([retired, quiet])
  })

  it('ranks a project written on a single day last', async () => {
    const twoDays = await stale('two-days', 1)
    await write('two-days', 2)
    const oneDay = await stale('one-day', 5)

    expect(await ids()).toEqual([twoDays, oneDay])
  })

  it('is not promoted by old history imported today', async () => {
    const current = await stale('current', 4)
    // Imported now (created_at = now) with its original recorded_at.
    const imported = await stale('imported', 2)

    expect(await ids()).toEqual([current, imported])
  })

  it("ignores another tenant's writes", async () => {
    const low = await stale('a', 2)
    const high = await stale('b', 3)
    await write('a', 9, { userId: userB })

    expect(await ids()).toEqual([high, low])
  })
})

describe('single-statement exact totalCount beyond the cap (runtime role, Codex P2 3372242177)', () => {
  // A tenant with MORE matching rows than the cap: the SAME statement that returns
  // the capped `items` ALSO carries `totalCount` = the TRUE total (a `count(*)
  // OVER()` window over the full predicate, evaluated before LIMIT). One statement
  // == one snapshot, so the count is provably consistent with the slice it ships
  // with. items length == cap; totalCount is exact.
  const CAP = 3
  const STALE_BEFORE = new Date('2026-01-01T00:00:00.000Z')
  const STALE_AT = '2025-06-01T00:00:00.000Z'

  it('openCommitments: totalCount is exact while items caps at the limit', async () => {
    await Promise.all(
      Array.from({ length: CAP + 2 }, async () => {
        const m = await seedMemory(userA, 'commitment')
        await seedCommitment(userA, m, { status: 'open' })
      }),
    )
    const page = await withTenant(userA, (tx) => openCommitments(tx, userA, ALL, CAP))
    expect(page.items).toHaveLength(CAP)
    expect(page.totalCount).toBe(CAP + 2)
  })

  it('activeBlockers: totalCount is exact while items caps at the limit', async () => {
    await Promise.all(Array.from({ length: CAP + 2 }, () => seedMemory(userA, 'blocker')))
    const page = await withTenant(userA, (tx) => activeBlockers(tx, userA, ALL, CAP))
    expect(page.items).toHaveLength(CAP)
    expect(page.totalCount).toBe(CAP + 2)
  })

  it('recentDecisions: totalCount is exact while items caps at the limit', async () => {
    await Promise.all(Array.from({ length: CAP + 2 }, () => seedMemory(userA, 'decision')))
    const page = await withTenant(userA, (tx) => recentDecisions(tx, userA, ALL, CAP))
    expect(page.items).toHaveLength(CAP)
    expect(page.totalCount).toBe(CAP + 2)
  })

  it('activePreferences: totalCount is exact while items caps at the limit', async () => {
    await Promise.all(Array.from({ length: CAP + 2 }, () => seedMemory(userA, 'preference')))
    const page = await withTenant(userA, (tx) => activePreferences(tx, userA, ALL, CAP))
    expect(page.items).toHaveLength(CAP)
    expect(page.totalCount).toBe(CAP + 2)
  })

  it('staleCandidates: totalCount is exact while items caps at the limit', async () => {
    await Promise.all(
      Array.from({ length: CAP + 2 }, () => seedMemory(userA, 'fact', { updatedAt: STALE_AT })),
    )
    const page = await withTenant(userA, (tx) =>
      staleCandidates(tx, userA, ALL, STALE_BEFORE, CAP, STALE_TYPES),
    )
    expect(page.items).toHaveLength(CAP)
    expect(page.totalCount).toBe(CAP + 2)
  })

  it('totalCount shares the list predicate: excludes superseded + archived rows', async () => {
    // A live blocker, an archived blocker, and a superseded (valid_to set) blocker.
    // Only the live one counts — the window count and the list use the SAME predicate
    // in the SAME statement.
    await seedMemory(userA, 'blocker', { status: 'active' })
    await seedMemory(userA, 'blocker', { status: 'archived' })
    await ownerPool.query(
      `INSERT INTO memories (user_id, memory_type, topic, content, content_hash, status, valid_to)
       VALUES ($1,'blocker','t','c',$2,'active', now())`,
      [userA, `briefing-superseded-${crypto.randomUUID()}`],
    )
    const page = await withTenant(userA, (tx) => activeBlockers(tx, userA, ALL, 25))
    expect(page.items).toHaveLength(1)
    expect(page.totalCount).toBe(1)
  })

  it('empty result yields totalCount 0 (no row to read the window from)', async () => {
    const page = await withTenant(userA, (tx) => activeBlockers(tx, userA, ALL, CAP))
    expect(page.items).toHaveLength(0)
    expect(page.totalCount).toBe(0)
  })

  it('RLS isolates the counts: B sees zero of A rows', async () => {
    const m = await seedMemory(userA, 'commitment')
    await seedCommitment(userA, m, { status: 'open' })
    await seedMemory(userA, 'blocker')
    const commitB = await withTenant(userB, (tx) => openCommitments(tx, userB, ALL, 25))
    const blockB = await withTenant(userB, (tx) => activeBlockers(tx, userB, ALL, 25))
    expect(commitB.totalCount).toBe(0)
    expect(blockB.totalCount).toBe(0)
  })
})
