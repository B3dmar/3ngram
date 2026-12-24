// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  EDGE_TYPES,
  edgeInputSchema,
  factWriteSchema,
  MAX_CONTENT_LENGTH,
  MAX_FACT_WRITE_FRACTION_DIGITS,
  MAX_FACTS_PER_WRITE,
  MAX_REST_ERROR_DETAIL_LENGTH,
  MAX_TAGS,
  nativeRememberInputSchema,
  nativeReviseInputSchema,
  nativeReviseRequestSchema,
  overCapDetail,
  rememberInputSchema,
  rememberWithFactsInputSchema,
  reviseInputSchema,
  reviseRequestSchema,
  reviseToolRequestSchema,
} from '../src/index.js'

const UUID_A = '01890b6e-0000-7000-8000-000000000001'
const UUID_B = '01890b6e-0000-7000-8000-000000000002'

const validRemember = {
  memoryType: 'decision',
  topic: 'pin capture contract in schema',
  content: 'The Go hook conforms to packages/schema, never redefines validation.',
}

describe('rememberInput', () => {
  it('accepts a minimal payload and applies scope/tags defaults', () => {
    const parsed = rememberInputSchema.parse(validRemember)
    expect(parsed.scope).toBe('personal')
    expect(parsed.tags).toEqual([])
    expect(parsed.project).toBeUndefined()
  })

  it('trims topic and content', () => {
    const parsed = rememberInputSchema.parse({
      ...validRemember,
      topic: '  spaced topic  ',
      content: '  spaced content  ',
    })
    expect(parsed.topic).toBe('spaced topic')
    expect(parsed.content).toBe('spaced content')
  })

  it('rejects empty topic and empty content', () => {
    expect(rememberInputSchema.safeParse({ ...validRemember, topic: '   ' }).success).toBe(false)
    expect(rememberInputSchema.safeParse({ ...validRemember, content: '' }).success).toBe(false)
  })

  it('rejects content over the S5 capture ceiling', () => {
    const tooLong = { ...validRemember, content: 'a'.repeat(MAX_CONTENT_LENGTH + 1) }
    expect(rememberInputSchema.safeParse(tooLong).success).toBe(false)
    const atLimit = { ...validRemember, content: 'a'.repeat(MAX_CONTENT_LENGTH) }
    expect(rememberInputSchema.safeParse(atLimit).success).toBe(true)
  })

  it('names the length and overshoot of an over-cap content (#454)', () => {
    const r = rememberInputSchema.safeParse({ ...validRemember, content: 'a'.repeat(2167) })
    expect(r.success).toBe(false)
    if (r.success) return
    expect(r.error.issues[0]?.message).toBe(
      'content is 2,167 characters, 167 over the 2,000 cap; trim it or split it into separate remember calls',
    )
    expect(overCapDetail(r.error)).toBe(r.error.issues[0]?.message)
  })

  it('counts code points like the cap does, and ignores other 2,000-capped fields (#454)', () => {
    const r = rememberInputSchema.safeParse({ ...validRemember, content: '😀'.repeat(2001) })
    expect(r.success).toBe(false)
    if (!r.success) expect(overCapDetail(r.error)).toContain('2,001 characters, 1 over')
    const other = z.object({ rationale: z.string().max(MAX_CONTENT_LENGTH) }).safeParse({
      rationale: 'a'.repeat(2001),
    })
    expect(other.success).toBe(false)
    if (!other.success) expect(overCapDetail(other.error)).toBeUndefined()
  })

  it('names every over-cap field and each fact index within the detail bound (#704)', () => {
    const value = 'v'.repeat(MAX_CONTENT_LENGTH + 1)
    const fact = { subject: 's', predicate: 'p', value: 'v' }
    const detailOf = (facts: unknown[], content = 'c') => {
      const r = rememberWithFactsInputSchema.safeParse({ ...validRemember, content, facts })
      return r.success ? undefined : overCapDetail(r.error)
    }
    const two = detailOf([fact, { ...fact, value }], 'a'.repeat(2001))
    expect(two).toContain('content is 2,001 characters')
    expect(two).toContain('facts.1.value: fact value is 2,001 characters')

    const full = Array.from({ length: MAX_FACTS_PER_WRITE }, () => ({ ...fact, value }))
    const many = detailOf(full, 'a'.repeat(2001))
    expect(many).toContain('content is 2,001 characters')
    for (let i = 0; i < MAX_FACTS_PER_WRITE; i++) expect(many).toContain(`facts.${i}.value`)
    expect(many?.length).toBeLessThanOrEqual(MAX_REST_ERROR_DETAIL_LENGTH)
  })

  it('accepts exactly the cap in code points, pinning the counting unit (#454)', () => {
    const atLimit = { ...validRemember, content: '😀'.repeat(MAX_CONTENT_LENGTH) }
    expect(rememberInputSchema.safeParse(atLimit).success).toBe(true)
  })

  it('has no over-cap detail for an unrelated rejection (#454)', () => {
    const r = rememberInputSchema.safeParse({ ...validRemember, content: '' })
    expect(r.success).toBe(false)
    if (!r.success) expect(overCapDetail(r.error)).toBeUndefined()
  })

  it('rejects a legacy-system memory type', () => {
    expect(rememberInputSchema.safeParse({ ...validRemember, memoryType: 'context' }).success).toBe(
      false,
    )
  })

  it('rejects malformed scope', () => {
    expect(rememberInputSchema.safeParse({ ...validRemember, scope: 'Work' }).success).toBe(false)
  })

  it('rejects too many tags', () => {
    const tags = Array.from({ length: MAX_TAGS + 1 }, (_, i) => `tag-${i}`)
    expect(rememberInputSchema.safeParse({ ...validRemember, tags }).success).toBe(false)
  })

  it('rejects unknown keys (strict)', () => {
    expect(rememberInputSchema.safeParse({ ...validRemember, embedding: [0.1, 0.2] }).success).toBe(
      false,
    )
  })
})

