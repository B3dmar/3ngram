// SPDX-License-Identifier: Apache-2.0
// Offline unit tests for the zero-dep MemoryAgentBench Parquet/Snappy reader
// (parquet-codecs.mjs, parquet-reader.mjs, mab-parquet.mjs) and --download
// oracle wiring (#612). Runs 100% offline with synthetic Parquet buffers.

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ContentFreeError } from '../src/content-free-error.mjs'
import { rankSessions } from '../src/lib.mjs'
import {
  decodeMabParquet,
  readMabParquetFile,
  splitContextIntoSessions,
} from '../src/mab-parquet.mjs'
import {
  containsAnswer,
  lexicalRank,
  runAccuracyOracle,
  runDownloadEval,
} from '../src/memoryagentbench.mjs'
import { readParquetColumns, snappyUncompress } from '../src/parquet-reader.mjs'
import { buildSyntheticMabParquet, snappyCompressLiteral } from './parquet-fixture.mjs'

test('snappyUncompress handles literals, overlapping back-ref copies, empty input, and corrupt buffers', () => {
  assert.deepEqual(snappyUncompress(Buffer.from([0x00]), 0), Buffer.alloc(0))

  // Long literal (> 60 bytes, exercises 1-byte extra length)
  const longText = Buffer.from('abcdefghij'.repeat(10))
  assert.deepEqual(snappyUncompress(snappyCompressLiteral(longText), longText.length), longText)

  // Overlapping copy-1: emit "ab" (len 2), then copy-1 len=8 offset=2 -> "ababababab"
  const copy1 = Buffer.from([10, (2 - 1) << 2, 0x61, 0x62, ((8 - 4) << 2) | 1, 2])
  assert.equal(snappyUncompress(copy1, 10).toString('utf8'), 'ababababab')

  // Copy-2: emit "XYZ" (len 3), then copy-2 len=3 offset=3 -> "XYZXYZ"
  const copy2 = Buffer.from([6, (3 - 1) << 2, 0x58, 0x59, 0x5a, ((3 - 1) << 2) | 2, 3, 0])
  assert.equal(snappyUncompress(copy2, 6).toString('utf8'), 'XYZXYZ')

  // Corrupt: zero offset, truncated literal, expectedSize mismatch -> ContentFreeError
  assert.throws(
    () => snappyUncompress(Buffer.from([4, 0x00, 0x41, 0x01, 0x00]), 4),
    ContentFreeError,
  )
  assert.throws(() => snappyUncompress(Buffer.from([5, 0x10, 0x41]), 5), ContentFreeError)
  assert.throws(() => snappyUncompress(copy2, 99), ContentFreeError)
})

test('decodes uncompressed PLAIN Conflict_Resolution parquet and resolves newest fact via oracle', () => {
  const buf = buildSyntheticMabParquet(
    [
      [
        {
          context:
            'Here is a list of facts:\n' +
            '0. Goaltender is associated with ice hockey.\n' +
            '1. Goaltender is associated with pesapallo.\n',
          questions: ['Which sport is goaltender associated with?'],
          answers: [['pesapallo']],
          source: 'factconsolidation_sh_6k',
          qaIds: ['fc_q0'],
        },
      ],
    ],
    { codec: 0, useDict: false },
  )
  const decoded = decodeMabParquet(buf, { subset: 'conflict-resolution' })
  assert.equal(decoded.rows, 1)
  assert.equal(decoded.instances.length, 1)
  assert.equal(decoded.instances[0].instance_id, 'fc_q0')
  assert.equal(decoded.instances[0].haystack_sessions.length, 2)
  assert.equal(decoded.instances[0].haystack_sessions[0].session_date, '000000')
  assert.equal(decoded.instances[0].haystack_sessions[1].session_date, '000001')

  const oracle = runAccuracyOracle(decoded, { fixture: 'unit', rank: lexicalRank })
  assert.equal(oracle.metrics.accuracy, 1)
  assert.equal(oracle.by_subset['conflict-resolution'].accuracy, 1)
})

