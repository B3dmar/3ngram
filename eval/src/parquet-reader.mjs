// SPDX-License-Identifier: Apache-2.0
// Zero-dependency strict Parquet column & page reader for MemoryAgentBench.
//
// Validates PAR1 magic at start/end, reads Thrift FileMetaData + schema tree,
// decodes DICTIONARY_PAGE / DATA_PAGE / DATA_PAGE_V2 across row groups, and
// materializes Dremel scalar, 1D list, and 2D nested-list columns. Fails
// closed with ContentFreeError (hard rule 6).

import {
  bitWidth,
  CODEC,
  decodeRleHybrid,
  decompressPage,
  failParquet,
  readThriftStruct,
  safeCode,
  safeInt,
  snappyUncompress,
} from './parquet-codecs.mjs'

const MAGIC = 'PAR1'
const PAGE_TYPE = Object.freeze({ DATA: 0, DICTIONARY: 2, DATA_V2: 3 })
const ENCODING = Object.freeze({ PLAIN: 0, PLAIN_DICT: 2, RLE: 3, RLE_DICT: 8 })
const PHYS_TYPE = Object.freeze({ BOOLEAN: 0, INT32: 1, BYTE_ARRAY: 6 })

function isStruct(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  )
}

export { snappyUncompress }

function decodePlainValues(buf, state, end, physType, count) {
  const out = []
  if (physType === PHYS_TYPE.BYTE_ARRAY) {
    for (let i = 0; i < count; i++) {
      if (state.pos + 4 > end) throw failParquet('truncated PLAIN byte-array length')
      const len = buf.readUInt32LE(state.pos)
      state.pos += 4
      if (state.pos + len > end) throw failParquet('truncated PLAIN byte-array value')
      out.push(buf.subarray(state.pos, state.pos + len).toString('utf8'))
      state.pos += len
    }
    return out
  }
  if (physType === PHYS_TYPE.BOOLEAN) {
    const needed = Math.ceil(count / 8)
    if (state.pos + needed > end) throw failParquet('truncated PLAIN boolean values')
    for (let i = 0; i < count; i++) {
      out.push(((buf[state.pos + (i >>> 3)] >>> (i & 7)) & 1) === 1)
    }
    state.pos += needed
    return out
  }
  if (physType === PHYS_TYPE.INT32) {
    if (state.pos + count * 4 > end) throw failParquet('truncated PLAIN int32 values')
    for (let i = 0; i < count; i++) {
      out.push(buf.readInt32LE(state.pos))
      state.pos += 4
    }
    return out
  }
  throw failParquet(`unsupported physical type ${safeCode(physType)}`)
}

function parseSchema(elements) {
  if (!Array.isArray(elements) || elements.length === 0) throw failParquet('empty schema')
  const leaves = new Map()
  let idx = 0

  function walk(path, maxRep, maxDef, repDefLevels, isRoot) {
    if (idx >= elements.length) throw failParquet('truncated schema tree')
    const elem = elements[idx++]
    if (!isStruct(elem)) throw failParquet('invalid schema element')
    const name = elem[4] instanceof Uint8Array ? elem[4].toString('utf8') : ''
    const repType = elem[3]
    let nextRep = maxRep
    let nextDef = maxDef
    const nextRepDefs = repDefLevels.slice()
    if (!isRoot) {
      if (repType === 1) nextDef += 1
      else if (repType === 2) {
        nextRep += 1
        nextDef += 1
        nextRepDefs.push(nextDef)
      }
    }
    const numChildren = elem[5] === undefined ? 0 : safeInt(elem[5], 'num_children')
    const nextPath = isRoot ? path : [...path, name]
    if (numChildren > 0) {
      for (let i = 0; i < numChildren; i++) walk(nextPath, nextRep, nextDef, nextRepDefs, false)
    } else if (!isRoot) {
      leaves.set(nextPath.join('.'), {
        path: nextPath.join('.'),
        type: elem[1],
        maxRep: nextRep,
        maxDef: nextDef,
        repDefLevels: nextRepDefs,
      })
    }
  }

  walk([], 0, 0, [], true)
  return leaves
}