describe('reviseInput', () => {
  it('requires a predecessor and defaults the edge intent to supersedes', () => {
    const parsed = reviseInputSchema.parse({ ...validRemember, predecessorId: UUID_A })
    expect(parsed.predecessorId).toBe(UUID_A)
    expect(parsed.edgeIntent).toBe('supersedes')
  })

  it('accepts the updates edge intent', () => {
    const parsed = reviseInputSchema.parse({
      ...validRemember,
      predecessorId: UUID_A,
      edgeIntent: 'updates',
    })
    expect(parsed.edgeIntent).toBe('updates')
  })

  it('rejects additive edge intents (extends/derives are not revisions)', () => {
    for (const intent of ['extends', 'derives']) {
      expect(
        reviseInputSchema.safeParse({
          ...validRemember,
          predecessorId: UUID_A,
          edgeIntent: intent,
        }).success,
      ).toBe(false)
    }
  })

  it('does not default scope, project or tags: an omitted field is inherited later (#222)', () => {
    const { scope: _s, project: _p, tags: _t, ...bare } = { ...validRemember, project: 'x' }
    const parsed = reviseInputSchema.parse({ ...bare, predecessorId: UUID_A })
    expect(parsed.scope).toBeUndefined()
    expect(parsed.project).toBeUndefined()
    expect(parsed.tags).toBeUndefined()
    const explicit = reviseInputSchema.parse({
      ...bare,
      predecessorId: UUID_A,
      scope: 'work',
      project: 'x',
      tags: ['a'],
    })
    expect([explicit.scope, explicit.project, explicit.tags]).toEqual(['work', 'x', ['a']])
  })

  it('rejects a missing or malformed predecessor id', () => {
    expect(reviseInputSchema.safeParse({ ...validRemember }).success).toBe(false)
    expect(
      reviseInputSchema.safeParse({ ...validRemember, predecessorId: 'not-a-uuid' }).success,
    ).toBe(false)
  })
})

