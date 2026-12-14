// SPDX-License-Identifier: Apache-2.0
// MemoryAgentBench (MAB) Parquet decoder & row-to-oracle normalizer.
//
// Decodes the official MIT-licensed `ai-hyz/MemoryAgentBench` subset Parquet
// files (`Conflict_Resolution` and `Test_Time_Learning`) using the zero-dep
// reader in parquet-reader.mjs and normalizes each row into the dataset shape
// `runAccuracyOracle` expects. Fails closed with ContentFreeError (hard rule 6:
// never echoes row/turn/question/answer content in errors or logs).

import { readFileSync } from 'node:fs'
import { ContentFreeError } from './content-free-error.mjs'
import {
  materializeListColumn,
  materializeNestedListColumn,
  materializeScalarColumn,
  readParquetColumns,
} from './parquet-reader.mjs'

const COL_CONTEXT = 'context'
const COL_QUESTIONS = 'questions.list.element'
const COL_ANSWERS = 'answers.list.element.list.element'
const COL_SOURCE = 'metadata.source'
const COL_QA_IDS = 'metadata.qa_pair_ids.list.element'

const REQUESTED_COLUMNS = [COL_CONTEXT, COL_QUESTIONS, COL_ANSWERS, COL_SOURCE, COL_QA_IDS]
const FACT_LIST_HEADER = /^Here is a list of facts:\s*\r?\n/
const DIALOGUE_HEADER = /^Dialogue (\d+):/
const DIALOGUE_SPLIT = /\r?\n\r?\n(?=Dialogue \d+:)/
const LABEL_BLOCK = /^([\s\S]*?)\r?\n(label:\s*[^\r\n]+)$/i

function fail(reason) {
  return new ContentFreeError(`mab-parquet: ${reason}`)
}

function padIndex(i) {
  return String(i).padStart(6, '0')
}

function splitFactList(context, prefix) {
  const body = context.replace(FACT_LIST_HEADER, '')
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return lines.map((line, i) => ({
    session_id: `${prefix}_s${padIndex(i)}`,
    session_date: padIndex(i),
    turns: [{ role: 'user', content: line, has_answer: true }],
  }))
}

function splitDialogues(context, prefix) {
  const parts = context
    .split(DIALOGUE_SPLIT)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  return parts.map((part, i) => {
    const match = part.match(DIALOGUE_HEADER)
    const idLabel = match ? `Dialogue ${match[1]}` : `Dialogue ${i + 1}`
    return {
      session_id: `${prefix}_s${padIndex(i)}`,
      session_date: padIndex(i),
      turns: [
        { role: 'user', content: part, has_answer: false },
        { role: 'assistant', content: idLabel, has_answer: true },
      ],
    }
  })
}