function decodePageValues(raw, state, end, encoding, physType, dict, nonNull, outValues) {
  if (nonNull === 0) return
  if (encoding === ENCODING.RLE_DICT || encoding === ENCODING.PLAIN_DICT) {
    if (!dict) throw failParquet('dictionary-encoded data page without dictionary page')
    if (state.pos >= end) throw failParquet('truncated dictionary bit width')
    const bw = raw[state.pos++]
    const indices = decodeRleHybrid(raw, state.pos, end, bw, nonNull)
    for (const idx of indices) {
      if (idx < 0 || idx >= dict.length) throw failParquet('dictionary index out of bounds')
      outValues.push(dict[idx])
    }
    return
  }
  if (encoding === ENCODING.PLAIN) {
    for (const v of decodePlainValues(raw, state, end, physType, nonNull)) outValues.push(v)
    return
  }
  throw failParquet(`unsupported page encoding ${safeCode(encoding)}`)
}

function readV1Levels(raw, state, maxLevel, encoding, count, label) {
  if (maxLevel === 0) return new Array(count).fill(0)
  if (encoding !== ENCODING.RLE)
    throw failParquet(`unsupported ${label} level encoding ${safeCode(encoding)}`)
  if (state.pos + 4 > raw.length) throw failParquet(`truncated ${label} level length`)
  const len = raw.readUInt32LE(state.pos)
  state.pos += 4
  if (state.pos + len > raw.length) throw failParquet(`truncated ${label} level bytes`)
  const levels = decodeRleHybrid(raw, state.pos, state.pos + len, bitWidth(maxLevel), count)
  state.pos += len
  return levels
}

function appendLevels(reps, defs, maxDef, acc) {
  let nonNull = 0
  for (let i = 0; i < defs.length; i++) {
    acc.repLevels.push(reps[i])
    acc.defLevels.push(defs[i])
    if (defs[i] === maxDef) nonNull++
  }
  return nonNull
}

function readDataPageV1(raw, header, colSpec, dict, acc) {
  const dph = header[5]
  if (!isStruct(dph)) throw failParquet('missing data page v1 header')
  const count = safeInt(dph[1], 'page num_values')
  const state = { pos: 0 }
  const reps = readV1Levels(raw, state, colSpec.maxRep, dph[4], count, 'repetition')
  const defs = readV1Levels(raw, state, colSpec.maxDef, dph[3], count, 'definition')
  const nonNull = appendLevels(reps, defs, colSpec.maxDef, acc)
  decodePageValues(raw, state, raw.length, dph[2], colSpec.type, dict, nonNull, acc.values)
}

function readDataPageV2(pageBytes, header, codec, colSpec, dict, acc) {
  const dph2 = header[8]
  if (!isStruct(dph2)) throw failParquet('missing data page v2 header')
  const count = safeInt(dph2[1], 'page v2 num_values')
  const defLen = safeInt(dph2[5] ?? 0, 'page v2 def_len')
  const repLen = safeInt(dph2[6] ?? 0, 'page v2 rep_len')
  if (repLen + defLen > pageBytes.length) throw failParquet('truncated data page v2 levels')
  const reps =
    colSpec.maxRep > 0
      ? decodeRleHybrid(pageBytes, 0, repLen, bitWidth(colSpec.maxRep), count)
      : new Array(count).fill(0)
  const defs =
    colSpec.maxDef > 0
      ? decodeRleHybrid(pageBytes, repLen, repLen + defLen, bitWidth(colSpec.maxDef), count)
      : new Array(count).fill(0)
  const nonNull = appendLevels(reps, defs, colSpec.maxDef, acc)
  const isCompressed = dph2[7] !== false
  const valSlice = pageBytes.subarray(repLen + defLen)
  const expectedValSize = safeInt(header[2], 'page v2 uncompressed size') - repLen - defLen
  if (expectedValSize < 0) throw failParquet('invalid page v2 uncompressed value size')
  const rawVals = decompressPage(
    valSlice,
    isCompressed ? codec : CODEC.UNCOMPRESSED,
    expectedValSize,
  )
  decodePageValues(
    rawVals,
    { pos: 0 },
    rawVals.length,
    dph2[4],
    colSpec.type,
    dict,
    nonNull,
    acc.values,
  )
}