describe('reviseInput move disposition (#233)', () => {
  it('accepts a move that sets at least one filing field, no content required', () => {
    const parsed = reviseRequestSchema.parse({
      kind: 'move',
      predecessorId: UUID_A,
      project: 'rdg-npd',
    })
    expect(parsed).toEqual({ kind: 'move', predecessorId: UUID_A, project: 'rdg-npd' })
    expect(
      reviseRequestSchema.safeParse({
        kind: 'move',
        predecessorId: UUID_A,
        scope: 'work',
        tags: [],
      }).success,
    ).toBe(true)
  })

  it('rejects a move that changes nothing, and one carrying successor fields', () => {
    expect(reviseRequestSchema.safeParse({ kind: 'move', predecessorId: UUID_A }).success).toBe(
      false,
    )
    expect(
      reviseRequestSchema.safeParse({
        kind: 'move',
        predecessorId: UUID_A,
        project: 'x',
        content: 'c',
      }).success,
    ).toBe(false)
    expect(reviseRequestSchema.safeParse({ kind: 'archive', predecessorId: UUID_A }).success).toBe(
      false,
    )
  })

  it('keeps the successor kind parsing exactly as before (no kind key), through both schemas', () => {
    expect(reviseInputSchema.parse({ ...validRemember, predecessorId: UUID_A }).predecessorId).toBe(
      UUID_A,
    )
    const parsed = reviseRequestSchema.parse({ ...validRemember, predecessorId: UUID_A })
    expect('kind' in parsed).toBe(false)
    expect(parsed.predecessorId).toBe(UUID_A)
  })

  it('native move accepts sessionRunId', () => {
    const parsed = nativeReviseRequestSchema.parse({
      kind: 'move',
      predecessorId: UUID_A,
      tags: ['a'],
      sessionRunId: UUID_A,
    })
    expect('kind' in parsed && parsed.kind).toBe('move')
  })
})

describe('edgeInput', () => {
  it('accepts every documented edge type', () => {
    for (const edgeType of EDGE_TYPES) {
      const parsed = edgeInputSchema.parse({
        fromId: UUID_A,
        toId: UUID_B,
        edgeType,
        createdBy: 'worker',
      })
      expect(parsed.edgeType).toBe(edgeType)
    }
  })

  it('rejects a self-edge (mirrors the DB no-self CHECK)', () => {
    expect(
      edgeInputSchema.safeParse({
        fromId: UUID_A,
        toId: UUID_A,
        edgeType: 'supersedes',
        createdBy: 'user_mcp',
      }).success,
    ).toBe(false)
  })

  it('rejects an unknown edge type and an unknown actor kind', () => {
    expect(
      edgeInputSchema.safeParse({
        fromId: UUID_A,
        toId: UUID_B,
        edgeType: 'replaces',
        createdBy: 'worker',
      }).success,
    ).toBe(false)
    expect(
      edgeInputSchema.safeParse({
        fromId: UUID_A,
        toId: UUID_B,
        edgeType: 'supersedes',
        createdBy: 'robot',
      }).success,
    ).toBe(false)
  })
})

