// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  decidePairFromReading,
  extractGroundedQuote,
  type PairRuleAction,
} from '../src/admin/forgetting-pair-rule.js'

interface PairRuleApi {
  extractGroundedQuote: typeof extractGroundedQuote
  decidePairFromReading: typeof decidePairFromReading
}

type TwinRow = readonly [
  memoryType: 'decision' | 'preference' | 'fact',
  project: string,
  topic: string,
  olderAt: string,
  olderContent: string,
  olderQuote: string,
  newerAt: string,
  newerContent: string,
  newerQuote: string,
  spacedQuote: string,
]

const TWIN_ROWS: readonly TwinRow[] = [
  [
    'decision',
    'demo-app',
    'Demo app hosting',
    '2026-04-10T09:00:00.000Z',
    'Deploy the demo app on a single rented VM behind a reverse proxy.',
    'single rented VM',
    '2026-09-15T10:00:00.000Z',
    'Deploy the demo app on the managed container platform in two regions.',
    'managed container platform in two regions',
    '  managed\n  container platform   in two regions  ',
  ],
  [
    'preference',
    'docs-site',
    'Indentation',
    '2026-05-02T08:00:00.000Z',
    'Prefer tabs for indentation in the docs repository.',
    'Prefer tabs',
    '2026-09-20T12:00:00.000Z',
    'Use two-space indentation everywhere, including the docs repository.',
    'two-space indentation everywhere',
    '  two-space\n  indentation  everywhere ',
  ],
  [
    'fact',
    'demo-app',
    'Staging database version',
    '2026-03-11T07:00:00.000Z',
    'The staging database runs Postgres 15.',
    'runs Postgres 15',
    '2026-10-01T07:00:00.000Z',
    'The staging database was upgraded to Postgres 17 on 1 October.',
    'upgraded to Postgres 17',
    ' upgraded\n  to   Postgres 17 ',
  ],
]

function assertQuoteEdgeCases(api: PairRuleApi): void {
  const cases: ReadonlyArray<[unknown, unknown, string | null]> = [
    [null, 'newer content', null],
    [undefined, 'newer content', null],
    [123, 'newer content', null],
    ['newer', null, null],
    ['newer', undefined, null],
    ['newer', 123, null],
    ['', 'newer content', null],
    ['   \n\t ', 'newer content', null],
    ['older only', 'newer content', null],
    ['fabricated quote', 'newer content', null],
    ['Exact', 'has exact match', null],
    ['exact match.', 'has exact match', null],
    ['exactness', 'has exact match', null],
    ['has exact match and extra text', 'has exact match', null],
    ['X', 'Option X', 'X'],
    ['exact', 'has exact match', 'exact'],
    ['  two\n  words  ', 'has two   words here', 'two words'],
  ]
  for (const [quote, newer, expected] of cases) {
    expect(api.extractGroundedQuote(quote as string | null | undefined, newer as string)).toBe(
      expected,
    )
  }
}

function assertRuleTruthTable(api: PairRuleApi): void {
  const rows: ReadonlyArray<
    [boolean, boolean, string | null | undefined, PairRuleAction, string | null]
  > = [
    [false, false, null, 'keep', null],
    [false, true, 'newer', 'keep', null],
    [true, false, null, 'conflict', null],
    [true, false, 'newer', 'conflict', null],
    [true, true, undefined, 'conflict', null],
    [true, true, null, 'conflict', null],
    [true, true, '', 'conflict', null],
    [true, true, '   ', 'conflict', null],
    [true, true, 'older', 'conflict', null],
    [true, true, 'Newer', 'conflict', null],
    [true, true, 'newer.', 'conflict', null],
    [true, true, 'newer content extra', 'conflict', null],
    [true, true, 'newer', 'supersede', 'newer'],
  ]
  for (const [contradict, statesChange, quote, action, expectedQuote] of rows) {
    const reading =
      quote === undefined ? { contradict, statesChange } : { contradict, statesChange, quote }
    expect(api.decidePairFromReading(reading, 'newer content')).toEqual({
      action,
      quote: expectedQuote,
    })
  }
}