function readDictionaryPage(pageBytes, header, codec, colSpec) {
  const dh = header[7]
  if (!isStruct(dh)) throw failParquet('missing dictionary page header')
  if (dh[2] !== ENCODING.PLAIN && dh[2] !== ENCODING.PLAIN_DICT) {
    throw failParquet(`unsupported dictionary encoding ${safeCode(dh[2])}`)
  }
  const raw = decompressPage(pageBytes, codec, safeInt(header[2], 'uncompressed_page_size'))
  return decodePlainValues(raw, { pos: 0 }, raw.length, colSpec.type, safeInt(dh[1], 'dict count'))
}

function readColumnChunk(buf, footerStart, colChunk, colSpec, acc) {
  if (colChunk[1] instanceof Uint8Array && colChunk[1].length > 0) {
    throw failParquet('external column chunk files are not supported')
  }
  const meta = colChunk[3]
  if (!isStruct(meta)) throw failParquet('missing column metadata')
  const codec = meta[4]
  const expectedValues = safeInt(meta[5], 'column num_values')
  const dataOff = safeInt(meta[9], 'data_page_offset')
  const dictOff =
    meta[11] !== undefined && meta[11] !== 0n ? safeInt(meta[11], 'dictionary_page_offset') : null
  const startOff = dictOff !== null ? Math.min(dictOff, dataOff) : dataOff
  const endOff = startOff + safeInt(meta[7], 'total_compressed_size')
  if (startOff < 4 || endOff > footerStart) throw failParquet('column chunk offset out of bounds')
  const beforeLevels = acc.defLevels.length
  let pos = startOff
  let dict = null
  while (pos < endOff) {
    const state = { pos }
    const ph = readThriftStruct(buf, state, 0, endOff)
    const compSize = safeInt(ph[3], 'compressed_page_size')
    if (state.pos + compSize > endOff) throw failParquet('page payload exceeds column chunk')
    const pageBytes = buf.subarray(state.pos, state.pos + compSize)
    pos = state.pos + compSize
    if (ph[1] === PAGE_TYPE.DICTIONARY) dict = readDictionaryPage(pageBytes, ph, codec, colSpec)
    else if (ph[1] === PAGE_TYPE.DATA) {
      const raw = decompressPage(pageBytes, codec, safeInt(ph[2], 'uncompressed_page_size'))
      readDataPageV1(raw, ph, colSpec, dict, acc)
    } else if (ph[1] === PAGE_TYPE.DATA_V2) readDataPageV2(pageBytes, ph, codec, colSpec, dict, acc)
    else throw failParquet(`unsupported page type ${safeCode(ph[1])}`)
  }
  if (acc.defLevels.length - beforeLevels !== expectedValues) {
    throw failParquet(`column value count mismatch in ${colSpec.path}`)
  }
}

/**
 * Read selected columns from an in-memory Parquet Buffer.
 * Validates PAR1 magic at start and end, bounds-checks all Thrift structures
 * and page slices, and throws ContentFreeError on corruption or unsupported
 * encodings/codecs.
 */
export function readParquetColumns(buf, requestedPaths) {
  if (!Buffer.isBuffer(buf)) throw failParquet('input must be a Buffer')
  if (buf.length < 12) throw failParquet('file too short for Parquet header/footer')
  if (buf.subarray(0, 4).toString('ascii') !== MAGIC)
    throw failParquet('missing leading PAR1 magic')
  if (buf.subarray(buf.length - 4).toString('ascii') !== MAGIC) {
    throw failParquet('missing trailing PAR1 magic')
  }
  const footerLen = buf.readUInt32LE(buf.length - 8)
  const footerStart = buf.length - 8 - footerLen
  if (footerLen === 0 || footerStart < 4) throw failParquet('invalid footer length')
  const meta = readThriftStruct(buf, { pos: footerStart }, 0, buf.length - 8)
  const numRows = safeInt(meta[3] ?? 0n, 'num_rows')
  const schema = parseSchema(meta[2])
  const columns = new Map()
  for (const path of new Set(requestedPaths)) {
    const spec = schema.get(path)
    if (spec) columns.set(path, { ...spec, repLevels: [], defLevels: [], values: [] })
  }
  const rowGroups = meta[4] ?? []
  if (!Array.isArray(rowGroups)) throw failParquet('invalid row_groups list')
  for (const rg of rowGroups) {
    if (!isStruct(rg) || !Array.isArray(rg[1] ?? [])) throw failParquet('invalid row group')
    for (const colChunk of rg[1] ?? []) {
      if (!isStruct(colChunk)) throw failParquet('invalid column chunk')
      const pathElems = colChunk[3]?.[3] ?? []
      if (!Array.isArray(pathElems) || !pathElems.every((b) => b instanceof Uint8Array)) {
        throw failParquet('invalid column path')
      }
      const colPath = pathElems.map((b) => b.toString('utf8')).join('.')
      const acc = columns.get(colPath)
      if (acc) readColumnChunk(buf, footerStart, colChunk, acc, acc)
    }
  }
  return { numRows, schema, columns }
}

