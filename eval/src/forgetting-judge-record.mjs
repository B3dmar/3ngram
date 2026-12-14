// SPDX-License-Identifier: Apache-2.0
// What the forgetting judge was asked and who answered, for tying a selected threshold to the
// question text and the model it was selected under (#600). Records requests only in memory;
// the digests below carry the server-authored question text, never a memory's content.
import { createHash } from 'node:crypto'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const REF = /\b[sp]\d+(?:n\d+)?\b/g

const norm = (text) => text.replace(REF, '<ref>')

/**
 * The server-authored question text the judge was asked, as one digest per distinct question
 * shape: a question's type and instructions with its set of choice keys and criteria,
 * positional refs normalised. Every neighbour adds a supersede choice that normalises to the
 * same line, so the pass asks two shapes: with neighbours and without. The same wording gives
 * the same parts on any candidate set; a candidate set that needs only one shape gives a subset.
 */
export function criteriaParts(requests) {
  const shapes = new Set()
  for (const request of requests) {
    for (const q of Object.values(request.questions)) {
      const choices = new Set(
        Object.entries(q.criteria ?? {}).map(([key, text]) =>
          JSON.stringify([norm(key), norm(text)]),
        ),
      )
      shapes.add(JSON.stringify([q.type, norm(q.instructions), [...choices].sort()]))
    }
  }
  return [...shapes].map(sha256).sort()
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
 * Whether every question a run asked has a shape the selection run also asked. Changed wording,
 * or a choice added or dropped, makes a shape the selection never saw, so it fails; a shape the
 * run never needed (say, no candidate with a neighbour) does not.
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
