// SPDX-License-Identifier: Apache-2.0
// A commitment's done-condition (issue #662): an explicit, optional reference
// to the evidence that says the commitment is done. Never inferred from the
// commitment's text; the user (or their agent) declares it.
//
// A `doneWhen` holds exactly one of:
//   - a GitHub issue or pull request URL of one exact shape,
//     https://github.com/<owner>/<repo>/issues/<n> or .../pull/<n>;
//   - the memory id of a commitment or blocker in the same account.
// The shape is checked here; whether a memory id names a commitment or blocker
// the caller owns is a read, so the write path checks it (hard rule 2: this is
// the one place the value's rule lives).
//
// A local checker reads the reference and, when it reports a done state, stages
// a resolution proposal with `source = 'evidence'` for the owner to accept or
// reject. Nothing resolves automatically.
import { z } from 'zod'

/**
 * Upper bound (characters) on a stored `doneWhen` and on an evidence
 * proposal's reference. The DB length CHECKs are generated from it.
 */
export const MAX_DONE_WHEN_LENGTH = 300

/**
 * The one GitHub reference shape a `doneWhen` accepts. Groups: owner, repo,
 * kind (`issues` | `pull`), number. A repository name made only of dots is
 * refused, so a reference can never walk out of `repos/<owner>/<repo>/` when a
 * checker builds its API path from these groups.
 */
export const GITHUB_DONE_WHEN_PATTERN =
  /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/(?!\.+\/)([A-Za-z0-9._-]{1,100})\/(issues|pull)\/([1-9][0-9]{0,9})$/

const githubDoneWhenSchema = z.string().max(MAX_DONE_WHEN_LENGTH).regex(GITHUB_DONE_WHEN_PATTERN)

// Lower-cased so a stored memory reference compares equal however the caller
// spelled the id.
const memoryDoneWhenSchema = z.uuid().toLowerCase()

/**
 * The done-condition value. One message for every refusal, so a caller sees
 * the two accepted forms instead of a nested union report.
 */
export const doneWhenSchema = z.union([memoryDoneWhenSchema, githubDoneWhenSchema], {
  error:
    'doneWhen must be a GitHub issue or pull request URL (https://github.com/<owner>/<repo>/issues/<n> or https://github.com/<owner>/<repo>/pull/<n>) or the memory id of a commitment or blocker',
})
export type DoneWhen = z.infer<typeof doneWhenSchema>

/** What a `doneWhen` points at. */
export type DoneWhenReference =
  | { kind: 'github_issue' | 'github_pull'; owner: string; repo: string; number: number }
  | { kind: 'memory'; memoryId: string }

/**
 * Classify a stored (already validated) `doneWhen`. Returns null for a value
 * this rule would not accept, so a caller never acts on an unchecked string.
 */
export function parseDoneWhen(value: string): DoneWhenReference | null {
  const [, owner, repo, kind, number] = GITHUB_DONE_WHEN_PATTERN.exec(value) ?? []
  if (owner !== undefined && repo !== undefined && number !== undefined) {
    return {
      kind: kind === 'pull' ? 'github_pull' : 'github_issue',
      owner,
      repo,
      number: Number(number),
    }
  }
  const memory = memoryDoneWhenSchema.safeParse(value)
  return memory.success ? { kind: 'memory', memoryId: memory.data } : null
}

/**
 * The done state a reference can report, one per kind: a pull request is
 * `merged`, an issue is closed as `completed`, a commitment is `resolved` (and a
 * blocker that `resolve` archived reports `resolved` too). Anything else is not
 * done, and nothing is staged for it.
 */
export const evidenceDoneStateSchema = z.enum(['merged', 'completed', 'resolved'])
export type EvidenceDoneState = z.infer<typeof evidenceDoneStateSchema>

/** The only done state each reference kind can report. */
export const DONE_STATE_BY_REFERENCE_KIND = {
  github_pull: 'merged',
  github_issue: 'completed',
  memory: 'resolved',
} as const satisfies Record<DoneWhenReference['kind'], EvidenceDoneState>

/**
 * Who staged a resolution proposal: the session closer (a judged probability
 * for a session run) or the evidence checker (an observed done state for a
 * `doneWhen` reference). The DB CHECK on `resolution_proposals.source` is
 * generated from this enum.
 */
export const resolutionProposalSourceSchema = z.enum(['closer', 'evidence'])
export type ResolutionProposalSource = z.infer<typeof resolutionProposalSourceSchema>

/**
 * Which `resolution_proposals` columns each source carries; the table's
 * nullability CHECKs are generated from this map. A closer row keeps its
 * session run and judged probability and carries no evidence. An evidence row
 * carries the observed state and time and has no session run or probability
 * (an evidence proposal needs no session; a synthetic run would fake
 * provenance). Its reference is `allowed` rather than `required` only because
 * account erasure clears it in place; the staging path always sets it.
 */
export const RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE = {
  sessionRunId: { closer: 'required', evidence: 'forbidden' },
  probability: { closer: 'required', evidence: 'forbidden' },
  evidenceReference: { closer: 'forbidden', evidence: 'allowed' },
  evidenceState: { closer: 'forbidden', evidence: 'required' },
  evidenceObservedAt: { closer: 'forbidden', evidence: 'required' },
} as const satisfies Record<
  string,
  Record<ResolutionProposalSource, 'required' | 'forbidden' | 'allowed'>
>

const REFERENCE_LABEL = {
  github_pull: 'PR',
  github_issue: 'Issue',
  memory: 'Memory',
} as const satisfies Record<DoneWhenReference['kind'], string>

/**
 * The resolution reason an accepted evidence proposal records on its
 * commitment: what was checked, the state observed and the UTC day it was
 * observed, for example `PR B3dmar/3ngram#660 merged 2026-12-16`. Null when
 * the stored reference no longer parses (account erasure clears it), so the
 * accept then records no reason rather than an invented one. At most about 180
 * characters, inside the resolution reason bound.
 */
export function evidenceResolutionReason(
  reference: string | null,
  state: EvidenceDoneState,
  observedAt: Date,
): string | null {
  const parsed = reference === null ? null : parseDoneWhen(reference)
  if (parsed === null) return null
  const subject =
    parsed.kind === 'memory' ? parsed.memoryId : `${parsed.owner}/${parsed.repo}#${parsed.number}`
  const day = observedAt.toISOString().slice(0, 10)
  return `${REFERENCE_LABEL[parsed.kind]} ${subject} ${state} ${day}`
}