/** Materialize a scalar leaf column (maxRep === 0) into one value/null per row. */
export function materializeScalarColumn(col, numRows) {
  if (col.maxRep !== 0) throw failParquet(`expected scalar column for ${col.path}`)
  const rows = []
  let vi = 0
  for (let i = 0; i < col.defLevels.length; i++) {
    rows.push(col.defLevels[i] === col.maxDef ? col.values[vi++] : null)
  }
  if (rows.length !== numRows || vi !== col.values.length) {
    throw failParquet(`row count mismatch in scalar column ${col.path}`)
  }
  return rows
}

/** Materialize a 1D list leaf column (maxRep === 1) into one array per row, preserving null elements. */
export function materializeListColumn(col, numRows) {
  if (col.maxRep !== 1) throw failParquet(`expected 1D list column for ${col.path}`)
  const elemPresentDef = col.repDefLevels[0] ?? 1
  const rows = []
  let vi = 0
  for (let i = 0; i < col.repLevels.length; i++) {
    const rep = col.repLevels[i]
    const def = col.defLevels[i]
    if (rep === 0) rows.push([])
    else if (rep !== 1 || rows.length === 0)
      throw failParquet(`invalid repetition level in ${col.path}`)
    if (def === col.maxDef) rows[rows.length - 1].push(col.values[vi++])
    else if (def >= elemPresentDef) rows[rows.length - 1].push(null)
  }
  if (rows.length !== numRows || vi !== col.values.length) {
    throw failParquet(`row count mismatch in list column ${col.path}`)
  }
  return rows
}

/** Materialize a 2D nested-list leaf column (maxRep === 2) into (string|null)[][] per row. */
export function materializeNestedListColumn(col, numRows) {
  if (col.maxRep !== 2) throw failParquet(`expected 2D list column for ${col.path}`)
  const outerPresentDef = col.repDefLevels[0] ?? 1
  const innerPresentDef = col.repDefLevels[1] ?? col.maxDef
  const rows = []
  let vi = 0
  for (let i = 0; i < col.repLevels.length; i++) {
    const rep = col.repLevels[i]
    const def = col.defLevels[i]
    if (rep === 0) {
      rows.push([])
      if (def >= outerPresentDef) rows[rows.length - 1].push([])
    } else if (rep === 1) {
      if (rows.length === 0) throw failParquet(`invalid repetition level 1 in ${col.path}`)
      rows[rows.length - 1].push([])
    } else if (rep === 2) {
      if (rows.length === 0 || rows[rows.length - 1].length === 0) {
        throw failParquet(`invalid repetition level 2 in ${col.path}`)
      }
    } else {
      throw failParquet(`invalid repetition level ${rep} in ${col.path}`)
    }
    if (def === col.maxDef) {
      rows[rows.length - 1][rows[rows.length - 1].length - 1].push(col.values[vi++])
    } else if (def >= innerPresentDef) {
      rows[rows.length - 1][rows[rows.length - 1].length - 1].push(null)
    }
  }
  if (rows.length !== numRows || vi !== col.values.length) {
    throw failParquet(`row count mismatch in nested-list column ${col.path}`)
  }
  return rows
}
