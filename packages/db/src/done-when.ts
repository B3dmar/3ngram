// SPDX-License-Identifier: Apache-2.0
// The write-time check on a memory-id `doneWhen` (issue #662): the id must name
// a commitment or blocker in the caller's account. SQL ONLY (hard rule 5): the
// value's shape is `doneWhenSchema` in @3ngram/schema; this module only reads.
//
// Runs inside the caller's withTenant() transaction and binds the caller's
// user_id, so another tenant's memory and a nonexistent id are the same miss
// and raise the same error: existence never leaks across accounts.
//
// Observability (hard rule 6): the error carries no id and no value.
import { parseDoneWhen } from '@3ngram/schema'
import { and, eq, inArray } from 'drizzle-orm'
import type { TenantTx } from './client.js'
import { memories } from './schema/memory.js'

/** Memory types a `doneWhen` may reference. */
const DONE_WHEN_TARGET_TYPES = ['commitment', 'blocker'] as const

/**
 * A memory-id `doneWhen` that names no commitment or blocker in this account:
 * missing, another tenant's, or another memory type. One error for all three.
 */
export class DoneWhenTargetNotFoundError extends Error {
  constructor() {
    super('doneWhen must be the memory id of a commitment or blocker in this account')
    this.name = 'DoneWhenTargetNotFoundError'
  }
}

/**
 * Throw {@link DoneWhenTargetNotFoundError} unless `doneWhen` is absent, a
 * GitHub reference (checked by shape alone), or the id of a commitment or
 * blocker this tenant owns. Superseded and archived targets are accepted: the
 * checker reports them, so the owner can point `doneWhen` at the successor.
 */
export async function assertDoneWhenTarget(
  tx: TenantTx,
  userId: string,
  doneWhen: string | null | undefined,
): Promise<void> {
  if (doneWhen == null) return
  const reference = parseDoneWhen(doneWhen)
  if (reference === null) throw new DoneWhenTargetNotFoundError()
  if (reference.kind !== 'memory') return
  const [target] = await tx
    .select({ id: memories.id })
    .from(memories)
    .where(
      and(
        eq(memories.userId, userId),
        eq(memories.id, reference.memoryId),
        inArray(memories.memoryType, [...DONE_WHEN_TARGET_TYPES]),
      ),
    )
    .limit(1)
  if (target === undefined) throw new DoneWhenTargetNotFoundError()
}
