// SPDX-License-Identifier: Apache-2.0
// What the forgetting judge was asked and who answered, for tying a selected threshold to the
// question text and the model it was selected under (#600). Records requests only in memory;
// the digests below carry the server-authored question text, never a memory's content.
import { createHash } from 'node:crypto'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const REF = /\b[sp]\d+(?:n\d+)?\b/g

/**
 * The server-authored question text the judge was asked: each question's type and instructions
 * and each choice key with its criterion, positional refs normalised, as a sorted set of
 * per-line digests. The same wording gives the same parts on any candidate set; a candidate set
 * that never needs one choice (say, no neighbours, so no supersede) gives a subset.
 */
export function criteriaParts(requests) {
  const lines = new Set()
  for (const request of requests) {
    for (const q of Object.values(request.questions)) {
      lines.add(JSON.stringify(['question', q.type, q.instructions.replace(REF, '<ref>')]))
      for (const [key, text] of Object.entries(q.criteria ?? {})) {
        lines.add(
          JSON.stringify(['criterion', key.replace(REF, '<ref>'), text.replace(REF, '<ref>')]),
        )
      }
    }
  }
  return [...lines].map(sha256).sort()
}

/** One digest over the parts, for reports and a quick comparison; null when nothing was asked. */
export function partsSha256(parts) {
  return parts.length === 0 ? null : sha256(JSON.stringify(parts))
}

/** Digest of the question text the judge was asked (see criteriaParts). */
export function criteriaSha256(requests) {
  return partsSha256(criteriaParts(requests))
}

/**
 * Whether a run asked only question text the selection run also asked. A changed wording adds
 * a part the selection never saw, so it fails; a part the run never needed does not.
 */
export function askedWithin(parts, selectedParts) {
  const selected = new Set(selectedParts)
  return parts.length > 0 && parts.every((part) => selected.has(part))
}

/** The one model that answered every verdict; a run answered by more than one is refused. */
export function runModel(verdicts) {
  const models = [...new Set(verdicts.map((v) => v.model))]
  if (models.length > 1) {
    throw new Error(`the judge answered with more than one model (${models.join(', ')})`)
  }
  return models[0] ?? null
}

/** A gateway that records every decide() request before passing it on. */
export function recordDecide(gateway) {
  const requests = []
  const recorded = new Proxy(gateway, {
    get(target, prop) {
      if (prop === 'decide') {
        return (request, operation) => {
          requests.push(request)
          return target.decide(request, operation)
        }
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { gateway: recorded, requests }
}