test('decodes Snappy RLE_DICTIONARY + PLAIN fallback TTL parquet (multi-answer ReDial + ICL labels)', () => {
  const buf = buildSyntheticMabParquet(
    [
      [
        {
          context:
            'Dialogue 10:\n\nUser: I enjoy comedy films.\nSystem: Try Superbad.\n\n' +
            'Dialogue 7008:\n\nUser: I love sci-fi space adventures.\nSystem: Try Interstellar.',
          questions: ['User: Recommend a sci-fi space adventure film please'],
          answers: [['9999', '7008']],
          source: 'recsys_redial_full',
          qaIds: ['redial_0'],
        },
        {
          context:
            'Transfer failed 14 times on my debit card\nlabel: 14\n\n' +
            'How do I activate my disposable virtual card\nlabel: 4',
          questions: [
            'How do I activate my disposable virtual card?',
            'Transfer failed 14 times on my debit card?',
          ],
          answers: [['4'], ['4']],
          source: 'icl_banking77',
          qaIds: ['icl_0', 'icl_1'],
        },
      ],
    ],
    { codec: 1, useDict: true },
  )
  const decoded = decodeMabParquet(buf, { subset: 'test-time-learning' })
  assert.equal(decoded.rows, 2)
  assert.equal(decoded.instances.length, 3)
  assert.deepEqual(decoded.instances[0].answer, ['9999', '7008'])

  const oracle = runAccuracyOracle(decoded, { fixture: 'unit', rank: lexicalRank })
  assert.equal(oracle.instances, 3)
  assert.equal(oracle.metrics.accuracy, 0.6667)
  assert.equal(containsAnswer('label: 14', '4'), false)
  assert.equal(containsAnswer('label: 4', '4'), true)
})

test('decodes GZIP DATA_PAGE_V2 across multiple row groups without optional metadata columns', () => {
  const buf = buildSyntheticMabParquet(
    [
      [
        {
          context: 'Here is a list of facts:\n0. Alpha city is Oslo.\n',
          questions: ['What is Alpha city?'],
          answers: [['Oslo']],
        },
      ],
      [
        {
          context: 'Here is a list of facts:\n0. Beta city is Bergen.\n',
          questions: ['What is Beta city?'],
          answers: [['Bergen']],
        },
      ],
    ],
    { codec: 2, useV2: true, includeMetadata: false },
  )
  const decoded = decodeMabParquet(buf, { subset: 'conflict-resolution' })
  assert.equal(decoded.rows, 2)
  assert.equal(decoded.instances.length, 2)
  const oracle = runAccuracyOracle(decoded, { fixture: 'unit', rank: lexicalRank })
  assert.equal(oracle.metrics.accuracy, 1)
})

test('fails closed with ContentFreeError on corrupt/truncated/unsupported parquet without leaking content', () => {
  const sentinel = 'SENTINEL_PRIVATE_TEXT_98765'
  const valid = buildSyntheticMabParquet(
    [
      [
        {
          context: `Here is a list of facts:\n0. ${sentinel} lives in Kyoto.\n`,
          questions: [`Where does ${sentinel} live?`],
          answers: [['Kyoto']],
        },
      ],
    ],
    { codec: 0 },
  )

  assert.throws(() => readParquetColumns(Buffer.from('short'), ['context']), ContentFreeError)
  const badStart = Buffer.from(valid)
  badStart.write('NOPE', 0)
  assert.throws(
    () => decodeMabParquet(badStart, { subset: 'conflict-resolution' }),
    ContentFreeError,
  )
  const badEnd = Buffer.from(valid)
  badEnd.write('NOPE', badEnd.length - 4)
  assert.throws(() => decodeMabParquet(badEnd, { subset: 'conflict-resolution' }), ContentFreeError)
  const badFooterLen = Buffer.from(valid)
  badFooterLen.writeUInt32LE(badFooterLen.length, badFooterLen.length - 8)
  assert.throws(
    () => decodeMabParquet(badFooterLen, { subset: 'conflict-resolution' }),
    ContentFreeError,
  )

  const noAnswers = buildSyntheticMabParquet(
    [
      [
        {
          context: `Here is a list of facts:\n0. ${sentinel}\n`,
          questions: ['q'],
          answers: [['a']],
        },
      ],
    ],
    { codec: 0, includeAnswers: false },
  )
  assert.throws(
    () => decodeMabParquet(noAnswers, { subset: 'conflict-resolution' }),
    (err) => err instanceof ContentFreeError && !err.message.includes(sentinel),
  )

  const mismatch = buildSyntheticMabParquet(
    [
      [
        {
          context: `Here is a list of facts:\n0. ${sentinel}\n`,
          questions: ['q1', 'q2'],
          answers: [['a1']],
        },
      ],
    ],
    { codec: 0 },
  )
  assert.throws(
    () => decodeMabParquet(mismatch, { subset: 'conflict-resolution' }),
    (err) => err instanceof ContentFreeError && !err.message.includes(sentinel),
  )

  assert.throws(
    () =>
      readMabParquetFile('/nonexistent/mab-test-file.parquet', { subset: 'conflict-resolution' }),
    (err) => err instanceof ContentFreeError && /ENOENT/.test(err.message),
  )
  assert.throws(() => splitContextIntoSessions('   '), ContentFreeError)

  // Malformed Thrift footer with binary sentinel in codec field -> never leaked in ContentFreeError
  const footerSentinel = 'FOOTER_SECRET_SENTINEL_7711'
  const badCodecFooter = buildSyntheticMabParquet(
    [[{ context: 'Here is a list of facts:\n0. A.\n', questions: ['q'], answers: [['A']] }]],
    { codec: 0, rawCodecField: [8, footerSentinel] },
  )
  assert.throws(
    () => decodeMabParquet(badCodecFooter, { subset: 'conflict-resolution' }),
    (err) =>
      err instanceof ContentFreeError &&
      err.message.includes('unsupported compression codec invalid') &&
      !err.message.includes(footerSentinel),
  )

  // Null elements inside questions or answers lists must NOT be silently dropped -> fail closed
  const nullQuestion = buildSyntheticMabParquet(
    [[{ context: 'Here is a list of facts:\n0. A.\n', questions: [null, 'q'], answers: [['A']] }]],
    { codec: 0 },
  )
  assert.throws(
    () => decodeMabParquet(nullQuestion, { subset: 'conflict-resolution' }),
    ContentFreeError,
  )
  const nullAnswer = buildSyntheticMabParquet(
    [
      [
        {
          context: 'Here is a list of facts:\n0. A.\n',
          questions: ['q'],
          answers: [[null, 'A']],
        },
      ],
    ],
    { codec: 0 },
  )
  assert.throws(
    () => decodeMabParquet(nullAnswer, { subset: 'conflict-resolution' }),
    ContentFreeError,
  )
})

