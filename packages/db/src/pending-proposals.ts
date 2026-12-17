// SPDX-License-Identifier: Apache-2.0
// The briefing's pending-proposal counts (issue #662, criterion 11): the
// proposals `review_proposals` lists as pending, by kind, in ONE statement.
//
// One statement is one snapshot under READ COMMITTED, so the four counts agree
// with each other (the briefing-read.ts discipline). Each count is BOUNDED: it
// reads at most `cap` index entries of (user_id, status) through the kind's
// `*_review_idx` and saturates there, so a backlog never makes the briefing
// slower. Every subquery binds the caller's user_id (the RLS backstop aside).
//
// Observability (hard rule 6): counts only; nothing is logged.
import { sql } from 'drizzle-orm'
import type { TenantTx } from './client.js'
import {
  consolidationProposals,
  factProposals,
  resolutionProposals,
  retentionProposals,
} from './schema/memory.js'

/** Pending proposals by kind, each at most the cap the caller passed. */
export interface PendingProposalCountsRow {
  edge: number
  fact: number
  resolution: number
  retention: number
}

type ProposalTable =
  | typeof consolidationProposals
  | typeof factProposals
  | typeof resolutionProposals
  | typeof retentionProposals

function boundedPending(table: ProposalTable, userId: string, cap: number) {
  return sql`(SELECT count(*)::int FROM (
    SELECT 1 FROM ${table}
    WHERE ${table.userId} = ${userId}::uuid AND ${table.status} = 'proposed'
    LIMIT ${cap}
  ) AS pending)`
}

/** Count the tenant's pending proposals of each kind, saturating at `cap`. */
export async function countPendingProposals(
  tx: TenantTx,
  userId: string,
  cap: number,
): Promise<PendingProposalCountsRow> {
  const result = await tx.execute(sql`
    SELECT ${boundedPending(consolidationProposals, userId, cap)} AS edge,
           ${boundedPending(factProposals, userId, cap)} AS fact,
           ${boundedPending(resolutionProposals, userId, cap)} AS resolution,
           ${boundedPending(retentionProposals, userId, cap)} AS retention
  `)
  const [row] = result.rows as unknown as PendingProposalCountsRow[]
  return row ?? { edge: 0, fact: 0, resolution: 0, retention: 0 }
}