function assertTemporalTwins(api: PairRuleApi): void {
  for (const [
    type,
    project,
    topic,
    olderAt,
    olderC,
    olderQ,
    newerAt,
    newerC,
    newerQ,
    spacedQ,
  ] of TWIN_ROWS) {
    expect({ type, project, topic, olderBeforeNewer: olderAt < newerAt }).toMatchObject({
      olderBeforeNewer: true,
    })
    expect(olderC).toContain(olderQ)
    expect(newerC).not.toContain(olderQ)
    expect(
      api.decidePairFromReading({ contradict: true, statesChange: true, quote: newerQ }, newerC),
    ).toEqual({
      action: 'supersede',
      quote: newerQ,
    })
    expect(
      api.decidePairFromReading({ contradict: true, statesChange: true, quote: spacedQ }, newerC),
    ).toEqual({
      action: 'supersede',
      quote: newerQ,
    })
    const refuted: ReadonlyArray<[boolean, boolean, string | null, 'keep' | 'conflict']> = [
      [false, false, null, 'keep'],
      [false, true, newerQ, 'keep'],
      [true, false, null, 'conflict'],
      [true, false, newerQ, 'conflict'],
      [true, true, null, 'conflict'],
      [true, true, '', 'conflict'],
      [true, true, '   ', 'conflict'],
      [true, true, olderQ, 'conflict'],
    ]
    for (const [contradict, statesChange, quote, expected] of refuted) {
      const res = api.decidePairFromReading({ contradict, statesChange, quote }, newerC)
      expect(res.action).not.toBe('supersede')
      expect(res).toEqual({ action: expected, quote: null })
    }
  }
}

const BINARY_FLIPS: Partial<Record<ts.SyntaxKind, string>> = {
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: '===',
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: '!==',
  [ts.SyntaxKind.BarBarToken]: '&&',
  [ts.SyntaxKind.AmpersandAmpersandToken]: '||',
}

function collectMutants(source: string): Array<{ label: string; code: string }> {
  const sf = ts.createSourceFile('forgetting-pair-rule.ts', source, ts.ScriptTarget.ES2022, true)
  const mutants: Array<{ label: string; code: string }> = []
  const push = (node: ts.Node, rep: string, label: string): void => {
    mutants.push({
      label,
      code: `${source.slice(0, node.getStart(sf))}${rep}${source.slice(node.end)}`,
    })
  }
  const visit = (n: ts.Node): void => {
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) {
      push(n, n.operand.getText(sf), `drop ! on ${n.getText(sf)}`)
    } else if (ts.isBinaryExpression(n) && BINARY_FLIPS[n.operatorToken.kind]) {
      push(n.operatorToken, BINARY_FLIPS[n.operatorToken.kind] as string, 'flip binary op')
    } else if (ts.isIfStatement(n)) {
      push(n.expression, 'true', `if (${n.expression.getText(sf)}) -> true`)
      push(n.expression, 'false', `if (${n.expression.getText(sf)}) -> false`)
    } else if (ts.isReturnStatement(n) && n.expression) {
      const txt = n.expression.getText(sf)
      if (txt === 'null') push(n.expression, 'normalizedQuote', 'return null -> normalizedQuote')
      if (txt === 'normalizedQuote') push(n.expression, 'null', 'return normalizedQuote -> null')
    } else if (
      ts.isPropertyAssignment(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === 'action' &&
      ts.isStringLiteral(n.initializer)
    ) {
      for (const alt of ['keep', 'supersede', 'conflict']) {
        if (alt !== n.initializer.text)
          push(n.initializer, `'${alt}'`, `action '${n.initializer.text}' -> '${alt}'`)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return mutants
}

function loadCompiledModule(tsSource: string): PairRuleApi {
  const { outputText } = ts.transpileModule(tsSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const mod = { exports: {} as PairRuleApi }
  vm.runInNewContext(outputText, { exports: mod.exports, module: mod })
  return mod.exports
}

function assertAll(api: PairRuleApi): void {
  assertQuoteEdgeCases(api)
  assertRuleTruthTable(api)
  assertTemporalTwins(api)
}

describe('forgetting pair rule (#602, #598)', () => {
  it('enforces the deterministic truth table and quote grounding edge cases', () => {
    assertQuoteEdgeCases({ extractGroundedQuote, decidePairFromReading })
    assertRuleTruthTable({ extractGroundedQuote, decidePairFromReading })
  })

  it('refutes temporal pdd_refute twins across decision, preference, and fact', () => {
    assertTemporalTwins({ extractGroundedQuote, decidePairFromReading })
  })

  it('kills 100% of AST condition and branch mutants without LLM calls', () => {
    const source = readFileSync(
      new URL('../src/admin/forgetting-pair-rule.ts', import.meta.url),
      'utf8',
    )
    assertAll(loadCompiledModule(source))
    const mutants = collectMutants(source)
    expect(mutants.length).toBeGreaterThanOrEqual(15)
    const survivors: string[] = []
    for (const mutant of mutants) {
      let killed = false
      try {
        assertAll(loadCompiledModule(mutant.code))
      } catch {
        killed = true
      }
      if (!killed) survivors.push(mutant.label)
    }
    expect(survivors).toEqual([])
  })
})