test('runDownloadEval scores synthetic parquet offline and emits zero content (hard rule 6)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mab-parquet-eval-'))
  try {
    const sentinel = 'UNIQUE_TURN_SENTINEL_44221'
    const parquetPath = join(dir, 'mab_cr.parquet')
    const buf = buildSyntheticMabParquet(
      [
        [
          {
            context:
              `Here is a list of facts:\n` +
              `0. ${sentinel} deploys to staging-old.\n` +
              `1. ${sentinel} deploys to prod-eu.\n`,
            questions: [`Where does ${sentinel} deploy?`],
            answers: [['prod-eu']],
            source: 'factconsolidation_sh_6k',
            qaIds: ['q_0'],
          },
        ],
      ],
      { codec: 1, useDict: true },
    )
    await writeFile(parquetPath, buf)

    const result = await runDownloadEval(
      ['conflict-resolution'],
      {},
      {
        ensureSubset: async (subset) => ({
          path: parquetPath,
          cached: true,
          bytes: buf.length,
          sha256: 'a'.repeat(64),
          url: 'https://example.invalid/mab.parquet',
          subset,
        }),
      },
    )
    const serialized = JSON.stringify(result)
    assert.equal(result.decoded, true)
    assert.equal(result.source, 'download')
    assert.equal(result.questions_scored, 1)
    assert.equal(result.overall.accuracy, 1)
    assert.equal(result.by_subset['conflict-resolution'].accuracy, 1)
    assert.equal(result.integrity['conflict-resolution'].rows, 1)
    assert.equal(serialized.includes(sentinel), false, 'metrics JSON must not leak dataset text')
    assert.equal(serialized.includes(dir), false, 'metrics JSON must not leak local machine paths')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('lexicalRank inverted-index path (>64 sessions) matches direct rankSessions + recency tiebreak', () => {
  const sessions = Array.from({ length: 80 }, (_, i) => ({
    session_id: `s_${String(i).padStart(3, '0')}`,
    session_date: String(i).padStart(6, '0'),
    turns: [
      {
        role: 'user',
        content:
          i === 12 || i === 67 ? 'alpha beta gamma shared fact' : `unrelated noise token${i}`,
        has_answer: true,
      },
    ],
  }))
  const directRank = (q, ss) => {
    const dates = new Map(ss.map((s) => [s.session_id, s.session_date]))
    return rankSessions(q, ss).sort(
      (a, b) =>
        b.score - a.score ||
        dates.get(b.session_id).localeCompare(dates.get(a.session_id)) ||
        a.session_id.localeCompare(b.session_id),
    )
  }

  assert.equal(
    lexicalRank('alpha beta gamma', sessions)[0].session_id,
    directRank('alpha beta gamma', sessions)[0].session_id,
  )
  assert.equal(lexicalRank('alpha beta gamma', sessions)[0].session_id, 's_067')

  assert.equal(
    lexicalRank('nonexistent query words', sessions)[0].session_id,
    directRank('nonexistent query words', sessions)[0].session_id,
  )
  assert.equal(lexicalRank('nonexistent query words', sessions)[0].session_id, 's_079')
})
