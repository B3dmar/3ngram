// SPDX-License-Identifier: Apache-2.0

import { dashboardSearchQuerySchema, searchQueryV3Schema } from '@3ngram/schema'
import { describe, expect, it } from 'vitest'
import { ZodError } from 'zod'
import {
  CursorQueryMismatchError,
  decodeCursor,
  decodeSearchCursor,
  encodeCursor,
  searchFingerprint,
} from '../src/cursor.js'

const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'

describe('dashboard search cursor codec (v2 frozen ordering)', () => {
  it('round-trips a v2 frozen-ordering payload through an opaque token', () => {
    const payload = { v: 2 as const, ids: [ID_A, ID_B], scores: [1.2345, 0.8], off: 1 }
    const token = encodeCursor(payload)
    expect(token).not.toContain('+')
    expect(token).not.toContain('/')
    expect(token).not.toContain('=')
    expect(decodeCursor(token)).toEqual(payload)
  })

  it('preserves negative and zero scores (superseded rows rank below zero)', () => {
    const payload = { v: 2 as const, ids: [ID_A], scores: [-0.5], off: 0 }
    expect(decodeCursor(encodeCursor(payload))).toEqual(payload)
  })

  it('returns undefined for a legacy v1 cursor so pagination restarts at page 1', () => {
    const legacy = Buffer.from(JSON.stringify({ s: 1.5, id: ID_B }), 'utf8').toString('base64url')
    expect(decodeCursor(legacy)).toBeUndefined()
  })

  it('throws a ZodError on a garbled token (mapped to 400 at the boundary)', () => {
    expect(() => decodeCursor('!!!not-base64-json!!!')).toThrow(ZodError)
  })

  it('throws a ZodError when the payload is neither v2 nor a legacy v1 cursor', () => {
    const wrong = Buffer.from(JSON.stringify({ nonsense: true }), 'utf8').toString('base64url')
    expect(() => decodeCursor(wrong)).toThrow(ZodError)
  })

  it('throws a ZodError when ids and scores lengths disagree', () => {
    const bad = Buffer.from(
      JSON.stringify({ v: 2, ids: [ID_A, ID_B], scores: [0.9], off: 0 }),
      'utf8',
    ).toString('base64url')
    expect(() => decodeCursor(bad)).toThrow(ZodError)
  })

  it('round-trips a payload carrying the query fingerprint', () => {
    const fp = searchFingerprint('find me', { scope: 'work' })
    const payload = {
      v: 2 as const,
      ids: [ID_A],
      scores: [0.9],
      off: 0,
      fp,
      policyScope: 'work',
    }
    expect(decodeCursor(encodeCursor(payload))).toEqual(payload)
  })

  it('round-trips the nullable policy binding and accepts legacy v2 omission', () => {
    const unscoped = { v: 2 as const, ids: [ID_A], scores: [0.9], off: 0, policyScope: null }
    expect(decodeCursor(encodeCursor(unscoped))).toEqual(unscoped)

    const legacyV2 = { v: 2 as const, ids: [ID_A], scores: [0.9], off: 0 }
    expect(decodeCursor(encodeCursor(legacyV2))).toEqual(legacyV2)
  })
})

