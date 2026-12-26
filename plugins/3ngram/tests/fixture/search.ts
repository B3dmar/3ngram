// SPDX-License-Identifier: Apache-2.0

import { InputError } from './reads.ts'
import type { Account, Memory } from './store.ts'

// search, as the test instance answers it: every word of the query matched
// case-insensitively against topic and content, the filters applied first,
// superseded memories kept but ranked below live ones, as the hosted search
// does. Chronological order lists newest first and needs a filter.

export type SearchInput = {
  query?: string
  order?: 'relevance' | 'chronological'
  limit?: number
  memoryType?: string
  memoryTypes?: string[]
  scope?: string
  project?: string
  status?: 'active' | 'archived'
  projection?: 'full' | 'compact'
  cursor?: string
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9/-]+/)
    .filter((w) => w.length > 1)
}

function score(m: Memory, query: string): number {
  const haystack = `${m.topic} ${m.content}`.toLowerCase()
  const terms = words(query)
  if (terms.length === 0) return 0
  const hits = terms.filter((t) => haystack.includes(t)).length
  return hits / terms.length
}

function passesFilters(m: Memory, input: SearchInput): boolean {
  const types = input.memoryTypes ?? (input.memoryType ? [input.memoryType] : undefined)
  if (types && !types.includes(m.memoryType)) return false
  if (input.scope && m.scope !== input.scope) return false
  if (input.project && m.project !== input.project) return false
  return m.status === (input.status ?? 'active')
}

function hit(m: Memory, s: number, compact: boolean): object {
  const base = {
    id: m.id,
    memoryType: m.memoryType,
    topic: m.topic,
    score: s,
    superseded: m.supersededBy !== null,
    scope: m.scope,
    project: m.project,
    ...(m.commitment && { commitmentStatus: m.commitment.status }),
  }
  if (compact) return base
  return { ...base, content: m.content, contentLength: m.content.length, truncated: false }
}

export function search(account: Account, input: SearchInput): object {
  const order = input.order ?? 'relevance'
  const limit = Math.min(Math.max(input.limit ?? 5, 1), 25)
  const pool = [...account.memories.values()].filter((m) => passesFilters(m, input))
  let ranked: { m: Memory; s: number }[]
  if (order === 'chronological') {
    if (input.query !== undefined)
      throw new InputError('query is not accepted in chronological order')
    if (
      !input.memoryType &&
      !input.memoryTypes &&
      !input.scope &&
      !input.project &&
      !input.status
    ) {
      throw new InputError('chronological order needs at least one filter')
    }
    ranked = pool
      .sort((x, y) => Date.parse(y.recordedAt) - Date.parse(x.recordedAt))
      .map((m) => ({ m, s: 0 }))
  } else {
    if (!input.query) throw new InputError('query is required in relevance order')
    const query = input.query
    const below = (m: Memory) => (m.supersededBy ? 1 : 0)
    ranked = pool
      .map((m) => ({ m, s: score(m, query) }))
      .filter((r) => r.s > 0)
      .sort((x, y) => below(x.m) - below(y.m) || y.s - x.s)
  }
  const offset = input.cursor ? Number(Buffer.from(input.cursor, 'base64url').toString('utf8')) : 0
  if (!Number.isInteger(offset) || offset < 0) throw new InputError('invalid cursor')
  const page = ranked.slice(offset, offset + limit)
  const next = offset + page.length
  return {
    hits: page.map((r) => hit(r.m, r.s, input.projection === 'compact')),
    count: page.length,
    hasMore: ranked.length > next,
    ...(ranked.length > next && {
      nextCursor: Buffer.from(String(next), 'utf8').toString('base64url'),
    }),
  }
}
