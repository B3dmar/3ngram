// SPDX-License-Identifier: Apache-2.0
// Timestamp semantics at the import boundary: JSON `null` on an optional
// timestamp is DB-NULL (absent) — never coerced to the 1970 epoch — while a
// required-position timestamp rejects null, and invalid strings always fail.
import { describe, expect, it } from 'vitest'
import {
  eventKindSchema,
  importEdgeInputSchema,
  importEventInputSchema,
  importEventKindSchema,
  importFactInputSchema,
  importMemoryInputSchema,
  importTimestampSchema,
  MAX_CONTENT_LENGTH,
  MAX_IMPORT_CONTENT_LENGTH,
  rememberInputSchema,
} from '../src/index.js'

const UUID_A = '01890b6e-0000-7000-8000-000000000001'
const UUID_B = '01890b6e-0000-7000-8000-000000000002'

const validMemory = {
  memoryType: 'note',
  topic: 'historical decision',
  content: 'we migrated the deploy pipeline to merge queues',
}

describe('importTimestampSchema (required position)', () => {
  it('parses a valid ISO-8601 string to a Date', () => {
    expect(importTimestampSchema.parse('2024-03-01T12:00:00Z')).toEqual(
      new Date('2024-03-01T12:00:00Z'),
    )
  })

  it('passes a Date through', () => {
    const instant = new Date('2024-03-01T12:00:00Z')
    expect(importTimestampSchema.parse(instant)).toEqual(instant)
  })

  it('rejects null instead of coercing it to the 1970 epoch', () => {
    expect(importTimestampSchema.safeParse(null).success).toBe(false)
  })

  it('rejects a string that is not a parseable date', () => {
    expect(importTimestampSchema.safeParse('not-a-date').success).toBe(false)
  })

  it('accepts up to three fractional-second digits', () => {
    expect(importTimestampSchema.parse('2026-01-01T00:00:00.123Z')).toEqual(
      new Date('2026-01-01T00:00:00.123Z'),
    )
    expect(importTimestampSchema.parse('2026-01-01T00:00:00.1Z')).toEqual(
      new Date('2026-01-01T00:00:00.100Z'),
    )
  })

  it('rejects more than three fractional-second digits instead of truncating (#150)', () => {
    const result = importTimestampSchema.safeParse('2026-01-01T00:00:00.123456Z')
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.message).toMatch(/at most 3 fractional-second digits/)
  })
})

describe('import timestamp precision errors stay accurate (#150)', () => {
  it('does not add a false ordering error beside the precision error', () => {
    const result = importFactInputSchema.safeParse({
      memoryId: UUID_A,
      subject: 's',
      predicate: 'p',
      value: 'v',
      validFrom: '2026-01-01T00:00:00.123456Z',
      validTo: '2026-06-01T00:00:00.000Z',
    })
    expect(result.success).toBe(false)
    expect(result.error?.issues).toHaveLength(1)
    expect(result.error?.issues[0]?.path).toEqual(['validFrom'])
  })

  it('keeps the date error for a string that is not a date, whatever its dots', () => {
    const plain = importTimestampSchema.safeParse('not-a-date')
    const dotted = importTimestampSchema.safeParse('1.12345')
    expect(dotted.error?.issues[0]?.message).toBe(plain.error?.issues[0]?.message)
  })
})

describe('import timestamps keep the precision cap in every position (#150)', () => {
  const finer = '2026-01-01T00:00:00.123456Z'
  it.each([
    ['recordedAt', { recordedAt: finer }],
    ['validFrom', { validFrom: finer }],
    ['validTo', { validTo: finer }],
    ['event.createdAt', { event: { createdAt: finer } }],
    ['commitment.dueAt', { memoryType: 'commitment', commitment: { dueAt: finer } }],
    ['commitment.resolvedAt', { memoryType: 'commitment', commitment: { resolvedAt: finer } }],
  ])('rejects a sub-millisecond %s', (_name, override) => {
    expect(importMemoryInputSchema.safeParse({ ...validMemory, ...override }).success).toBe(false)
  })

  it('still accepts a millisecond instant in an optional position', () => {
    const parsed = importMemoryInputSchema.parse({
      ...validMemory,
      validFrom: '2026-01-01T00:00:00.123Z',
    })
    expect(parsed.validFrom).toEqual(new Date('2026-01-01T00:00:00.123Z'))
  })
})

describe('import timestamps with explicit JSON null (DB-NULL semantics)', () => {
  it('treats null validTo as absent — the memory stays live, never epoch-superseded', () => {
    const parsed = importMemoryInputSchema.parse({ ...validMemory, validTo: null })
    expect(parsed.validTo).toBeUndefined()
    expect(parsed.status).toBe('active')
  })

  it('treats null as absent across every optional timestamp field', () => {
    const parsed = importMemoryInputSchema.parse({
      ...validMemory,
      memoryType: 'commitment',
      recordedAt: null,
      validFrom: null,
      validTo: null,
      event: { createdAt: null },
      commitment: { dueAt: null, resolvedAt: null },
    })
    expect(parsed.recordedAt).toBeUndefined()
    expect(parsed.validFrom).toBeUndefined()
    expect(parsed.validTo).toBeUndefined()
    expect(parsed.event?.createdAt).toBeUndefined()
    expect(parsed.commitment?.dueAt).toBeUndefined()
    expect(parsed.commitment?.resolvedAt).toBeUndefined()
  })

  it('treats null as absent on event, edge, and fact payloads', () => {
    const event = importEventInputSchema.parse({
      memoryId: UUID_A,
      eventKind: 'resolve',
      createdAt: null,
    })
    expect(event.createdAt).toBeUndefined()

    const edge = importEdgeInputSchema.parse({
      fromId: UUID_A,
      toId: UUID_B,
      edgeType: 'extends',
      closePredecessorAt: null,
    })
    expect(edge.closePredecessorAt).toBeUndefined()

    const fact = importFactInputSchema.parse({
      memoryId: UUID_A,
      subject: 's',
      predicate: 'p',
      value: 'v',
      validFrom: null,
      validTo: null,
      recordedAt: null,
    })
    expect(fact.validFrom).toBeUndefined()
    expect(fact.validTo).toBeUndefined()
    expect(fact.recordedAt).toBeUndefined()
  })

  it('still rejects an invalid timestamp string on an optional field', () => {
    expect(
      importMemoryInputSchema.safeParse({ ...validMemory, validTo: 'not-a-date' }).success,
    ).toBe(false)
  })

  it('still parses a valid ISO-8601 string on an optional field', () => {
    const parsed = importMemoryInputSchema.parse({
      ...validMemory,
      validTo: '2025-05-01T00:00:00Z',
    })
    expect(parsed.validTo).toEqual(new Date('2025-05-01T00:00:00Z'))
  })
})