describe('searchFingerprint — stable query+filter binding', () => {
  it('is 16 lowercase hex chars and deterministic', () => {
    const fp = searchFingerprint('find me', { scope: 'work' })
    expect(fp).toMatch(/^[0-9a-f]{16}$/)
    expect(searchFingerprint('find me', { scope: 'work' })).toBe(fp)
  })

  it('normalizes filter key order, undefined axes, and the memoryTypes OR-set', () => {
    const fp = searchFingerprint('find me', {
      scope: 'work',
      memoryTypes: ['decision', 'note'],
      recordedAfter: new Date('2026-01-01T00:00:00Z'),
    })
    expect(
      searchFingerprint('find me', {
        recordedAfter: new Date('2026-01-01T00:00:00Z'),
        memoryTypes: ['note', 'decision'],
        scope: 'work',
        project: undefined,
      }),
    ).toBe(fp)
  })

  it('hashes the POST-PARSE query verbatim — the schema boundary owns trimming (issue #58)', () => {
    // Both transports fingerprint the schema-PARSED query, and both query
    // schemas .trim() at parse — so an edge-whitespace variant of the same
    // search reaches searchFingerprint already normalized and binds to the
    // same cursor. searchFingerprint itself must NOT re-normalize: it hashes
    // exactly the text core embeds.
    const fp = searchFingerprint('find me', { scope: 'work' })
    expect(
      searchFingerprint(searchQueryV3Schema.parse({ query: '  find me ' }).query, {
        scope: 'work',
      }),
    ).toBe(fp)
    expect(
      searchFingerprint(dashboardSearchQuerySchema.parse({ query: '\nfind me\t' }).query, {
        scope: 'work',
      }),
    ).toBe(fp)
    // Pre-parse (edge-whitespace) text is a DIFFERENT hash input — proof the
    // function itself does not trim.
    expect(searchFingerprint('  find me ', { scope: 'work' })).not.toBe(fp)
  })

  it('changes when the query or a filter changes (case included — it alters retrieval)', () => {
    const fp = searchFingerprint('find me', { scope: 'work' })
    expect(searchFingerprint('find you', { scope: 'work' })).not.toBe(fp)
    expect(searchFingerprint('find me', { scope: 'personal' })).not.toBe(fp)
    expect(searchFingerprint('find me', {})).not.toBe(fp)
    expect(searchFingerprint('Find me', { scope: 'work' })).not.toBe(fp)
  })

  it('distinguishes a policy-applied scope from the same explicit scope', () => {
    const explicit = searchFingerprint('find me', { scope: 'work' }, 'work')
    const policyApplied = searchFingerprint('find me', {}, 'work', true)

    expect(explicit).toBe(searchFingerprint('find me', { scope: 'work' }))
    expect(policyApplied).not.toBe(explicit)
    expect(searchFingerprint('find me', {}, 'work', true)).toBe(policyApplied)
  })

  it('preserves INNER whitespace: core embeds the exact query, so "find\\nme" is a different search', () => {
    const fp = searchFingerprint('find me', { scope: 'work' })
    expect(searchFingerprint('find\nme', { scope: 'work' })).not.toBe(fp)
    expect(searchFingerprint('find  me', { scope: 'work' })).not.toBe(fp)
    // And the binding acts on it: a cursor issued for "find me" replayed with
    // "find\nme" is a typed mismatch, not a silent re-page.
    const bound = encodeCursor({ v: 2, ids: [ID_A], scores: [0.9], off: 0, fp })
    expect(() =>
      decodeSearchCursor(bound, searchFingerprint('find\nme', { scope: 'work' })),
    ).toThrow(CursorQueryMismatchError)
  })
})

describe('decodeSearchCursor — cursor↔query binding (verify-when-present)', () => {
  const FP = searchFingerprint('find me', { scope: 'work' })
  const BOUND = encodeCursor({ v: 2, ids: [ID_A], scores: [0.9], off: 0, fp: FP })

  it('accepts a continuation with the same query+filters', () => {
    expect(decodeSearchCursor(BOUND, FP)?.off).toBe(0)
  })

  it('rejects a cursor replayed against a different query with a typed error', () => {
    const other = searchFingerprint('something else', { scope: 'work' })
    expect(() => decodeSearchCursor(BOUND, other)).toThrow(CursorQueryMismatchError)
    expect(() => decodeSearchCursor(BOUND, other)).toThrow(
      'cursor was issued for a different query',
    )
  })

  it('accepts a fingerprint-less legacy v2 cursor (verify-when-present compatibility)', () => {
    const legacyV2 = encodeCursor({ v: 2, ids: [ID_A], scores: [0.9], off: 0 })
    expect(decodeSearchCursor(legacyV2, FP)?.ids).toEqual([ID_A])
  })

  it('still restarts at page 1 for a v1 keyset cursor', () => {
    const v1 = Buffer.from(JSON.stringify({ s: 1.5, id: ID_B }), 'utf8').toString('base64url')
    expect(decodeSearchCursor(v1, FP)).toBeUndefined()
  })
})