describe('factWrite', () => {
  const validFact = { subject: 'lift.back_squat', predicate: 'top_set.weight_kg', value: '98' }

  it('accepts a minimal triple and leaves the validity window open', () => {
    const parsed = factWriteSchema.parse(validFact)
    expect(parsed.validFrom).toBeUndefined()
    expect(parsed.validTo).toBeUndefined()
  })

  it('keeps instants as ISO strings and treats explicit null as absent', () => {
    const parsed = factWriteSchema.parse({
      ...validFact,
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: null,
    })
    // ISO string, NOT a Date: this contract is published as JSON Schema on the
    // remember tool, where a z.date() leg is unrepresentable. Core converts to
    // a Date once, on the way to the db (the asOfSchema precedent).
    expect(parsed.validFrom).toBe('2026-01-01T00:00:00.000Z')
    // null means DB-NULL (absent), never the 1970 epoch — an epoch validTo
    // would mark a live fact as already closed.
    expect(parsed.validTo).toBeUndefined()
  })

  it('rejects a Date and a non-ISO string (JSON has no date type)', () => {
    expect(factWriteSchema.safeParse({ ...validFact, validFrom: new Date() }).success).toBe(false)
    expect(factWriteSchema.safeParse({ ...validFact, validFrom: 'yesterday' }).success).toBe(false)
  })

  it('takes an optional cardinality of one or many (#369)', () => {
    expect(factWriteSchema.parse(validFact).cardinality).toBeUndefined()
    expect(factWriteSchema.parse({ ...validFact, cardinality: 'many' }).cardinality).toBe('many')
    expect(factWriteSchema.parse({ ...validFact, cardinality: 'one' }).cardinality).toBe('one')
    expect(factWriteSchema.safeParse({ ...validFact, cardinality: 'several' }).success).toBe(false)
  })

  it('rejects a validTo with no validFrom (a window that ends but never begins)', () => {
    // Mirrors fact_proposals_validity_check: unrepresentable downstream, so it
    // fails at the validation boundary rather than as a constraint violation.
    expect(
      factWriteSchema.safeParse({ ...validFact, validTo: '2026-01-01T00:00:00.000Z' }).success,
    ).toBe(false)
  })

  it('rejects an inverted validity window', () => {
    expect(
      factWriteSchema.safeParse({
        ...validFact,
        validFrom: '2026-01-02T00:00:00.000Z',
        validTo: '2026-01-01T00:00:00.000Z',
      }).success,
    ).toBe(false)
  })

  it('orders MIXED-PRECISION instants by time, not lexicographically', () => {
    // Regression: the refine compares parsed ISO strings, and string `<=` is
    // lexicographic — '.' (0x2E) sorts before 'Z' (0x5A). Same-length pairs
    // (every other case here) mask it; these differ in precision, which is
    // exactly what a model-written call produces.
    // A REAL 1ms window must be accepted:
    expect(
      factWriteSchema.safeParse({
        ...validFact,
        validFrom: '2026-01-01T00:00:00Z',
        validTo: '2026-01-01T00:00:00.001Z',
      }).success,
    ).toBe(true)
    // and the inverted pair rejected, though it sorts as "ascending" as text:
    expect(
      factWriteSchema.safeParse({
        ...validFact,
        validFrom: '2026-01-01T00:00:00.001Z',
        validTo: '2026-01-01T00:00:00Z',
      }).success,
    ).toBe(false)
    // Equal instants written at different precisions are a zero-length window,
    // which the DB CHECK admits (valid_from <= valid_to), so the schema must too.
    expect(
      factWriteSchema.safeParse({
        ...validFact,
        validFrom: '2026-01-01T00:00:00Z',
        validTo: '2026-01-01T00:00:00.000Z',
      }).success,
    ).toBe(true)
  })

  // Core's toFactWrite converts each instant via `new Date(iso)` (millisecond
  // precision) on the way to a MICROSECOND-precision Postgres column, so a
  // finer instant would land silently moved. Rejected, never truncated.
  it('rejects a validity instant finer than millisecond precision', () => {
    expect(
      factWriteSchema.safeParse({ ...validFact, validFrom: '2026-01-01T00:00:00.1234Z' }).success,
    ).toBe(false)
    expect(
      factWriteSchema.safeParse({
        ...validFact,
        validFrom: '2026-01-01T00:00:00.000Z',
        validTo: '2026-01-02T00:00:00.1234567Z',
      }).success,
    ).toBe(false)
  })

  it('accepts millisecond precision and coarser', () => {
    expect(
      factWriteSchema.safeParse({ ...validFact, validFrom: '2026-01-01T00:00:00.123Z' }).success,
    ).toBe(true)
    expect(
      factWriteSchema.safeParse({
        ...validFact,
        validFrom: '2026-01-01T00:00:00.12Z',
        validTo: '2026-01-02T00:00:00Z',
      }).success,
    ).toBe(true)
  })

  it('advertises the precision cap in the field descriptions (refinements vanish from JSON Schema)', () => {
    const shape = z.toJSONSchema(factWriteSchema, { io: 'input' }) as {
      properties: Record<string, { description?: string }>
    }
    expect(shape.properties.validFrom?.description).toContain(
      `at most ${MAX_FACT_WRITE_FRACTION_DIGITS} fractional-second digits`,
    )
    expect(shape.properties.validTo?.description).toContain(
      `at most ${MAX_FACT_WRITE_FRACTION_DIGITS} fractional-second digits`,
    )
  })

  it('bounds the triple and the confidence', () => {
    expect(factWriteSchema.safeParse({ ...validFact, subject: '' }).success).toBe(false)
    expect(factWriteSchema.safeParse({ ...validFact, subject: 'x'.repeat(257) }).success).toBe(
      false,
    )
    expect(
      factWriteSchema.safeParse({ ...validFact, value: 'v'.repeat(MAX_CONTENT_LENGTH + 1) })
        .success,
    ).toBe(false)
    expect(factWriteSchema.safeParse({ ...validFact, confidence: 1.1 }).success).toBe(false)
    expect(factWriteSchema.safeParse({ ...validFact, confidence: 1 }).success).toBe(true)
  })

  it('rejects unknown keys (strict)', () => {
    expect(factWriteSchema.safeParse({ ...validFact, memoryId: UUID_A }).success).toBe(false)
    expect(factWriteSchema.safeParse({ ...validFact, recordedAt: new Date() }).success).toBe(false)
  })
})