describe('importEventKindSchema (FR-004: replay full lifecycle history, #220)', () => {
  it('accepts supersede and unresolve (real supersession + commitment-reopen history)', () => {
    expect(importEventKindSchema.safeParse('supersede').success).toBe(true)
    expect(importEventKindSchema.safeParse('unresolve').success).toBe(true)
  })

  it('still accepts the original create/revise/resolve/archive kinds', () => {
    for (const kind of ['create', 'revise', 'resolve', 'archive']) {
      expect(importEventKindSchema.safeParse(kind).success).toBe(true)
    }
  })

  it('rejects the reserved kinds import and embed_failed', () => {
    expect(importEventKindSchema.safeParse('import').success).toBe(false)
    expect(importEventKindSchema.safeParse('embed_failed').success).toBe(false)
  })

  it('is derived from eventKindSchema minus the reserved kinds (drift guard)', () => {
    const expected = eventKindSchema.options.filter(
      (kind) => kind !== 'import' && kind !== 'embed_failed',
    )
    expect([...importEventKindSchema.options].sort()).toEqual([...expected].sort())
  })

  it('accepts a supersede import event end-to-end via importEventInputSchema', () => {
    const event = importEventInputSchema.parse({
      memoryId: UUID_A,
      eventKind: 'supersede',
      createdAt: '2025-05-01T00:00:00Z',
    })
    expect(event.eventKind).toBe('supersede')
  })
})

describe('import payload reserved sessionRunId (issue #166)', () => {
  it('rejects sessionRunId on importEvent payload', () => {
    expect(
      importEventInputSchema.safeParse({
        memoryId: UUID_A,
        eventKind: 'create',
        payload: { sessionRunId: UUID_B },
      }).success,
    ).toBe(false)
  })

  it('rejects a null sessionRunId the same way — the key is reserved', () => {
    expect(
      importEventInputSchema.safeParse({
        memoryId: UUID_A,
        eventKind: 'create',
        payload: { sessionRunId: null },
      }).success,
    ).toBe(false)
  })

  it('rejects sessionRunId on the import memory event override', () => {
    expect(
      importMemoryInputSchema.safeParse({
        ...validMemory,
        event: { payload: { sessionRunId: UUID_B } },
      }).success,
    ).toBe(false)
  })

  it('still accepts other bounded payload keys', () => {
    const event = importEventInputSchema.parse({
      memoryId: UUID_A,
      eventKind: 'create',
      payload: { source: 'legacy-engram', id: 'abc' },
    })
    expect(event.payload).toEqual({ source: 'legacy-engram', id: 'abc' })
  })
})

describe('import content bound (frozen mapping: historical blobs land as-is)', () => {
  it('accepts content over the native cap on import, while remember rejects it', () => {
    const overNativeCap = { ...validMemory, content: 'a'.repeat(MAX_CONTENT_LENGTH + 1) }
    expect(rememberInputSchema.safeParse(overNativeCap).success).toBe(false)
    expect(importMemoryInputSchema.safeParse(overNativeCap).success).toBe(true)
  })

  it('accepts content at the import ceiling and rejects one char over', () => {
    const atCeiling = { ...validMemory, content: 'a'.repeat(MAX_IMPORT_CONTENT_LENGTH) }
    expect(importMemoryInputSchema.safeParse(atCeiling).success).toBe(true)

    const overCeiling = { ...validMemory, content: 'a'.repeat(MAX_IMPORT_CONTENT_LENGTH + 1) }
    expect(importMemoryInputSchema.safeParse(overCeiling).success).toBe(false)
  })

  it('keeps the native topic bound — only content diverges', () => {
    const longTopic = { ...validMemory, topic: 't'.repeat(257) }
    expect(importMemoryInputSchema.safeParse(longTopic).success).toBe(false)
  })
})

// Proposal producer references, like session attribution, belong to native writes.
describe('import payload reserved proposal references', () => {
  it.each(['proposalKind', 'proposalId'])(
    'rejects %s, including null, on both event input paths',
    (key) => {
      for (const value of [null, UUID_B]) {
        expect(
          importEventInputSchema.safeParse({
            memoryId: UUID_A,
            eventKind: 'resolve',
            payload: { [key]: value },
          }).success,
        ).toBe(false)
        expect(
          importMemoryInputSchema.safeParse({
            ...validMemory,
            event: { payload: { [key]: value } },
          }).success,
        ).toBe(false)
      }
    },
  )
})