function splitBlocks(context, prefix) {
  const blocks = context
    .split(/\r?\n\r?\n+/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
  return blocks.map((block, i) => {
    const match = block.match(LABEL_BLOCK)
    const turns = match
      ? [
          { role: 'user', content: match[1].trim(), has_answer: false },
          { role: 'assistant', content: match[2].trim(), has_answer: true },
        ]
      : [{ role: 'user', content: block, has_answer: true }]
    return {
      session_id: `${prefix}_s${padIndex(i)}`,
      session_date: padIndex(i),
      turns,
    }
  })
}

/**
 * Split a MAB row's raw `context` string into chronological `haystack_sessions`
 * with monotonic zero-padded `session_date` strings so recency tie-breaking
 * matches MemoryAgentBench semantics:
 *   - Conflict Resolution numbered fact lists -> one session per fact
 *   - ReDial dialogue histories -> one session per Dialogue N (ID in answer turn)
 *   - ICL / labeled paragraph blocks -> one session per block (label in answer turn)
 */
export function splitContextIntoSessions(context, prefix = 'row0') {
  if (typeof context !== 'string' || context.trim().length === 0) {
    throw fail('empty context cannot be split into haystack sessions')
  }
  if (FACT_LIST_HEADER.test(context)) return splitFactList(context, prefix)
  if (DIALOGUE_HEADER.test(context.trimStart())) return splitDialogues(context, prefix)
  return splitBlocks(context, prefix)
}

function requireColumn(columns, path) {
  const col = columns.get(path)
  if (!col) throw fail(`missing required column ${path}`)
  return col
}

function normalizeRow(rowIndex, { subset, context, questions, answers, source, qaIds }) {
  if (typeof context !== 'string' || context.trim().length === 0) {
    throw fail(`row ${rowIndex} has null or empty context`)
  }
  if (questions.length !== answers.length) {
    throw fail(
      `row ${rowIndex} questions/answers length mismatch (${questions.length} != ${answers.length})`,
    )
  }
  if (qaIds.length > 0 && qaIds.length !== questions.length) {
    throw fail(
      `row ${rowIndex} qa_pair_ids length mismatch (${qaIds.length} != ${questions.length})`,
    )
  }
  const sourceTag =
    typeof source === 'string' && source.length > 0 ? source : `${subset}_r${rowIndex}`
  // Share one haystack_sessions array across all questions in this row so large
  // contexts (up to 18k facts / 9k dialogues) are indexed once and not duplicated.
  const sessions = splitContextIntoSessions(context, `${sourceTag}_r${rowIndex}`)
  const instances = []
  for (let q = 0; q < questions.length; q++) {
    const question = questions[q]
    const goldList = answers[q]
    if (typeof question !== 'string' || question.trim().length === 0) {
      throw fail(`row ${rowIndex} question ${q} is empty`)
    }
    if (
      !Array.isArray(goldList) ||
      goldList.length === 0 ||
      goldList.some((a) => typeof a !== 'string' || a.trim().length === 0)
    ) {
      throw fail(`row ${rowIndex} question ${q} has no valid gold answers`)
    }
    instances.push({
      instance_id: qaIds[q] ?? `${sourceTag}_q${q}`,
      subset,
      question,
      answer: goldList.length === 1 ? goldList[0] : goldList,
      haystack_sessions: sessions,
    })
  }
  return instances
}

/**
 * Decode an in-memory MAB Parquet Buffer into a `runAccuracyOracle`-ready
 * dataset `{ subset, rows, instances }`.
 */
export function decodeMabParquet(buf, { subset } = {}) {
  if (typeof subset !== 'string' || subset.trim().length === 0) {
    throw fail('subset name is required')
  }
  const { numRows, columns } = readParquetColumns(buf, REQUESTED_COLUMNS)
  const contexts = materializeScalarColumn(requireColumn(columns, COL_CONTEXT), numRows)
  const questions = materializeListColumn(requireColumn(columns, COL_QUESTIONS), numRows)
  const answers = materializeNestedListColumn(requireColumn(columns, COL_ANSWERS), numRows)
  const sources = columns.has(COL_SOURCE)
    ? materializeScalarColumn(columns.get(COL_SOURCE), numRows)
    : new Array(numRows).fill(null)
  const qaIds = columns.has(COL_QA_IDS)
    ? materializeListColumn(columns.get(COL_QA_IDS), numRows)
    : Array.from({ length: numRows }, () => [])

  const instances = []
  for (let r = 0; r < numRows; r++) {
    const rowInstances = normalizeRow(r, {
      subset,
      context: contexts[r],
      questions: questions[r],
      answers: answers[r],
      source: sources[r],
      qaIds: qaIds[r],
    })
    for (const inst of rowInstances) instances.push(inst)
  }
  return { subset, rows: numRows, instances }
}

/** Read and decode a MAB Parquet file from disk. Wraps I/O errors content-free. */
export function readMabParquetFile(filePath, options) {
  let buf
  try {
    buf = readFileSync(filePath)
  } catch (err) {
    const code = typeof err?.code === 'string' ? err.code : 'IO_ERROR'
    throw fail(`cannot read parquet file (${code})`)
  }
  return decodeMabParquet(buf, options)
}
