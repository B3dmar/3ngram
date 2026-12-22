// SPDX-License-Identifier: Apache-2.0

export type PairRuleAction = 'keep' | 'supersede' | 'conflict'

export interface PairReadingInput {
  contradict: boolean
  statesChange: boolean
  quote?: string | null | undefined
}

export interface PairDecisionResult {
  action: PairRuleAction
  /** Grounded substring quote from `newerContent` when `action === 'supersede'`, else `null`. */
  quote: string | null
}

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

/**
 * Verify that `quote` is a non-empty verbatim substring (modulo outer trim and
 * collapsed internal whitespace) of `newerContent`. Fails closed on missing,
 * non-string, empty, whitespace-only, or ungrounded quotes.
 */
export function extractGroundedQuote(
  quote: string | null | undefined,
  newerContent: string,
): string | null {
  if (typeof quote !== 'string' || typeof newerContent !== 'string') return null
  const normalizedQuote = normalizeText(quote)
  if (normalizedQuote.length === 0) return null
  const normalizedNewer = normalizeText(newerContent)
  if (!normalizedNewer.includes(normalizedQuote)) return null
  return normalizedQuote
}

/**
 * Deterministic #602 pair decision rule:
 * - `!contradict` -> `'keep'` (`quote: null`)
 * - `contradict && statesChange && groundedQuote !== null` -> `'supersede'` (`quote: groundedQuote`)
 * - otherwise (no change stated, or missing/ungrounded quote from `newer`) -> fail closed to `'conflict'` (`quote: null`)
 */
export function decidePairFromReading(
  reading: PairReadingInput,
  newerContent: string,
): PairDecisionResult {
  if (!reading.contradict) return { action: 'keep', quote: null }
  if (reading.statesChange) {
    const groundedQuote = extractGroundedQuote(reading.quote, newerContent)
    if (groundedQuote !== null) return { action: 'supersede', quote: groundedQuote }
  }
  return { action: 'conflict', quote: null }
}