describe('packed relevance cursor (issue #453)', () => {
  const FP = searchFingerprint('find me', {})
  const ids = Array.from(
    { length: 50 },
    (_, i) => `01a0d7cb-4240-7e28-8e24-${i.toString(16).padStart(12, '0')}`,
  )
  const scores = ids.map((_, i) => 1 / (61 + i) - (i % 7 === 0 ? 0.5 : 0))
  const payload = { v: 2 as const, ids, scores, off: 10, fp: FP, policyScope: null }
  const jsonToken = (value: unknown) =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
  const bytes = () => Buffer.from(encodeCursor(payload), 'base64url')
  const tamper = (edit: (b: Buffer) => unknown) => {
    const b = bytes()
    edit(b)
    return b.toString('base64url')
  }

  it('keeps a 50-entry pool within 1,700 characters, longest scope included', () => {
    for (const policyScope of [null, 'work', 'a'.repeat(64)]) {
      const token = encodeCursor({ ...payload, policyScope })
      expect(token.length).toBeLessThanOrEqual(1700)
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/)
    }
  })

  it('returns bit-identical scores and the same ids', () => {
    const awkward = [0.1 + 0.2, -0, Number.MIN_VALUE, -1.2345678901234e-9, 1e300]
    const some = { ...payload, ids: ids.slice(0, 5), scores: awkward, off: 5 }
    const decoded = decodeCursor(encodeCursor(some))
    expect(decoded).toEqual(some)
    if (decoded?.v !== 2) throw new Error('expected v2')
    awkward.forEach((score, i) => {
      expect(Object.is(decoded.scores[i], score)).toBe(true)
    })
  })

  it.each([1, 2, 3, 4, 5, 63, 64])('round-trips a %i-character policy scope', (length) => {
    const scoped = { ...payload, policyScope: 'w-9z'.repeat(16).slice(0, length) }
    expect(decodeCursor(encodeCursor(scoped))).toEqual(scoped)
  })

  it('omits policyScope when the payload had none, and holds the 1000-entry maximum', () => {
    const many = Array.from({ length: 1000 }, () => ids[0] as string)
    const big = { v: 2 as const, ids: many, scores: many.map(() => 1), off: 1000, fp: FP }
    expect(decodeCursor(encodeCursor(big))).toEqual(big)
  })

  it('still pages a JSON v2 cursor minted before the deploy', () => {
    expect(decodeSearchCursor(jsonToken(payload), FP)).toEqual(payload)
  })

  it('binds the packed cursor to its search', () => {
    expect(() => decodeSearchCursor(encodeCursor(payload), searchFingerprint('other', {}))).toThrow(
      CursorQueryMismatchError,
    )
  })

  it.each([
    ['header cut short', () => bytes().subarray(0, 8).toString('base64url')],
    ['truncated entries', () => bytes().subarray(0, -1).toString('base64url')],
    ['trailing bytes', () => Buffer.concat([bytes(), Buffer.alloc(1)]).toString('base64url')],
    ['unknown version', () => tamper((b) => b.writeUInt8(6, 0))],
    ['count above the entries', () => tamper((b) => b.writeUInt16BE(65535, 11))],
    ['count below the entries', () => tamper((b) => b.writeUInt16BE(49, 11))],
    ['offset past the end', () => tamper((b) => b.writeUInt16BE(51, 9))],
    ['oversized scope length', () => tamper((b) => b.writeUInt8(65, 13))],
    ['NaN score', () => tamper((b) => b.writeDoubleBE(Number.NaN, b.length - 8))],
    [
      'infinite score',
      () => tamper((b) => b.writeDoubleBE(Number.POSITIVE_INFINITY, b.length - 8)),
    ],
    ['invalid uuid', () => tamper((b) => b.fill(0x11, 14, 30))],
    ['oversized token', () => `${encodeCursor(payload)}${'A'.repeat(40_000)}`],
  ])('rejects %s as a ZodError', (_name, token) => {
    expect(() => decodeCursor(token())).toThrow(ZodError)
  })
})
