// SPDX-License-Identifier: Apache-2.0
// Human-readable formatters for each command's SDK response. The DEFAULT output
// is this scannable text; `--json` bypasses it and prints the raw SDK response.
// Output types come from @3ngram/schema (the one validation boundary) — the CLI
// invents no shape.

import type { FactsToolOutputV2, RememberToolOutput, SearchRestResponseV2 } from '@3ngram/schema'

/** Format a `remember` result: the stored memory id/type/topic + embed status. */
export function formatRemember(result: RememberToolOutput): string {
  const { memory } = result
  const lines = [
    `remembered ${memory.memoryType} ${memory.id}`,
    `  topic:   ${memory.topic}`,
    `  scope:   ${memory.scope}${memory.project === null ? '' : ` / ${memory.project}`}`,
    `  embed:   ${result.embedded}`,
  ]
  if (result.commitmentId !== undefined) lines.push(`  commitment: ${result.commitmentId}`)
  return lines.join('\n')
}

/** Format `search` hits: a count header then one block per scored hit. */
export function formatSearch(result: SearchRestResponseV2): string {
  const scopeLine =
    result.appliedScope === undefined
      ? []
      : [`retrieval scope: ${result.appliedScope} (policy applied)`]
  if (result.count === 0) return [...scopeLine, 'no matches'].join('\n')
  const header = `${result.count} match${result.count === 1 ? '' : 'es'}`
  const blocks = result.hits.map((hit) => {
    // A server predating #319 sends no filing: print nothing rather than "undefined".
    const filing =
      hit.scope === undefined ? '' : hit.project == null ? hit.scope : `${hit.scope}/${hit.project}`
    const lifecycle =
      hit.commitmentStatus === undefined ? '' : ` commitment:${hit.commitmentStatus}`
    const head = `[${hit.score.toFixed(3)}] ${hit.memoryType} ${hit.id}${filing === '' ? '' : ` ${filing}`}${lifecycle}`
    return `${head}\n  ${hit.topic}\n  ${hit.content}`
  })
  return [...scopeLine, header, ...blocks].join('\n')
}

/** Format `facts`: a count header then one line per currently-valid fact row. */
export function formatFacts(result: FactsToolOutputV2): string {
  if (result.count === 0) return 'no facts'
  const header = `${result.count} fact${result.count === 1 ? '' : 's'}`
  const rows = result.facts.map((fact) => {
    const confidence = fact.confidence === null ? '' : ` (${fact.confidence})`
    const until = fact.validTo === null ? '' : ` until ${fact.validTo}`
    // A server predating #437 sends neither field: print nothing for them.
    const basis = fact.basis === undefined ? '' : ` basis:${fact.basis ?? 'unknown'}`
    const source = fact.memoryId === undefined ? '' : ` memory:${fact.memoryId}`
    return `${fact.subject} ${fact.predicate} ${fact.value}${confidence} [from ${fact.validFrom}${until}]${basis}${source}`
  })
  return [header, ...rows].join('\n')
}