describe('nativeRememberInputSchema', () => {
  describe('scope omission survives the parse (write-scope policy, issue #235)', () => {
    it('leaves an omitted scope undefined: no eager default', () => {
      const parsed = nativeRememberInputSchema.parse(validRemember)
      expect(parsed.scope).toBeUndefined()
      expect('scope' in parsed).toBe(false)
    })

    it("keeps an explicit 'personal' distinguishable from omission", () => {
      expect(nativeRememberInputSchema.parse({ ...validRemember, scope: 'personal' }).scope).toBe(
        'personal',
      )
    })

    it('still validates an explicit scope (kebab-case, bounded)', () => {
      expect(nativeRememberInputSchema.safeParse({ ...validRemember, scope: 'Work' }).success).toBe(
        false,
      )
      expect(nativeRememberInputSchema.safeParse({ ...validRemember, scope: '' }).success).toBe(
        false,
      )
    })

    it('re-parsing a parsed payload keeps the omission (transport parse, then core parse)', () => {
      const once = nativeRememberInputSchema.parse(validRemember)
      expect(nativeRememberInputSchema.parse(once).scope).toBeUndefined()
    })

    it("the base remember schema keeps its 'personal' default (import, V1 alias)", () => {
      expect(rememberInputSchema.parse(validRemember).scope).toBe('personal')
      expect(rememberWithFactsInputSchema.parse(validRemember).scope).toBe('personal')
    })

    it('publishes no default for scope in the JSON Schema an MCP client sees', () => {
      const json = z.toJSONSchema(nativeRememberInputSchema, { io: 'input' }) as {
        properties: Record<string, { default?: unknown }>
        required?: string[]
      }
      expect(json.properties.scope).toBeDefined()
      expect(json.properties.scope?.default).toBeUndefined()
      expect(json.required ?? []).not.toContain('scope')
    })
  })

  it('accepts optional sessionRunId beside facts', () => {
    const parsed = nativeRememberInputSchema.parse({
      ...validRemember,
      sessionRunId: UUID_A,
    })
    expect(parsed.sessionRunId).toBe(UUID_A)
  })

  describe('commitment dueAt/owner (issue #165)', () => {
    const commitment = { ...validRemember, memoryType: 'commitment' }

    it('accepts an explicit deadline and owner on a commitment', () => {
      const parsed = nativeRememberInputSchema.parse({
        ...commitment,
        dueAt: '2026-11-30T17:00:00.000Z',
        owner: '  sebastian  ',
      })
      expect(parsed.dueAt).toBe('2026-11-30T17:00:00.000Z')
      expect(parsed.owner).toBe('sebastian')
    })

    it('keeps an undated commitment undated: omitted and null both mean absent', () => {
      expect(nativeRememberInputSchema.parse(commitment).dueAt).toBeUndefined()
      expect(nativeRememberInputSchema.parse({ ...commitment, dueAt: null }).dueAt).toBeUndefined()
    })

    it('rejects a deadline that is not an ISO-8601 instant (no prose parsing)', () => {
      for (const dueAt of ['next friday', '2026-11-30', '2026-13-01T00:00:00Z', 1767225600000]) {
        expect(nativeRememberInputSchema.safeParse({ ...commitment, dueAt }).success).toBe(false)
      }
    })

    it('rejects sub-millisecond precision rather than truncating it', () => {
      expect(
        nativeRememberInputSchema.safeParse({ ...commitment, dueAt: '2026-11-30T17:00:00.1234Z' })
          .success,
      ).toBe(false)
    })

    it('bounds owner like the import contract', () => {
      expect(nativeRememberInputSchema.safeParse({ ...commitment, owner: '   ' }).success).toBe(
        false,
      )
      expect(
        nativeRememberInputSchema.safeParse({ ...commitment, owner: 'x'.repeat(257) }).success,
      ).toBe(false)
    })

    it('rejects a dueAt or owner value on a non-commitment, reporting the offending key', () => {
      const dated = nativeRememberInputSchema.safeParse({
        ...validRemember,
        dueAt: '2026-11-30T17:00:00Z',
      })
      const owned = nativeRememberInputSchema.safeParse({ ...validRemember, owner: 'sebastian' })
      expect(dated.success).toBe(false)
      expect(dated.error?.issues.map((issue) => issue.path)).toEqual([['dueAt']])
      expect(owned.success).toBe(false)
      expect(owned.error?.issues.map((issue) => issue.path)).toEqual([['owner']])
    })

    it('treats dueAt: null as absent on any type (nothing to drop)', () => {
      const parsed = nativeRememberInputSchema.parse({ ...validRemember, dueAt: null })
      expect(parsed.dueAt).toBeUndefined()
    })

    it('accepts only a UTC instant ending in Z, not a local offset', () => {
      expect(
        nativeRememberInputSchema.safeParse({ ...commitment, dueAt: '2026-11-30T17:00:00+01:00' })
          .success,
      ).toBe(false)
    })

    it('keeps the fields off the base contract that revise and import extend', () => {
      const dated = { ...commitment, dueAt: '2026-11-30T17:00:00Z' }
      expect(rememberInputSchema.safeParse(dated).success).toBe(false)
      expect(rememberWithFactsInputSchema.safeParse(dated).success).toBe(false)
      // A native revise takes dueAt and doneWhen (issue #662), never owner.
      const revision = { ...dated, predecessorId: UUID_A }
      expect(nativeReviseInputSchema.safeParse(revision).success).toBe(true)
      expect(
        nativeReviseInputSchema.safeParse({ ...revision, dueAt: undefined, owner: 'x' }).success,
      ).toBe(false)
    })
  })

  describe('doneWhen (issue #662)', () => {
    const commitment = { ...validRemember, memoryType: 'commitment' as const }
    const PR = 'https://github.com/B3dmar/3ngram/pull/660'

    it('remember accepts each kind on a commitment', () => {
      for (const doneWhen of [PR, 'https://github.com/B3dmar/3ngram/issues/166', UUID_A]) {
        expect(nativeRememberInputSchema.parse({ ...commitment, doneWhen }).doneWhen).toBe(doneWhen)
      }
    })

    it('remember treats null as none on any type, and rejects a value on a non-commitment', () => {
      expect(nativeRememberInputSchema.parse({ ...commitment, doneWhen: null }).doneWhen).toBe(
        undefined,
      )
      expect(nativeRememberInputSchema.parse({ ...validRemember, doneWhen: null }).doneWhen).toBe(
        undefined,
      )
      const rejected = nativeRememberInputSchema.safeParse({ ...validRemember, doneWhen: PR })
      expect(rejected.error?.issues.map((issue) => issue.path)).toEqual([['doneWhen']])
    })

    it('remember rejects a non-GitHub URL and a GitHub URL of another shape', () => {
      for (const doneWhen of [
        'https://gitlab.com/o/r/issues/1',
        'https://github.com/o/r/commit/a',
      ]) {
        const rejected = nativeRememberInputSchema.safeParse({ ...commitment, doneWhen })
        expect(rejected.error?.issues.map((issue) => issue.path)).toEqual([['doneWhen']])
      }
    })

    describe.each([
      ['nativeReviseRequestSchema', nativeReviseRequestSchema],
      ['reviseToolRequestSchema', reviseToolRequestSchema],
    ])('%s', (_name, schema) => {
      const successor = { ...commitment, predecessorId: UUID_A }

      it('keeps omitted, null and a value apart', () => {
        expect(schema.parse(successor)).not.toHaveProperty('doneWhen')
        expect(schema.parse(successor)).not.toHaveProperty('dueAt')
        expect(schema.parse({ ...successor, doneWhen: null, dueAt: null })).toMatchObject({
          doneWhen: null,
          dueAt: null,
        })
        expect(
          schema.parse({ ...successor, doneWhen: PR, dueAt: '2026-12-30T00:00:00Z' }),
        ).toMatchObject({ doneWhen: PR, dueAt: '2026-12-30T00:00:00Z' })
      })

      it('rejects a value on a non-commitment successor, and accepts null there', () => {
        const note = { ...validRemember, predecessorId: UUID_A }
        for (const key of ['doneWhen', 'dueAt'] as const) {
          const value = key === 'doneWhen' ? PR : '2026-12-30T00:00:00Z'
          const rejected = schema.safeParse({ ...note, [key]: value })
          expect(rejected.error?.issues.map((issue) => issue.path)).toEqual([[key]])
          expect(schema.safeParse({ ...note, [key]: null }).success).toBe(true)
        }
      })

      it('still parses a move', () => {
        expect(
          schema.safeParse({ predecessorId: UUID_A, kind: 'move', scope: 'work' }).success,
        ).toBe(true)
      })
    })
  })

  it('rememberWithFactsInputSchema still rejects sessionRunId (import must not take it)', () => {
    expect(
      rememberWithFactsInputSchema.safeParse({
        ...validRemember,
        sessionRunId: UUID_A,
      }).success,
    ).toBe(false)
  })
})

