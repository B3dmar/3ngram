// SPDX-License-Identifier: Apache-2.0
// One resolution proposal as a transport returns it: the review_proposals MCP
// tool and the REST evidence staging route (issue #662) share this shape.
import type { ResolutionProposalRecord } from '@3ngram/core'

/**
 * Shape a core resolution-proposal record for an output (Dates -> ISO), by
 * source (issue #662): a closer record carries its run and probability, an
 * evidence record the reference checked and the state observed. The columns
 * the other source forbids are never emitted.
 */
export function toResolutionProposalOutput(p: ResolutionProposalRecord) {
  const lifecycle = {
    status: p.status,
    decidedAt: p.decidedAt === null ? null : p.decidedAt.toISOString(),
    createdAt: p.createdAt.toISOString(),
  }
  if (p.source === 'evidence') {
    return {
      id: p.id,
      memoryId: p.memoryId,
      source: p.source,
      evidenceReference: p.evidenceReference,
      evidenceState: p.evidenceState,
      evidenceObservedAt: p.evidenceObservedAt?.toISOString() ?? null,
      ...lifecycle,
    }
  }
  return {
    id: p.id,
    memoryId: p.memoryId,
    source: p.source,
    sessionRunId: p.sessionRunId,
    probability: p.probability,
    ...lifecycle,
  }
}
