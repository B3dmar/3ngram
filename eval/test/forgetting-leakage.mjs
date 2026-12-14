// SPDX-License-Identifier: Apache-2.0
// Shared label-leakage checks for the invented forgetting fixtures (eval/fixtures/README.md):
// the cue-word lists a lexical shortcut would use, the give-away words no fixture memory may
// carry, and the best one-feature threshold rule's accuracy above the majority baseline.
// A helper, not a test file: `node --test` runs only *.test.mjs.

/** Update words, read on a newer memory (a pair's newer side, or a single's neighbours). */
export const UPDATE_CUE = /\b(since|from|now|after|moved|new|became|changed|switched)\b/i
/** Time-bound words, read on a single's own content. */
export const TIME_CUE = /\b(during|until|while|this|next|before|week|weekend|day)\b/i
/** Words that would state the label outright. */
export const GIVEAWAY =
  /\b(obsolete|supersed\w*|deprecat\w*|outdated|no longer|stale|legacy|archiv\w*|replac\w*|instead of|anymore|formerly|previously|used to|old|expired)\b/i

/** Best one-feature threshold rule's accuracy above the majority baseline. */
export function stumpGain(xs, ys) {
  const pos = ys.filter(Boolean).length
  const base = Math.max(pos, ys.length - pos)
  const order = xs.map((x, i) => [x, ys[i]]).sort((a, b) => a[0] - b[0])
  let best = base
  let leftPos = 0
  order.forEach(([x, y], i) => {
    leftPos += y ? 1 : 0
    if (order[i + 1]?.[0] === x) return
    const left = i + 1
    best = Math.max(best, left - 2 * leftPos + pos, ys.length - left + 2 * leftPos - pos)
  })
  return (best - base) / ys.length
}