describe('rememberWithFactsInput', () => {
  const validFact = { subject: 'lift.back_squat', predicate: 'top_set.weight_kg', value: '98' }

  it('accepts a remember payload carrying facts, and one carrying none', () => {
    const withFacts = rememberWithFactsInputSchema.parse({ ...validRemember, facts: [validFact] })
    expect(withFacts.facts).toHaveLength(1)
    expect(rememberWithFactsInputSchema.parse(validRemember).facts).toBeUndefined()
  })

  it('treats an empty list as absent for the write path', () => {
    // Pinned because the db layer omits factIds for both — an empty array must
    // not become a distinguishable "wrote zero facts" result.
    const parsed = rememberWithFactsInputSchema.parse({ ...validRemember, facts: [] })
    expect(parsed.facts).toEqual([])
  })

  it('caps the number of facts per write', () => {
    const many = Array.from({ length: MAX_FACTS_PER_WRITE + 1 }, (_, i) => ({
      ...validFact,
      predicate: `p${i}`,
    }))
    expect(rememberWithFactsInputSchema.safeParse({ ...validRemember, facts: many }).success).toBe(
      false,
    )
    expect(
      rememberWithFactsInputSchema.safeParse({ ...validRemember, facts: many.slice(1) }).success,
    ).toBe(true)
  })

  it('propagates a bad fact through the composed schema', () => {
    expect(
      rememberWithFactsInputSchema.safeParse({
        ...validRemember,
        facts: [{ ...validFact, value: '' }],
      }).success,
    ).toBe(false)
  })

  it('keeps the base remember and revise contracts free of facts', () => {
    // LOAD-BEARING: the facts contract is composed BESIDE the shipped base, so
    // revise (which extends the base) still rejects a facts key under strict
    // mode. Facts belong to the assertion that introduced them; a revision
    // appends a NEW memory and must not silently carry them across.
    expect(rememberInputSchema.safeParse({ ...validRemember, facts: [validFact] }).success).toBe(
      false,
    )
    expect(
      reviseInputSchema.safeParse({
        ...validRemember,
        predecessorId: UUID_A,
        facts: [validFact],
      }).success,
    ).toBe(false)
  })
})
