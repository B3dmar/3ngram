// SPDX-License-Identifier: Apache-2.0
// What the notes and memory arms hold, in one of three setups:
//
//   small         every task's rule and a few unrelated decisions; the agent is told to consult them
//   large         about 2,000 decisions of 46 services. Other services answer the tasks' questions
//                 their own way, and an outdated answer of our own comes before each rule
//   large-untold  the same decisions, but the prompt only says where they are, not to look. The
//                 memory arm is still told to search, by the product's own server instructions
//
// Both arms get the same entries, oldest first. Only the file has dates; 3ngram records when each
// one was stored and marks the outdated ones as superseded.
import { backgroundDecisions } from './background.mjs'
import { OTHER_DECISIONS } from './decisions.mjs'
import { TASKS } from './tasks.mjs'

export const SETUPS = Object.freeze({
  small: { large: false, told: true },
  large: { large: true, told: true },
  'large-untold': { large: true, told: false },
})
const OWN_SERVICE = 'Harbor'
const FIRST_DAY = Date.UTC(2023, 0, 2)
const DAYS = 1_200

/** A small seeded generator (mulberry32), so a run's order can be reproduced. */
export function seededRandom(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function shuffled(items, seed) {
  const random = seededRandom(seed)
  const result = [...items]
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
}

const own = ({ topic, content }) => ({
  service: OWN_SERVICE,
  topic,
  content: `${OWN_SERVICE}: ${content}`,
})

function largeCorpus(seed) {
  const pairs = TASKS.map(({ rule, outdated }) => {
    const before = own({ topic: rule.topic, content: outdated })
    return [before, { ...own(rule), replaces: before }]
  })
  const others = [...OTHER_DECISIONS.map(own), ...backgroundDecisions()]
  const entries = shuffled([...pairs.flat(), ...others], seed)
  // The outdated answer is always the older of the two.
  for (const [before, rule] of pairs) {
    const [i, j] = [entries.indexOf(before), entries.indexOf(rule)]
    if (i > j) [entries[i], entries[j]] = [rule, before]
  }
  entries.forEach((entry, i) => {
    const day = FIRST_DAY + Math.floor((i * DAYS) / entries.length) * 86_400_000
    entry.date = new Date(day).toISOString().slice(0, 10)
  })
  return entries
}

/** The decisions of one setup: `{ topic, content }`, and in the large ones who, when and what it replaced. */
export function corpus(seed, setup = 'small') {
  if (SETUPS[setup].large) return largeCorpus(seed)
  return shuffled([...TASKS.map((task) => task.rule), ...OTHER_DECISIONS], seed)
}

/** The same decisions as a plain file. */
export function asNotes(decisions) {
  const body = decisions.map(({ service, topic, content, date, replaces }) => {
    const heading = date ? `${date} | ${service} | ${topic}` : topic
    const note = replaces ? `\nReplaces the ${service} decision of ${replaces.date}.\n` : ''
    return `## ${heading}\n\n${content}\n${note}`
  })
  return `# Decisions\n\n${body.join('\n')}`
}

/** Groups to store at once, in order. A group ends before a rule whose outdated answer is in it. */
export function storingGroups(decisions, size) {
  const groups = [[]]
  for (const decision of decisions) {
    const waits = groups.at(-1).some(({ content }) => content === decision.replaces?.content)
    if (waits || groups.at(-1).length === size) groups.push([])
    groups.at(-1).push(decision)
  }
  return groups
}
