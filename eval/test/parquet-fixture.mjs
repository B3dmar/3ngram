// SPDX-License-Identifier: Apache-2.0
// Minimal in-memory Parquet/Snappy/Thrift fixture writer for offline unit tests
// (eval/test/mab-parquet.test.mjs). Zero npm dependencies.

import { gzipSync } from 'node:zlib'

function encVarint(n) {
  let v = BigInt(n)
  const out = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return Buffer.from(out)
}

function encZigzag(n) {
  const v = BigInt(n)
  return encVarint((v << 1n) ^ (v >> 63n))
}

function encFieldHeader(lastId, id, type) {
  const delta = id - lastId
  if (delta > 0 && delta <= 15) return Buffer.from([(delta << 4) | type])
  return Buffer.concat([Buffer.from([type]), encZigzag(id)])
}

function encStruct(fields) {
  const parts = []
  let lastId = 0
  for (const [id, type, val] of fields) {
    if (val === undefined) continue
    if (type === 'bool') {
      parts.push(encFieldHeader(lastId, id, val ? 1 : 2))
    } else {
      parts.push(encFieldHeader(lastId, id, type), encValue(type, val))
    }
    lastId = id
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

function encValue(type, val) {
  if (type === 5) return encZigzag(val)
  if (type === 6) return encZigzag(BigInt(val))
  if (type === 8) {
    const b = Buffer.isBuffer(val) ? val : Buffer.from(val, 'utf8')
    return Buffer.concat([encVarint(b.length), b])
  }
  if (type === 9) {
    const [elemType, items] = val
    const hdr =
      items.length < 15
        ? Buffer.from([(items.length << 4) | elemType])
        : Buffer.concat([Buffer.from([0xf0 | elemType]), encVarint(items.length)])
    return Buffer.concat([hdr, ...items.map((x) => encValue(elemType, x))])
  }
  if (type === 12) return encStruct(val)
  throw new Error(`unsupported test encoder type ${type}`)
}

/** Raw Snappy literal-block encoder for synthetic unit-test buffers. */
export function snappyCompressLiteral(raw) {
  const parts = [encVarint(raw.length)]
  let pos = 0
  while (pos < raw.length) {
    const len = Math.min(raw.length - pos, 65536)
    if (len <= 60) parts.push(Buffer.from([(len - 1) << 2]))
    else if (len <= 256) parts.push(Buffer.from([60 << 2, len - 1]))
    else {
      const b = Buffer.alloc(3)
      b[0] = 61 << 2
      b.writeUInt16LE(len - 1, 1)
      parts.push(b)
    }
    parts.push(raw.subarray(pos, pos + len))
    pos += len
  }
  return Buffer.concat(parts)
}

function encPlainStrings(strings) {
  const parts = []
  for (const s of strings) {
    const b = Buffer.from(s, 'utf8')
    const len = Buffer.alloc(4)
    len.writeUInt32LE(b.length, 0)
    parts.push(len, b)
  }
  return Buffer.concat(parts)
}

function encRleValues(values, bw) {
  if (bw === 0) return Buffer.alloc(0)
  const byteWidth = Math.ceil(bw / 8)
  const parts = []
  for (let i = 0; i < values.length; ) {
    let j = i + 1
    while (j < values.length && values[j] === values[i]) j++
    const valBuf = Buffer.alloc(byteWidth)
    let v = values[i]
    for (let k = 0; k < byteWidth; k++) {
      valBuf[k] = v & 0xff
      v >>>= 8
    }
    parts.push(encVarint((j - i) << 1), valBuf)
    i = j
  }
  return Buffer.concat(parts)
}

function withLenPrefix(buf) {
  const len = Buffer.alloc(4)
  len.writeUInt32LE(buf.length, 0)
  return Buffer.concat([len, buf])
}

function compressBytes(raw, codec) {
  if (codec === 0) return raw
  if (codec === 1) return snappyCompressLiteral(raw)
  if (codec === 2) return gzipSync(raw)
  throw new Error(`unsupported test codec ${codec}`)
}

function buildDictPage(strings, codec) {
  const raw = encPlainStrings(strings)
  const comp = compressBytes(raw, codec)
  const hdr = encStruct([
    [1, 5, 2],
    [2, 5, raw.length],
    [3, 5, comp.length],
    [
      7,
      12,
      [
        [1, 5, strings.length],
        [2, 5, 0],
      ],
    ],
  ])
  return { bytes: Buffer.concat([hdr, comp]), uncomp: hdr.length + raw.length }
}

function buildDataPageV1({ reps, defs, maxRep, maxDef, payload, encoding, codec }) {
  const repBuf =
    maxRep > 0 ? withLenPrefix(encRleValues(reps, 32 - Math.clz32(maxRep))) : Buffer.alloc(0)
  const defBuf =
    maxDef > 0 ? withLenPrefix(encRleValues(defs, 32 - Math.clz32(maxDef))) : Buffer.alloc(0)
  const raw = Buffer.concat([repBuf, defBuf, payload])
  const comp = compressBytes(raw, codec)
  const hdr = encStruct([
    [1, 5, 0],
    [2, 5, raw.length],
    [3, 5, comp.length],
    [
      5,
      12,
      [
        [1, 5, defs.length],
        [2, 5, encoding],
        [3, 5, 3],
        [4, 5, 3],
      ],
    ],
  ])
  return { bytes: Buffer.concat([hdr, comp]), uncomp: hdr.length + raw.length }
}

function buildDataPageV2({ reps, defs, maxRep, maxDef, payload, encoding, codec }) {
  const repBuf = maxRep > 0 ? encRleValues(reps, 32 - Math.clz32(maxRep)) : Buffer.alloc(0)
  const defBuf = maxDef > 0 ? encRleValues(defs, 32 - Math.clz32(maxDef)) : Buffer.alloc(0)
  const isCompressed = codec !== 0
  const compPayload = isCompressed ? compressBytes(payload, codec) : payload
  const pagePayload = Buffer.concat([repBuf, defBuf, compPayload])
  const uncompSize = repBuf.length + defBuf.length + payload.length
  const hdr = encStruct([
    [1, 5, 3],
    [2, 5, uncompSize],
    [3, 5, pagePayload.length],
    [
      8,
      12,
      [
        [1, 5, defs.length],
        [2, 5, defs.filter((d) => d < maxDef).length],
        [3, 5, reps.filter((r) => r === 0).length],
        [4, 5, encoding],
        [5, 5, defBuf.length],
        [6, 5, repBuf.length],
        [7, 'bool', isCompressed],
      ],
    ],
  ])
  return { bytes: Buffer.concat([hdr, pagePayload]), uncomp: hdr.length + uncompSize }
}

function schemaElem({ name, type, repType, numChildren }) {
  return [
    [1, 5, type],
    [3, 5, repType],
    [4, 8, name],
    [5, 5, numChildren],
  ]
}

function buildMabSchema({ includeMetadata = true, includeAnswers = true }) {
  const rootChildren = 2 + (includeAnswers ? 1 : 0) + (includeMetadata ? 1 : 0)
  const elems = [
    schemaElem({ name: 'schema', repType: 0, numChildren: rootChildren }),
    schemaElem({ name: 'context', type: 6, repType: 1 }),
    schemaElem({ name: 'questions', repType: 1, numChildren: 1 }),
    schemaElem({ name: 'list', repType: 2, numChildren: 1 }),
    schemaElem({ name: 'element', type: 6, repType: 1 }),
  ]
  if (includeAnswers) {
    elems.push(
      schemaElem({ name: 'answers', repType: 1, numChildren: 1 }),
      schemaElem({ name: 'list', repType: 2, numChildren: 1 }),
      schemaElem({ name: 'element', repType: 1, numChildren: 1 }),
      schemaElem({ name: 'list', repType: 2, numChildren: 1 }),
      schemaElem({ name: 'element', type: 6, repType: 1 }),
    )
  }
  if (includeMetadata) {
    elems.push(
      schemaElem({ name: 'metadata', repType: 1, numChildren: 2 }),
      schemaElem({ name: 'source', type: 6, repType: 1 }),
      schemaElem({ name: 'qa_pair_ids', repType: 1, numChildren: 1 }),
      schemaElem({ name: 'list', repType: 2, numChildren: 1 }),
      schemaElem({ name: 'element', type: 6, repType: 1 }),
    )
  }
  return elems
}

function encodeStringList(rows, maxDef) {
  const reps = []
  const defs = []
  const values = []
  for (const list of rows) {
    if (list.length === 0) {
      reps.push(0)
      defs.push(maxDef - 2)
    } else {
      for (let i = 0; i < list.length; i++) {
        reps.push(i === 0 ? 0 : 1)
        if (list[i] === null) {
          defs.push(maxDef - 1)
        } else {
          defs.push(maxDef)
          values.push(list[i])
        }
      }
    }
  }
  return { reps, defs, values }
}

function encodeNestedStringList(rows) {
  const reps = []
  const defs = []
  const values = []
  for (const outer of rows) {
    if (outer.length === 0) {
      reps.push(0)
      defs.push(1)
      continue
    }
    for (let i = 0; i < outer.length; i++) {
      const inner = outer[i]
      if (inner.length === 0) {
        reps.push(i === 0 ? 0 : 1)
        defs.push(3)
        continue
      }
      for (let j = 0; j < inner.length; j++) {
        reps.push(j === 0 ? (i === 0 ? 0 : 1) : 2)
        if (inner[j] === null) {
          defs.push(4)
        } else {
          defs.push(5)
          values.push(inner[j])
        }
      }
    }
  }
  return { reps, defs, values }
}

function collectRowGroupColumns(rows, { useDict, includeMetadata, includeAnswers }) {
  const cols = [
    {
      path: ['context'],
      maxRep: 0,
      maxDef: 1,
      reps: rows.map(() => 0),
      defs: rows.map((r) => (r.context == null ? 0 : 1)),
      values: rows.filter((r) => r.context != null).map((r) => r.context),
      splitFallback: useDict && rows.length > 1,
    },
    {
      path: ['questions', 'list', 'element'],
      maxRep: 1,
      maxDef: 3,
      ...encodeStringList(
        rows.map((r) => r.questions),
        3,
      ),
    },
  ]
  if (includeAnswers) {
    cols.push({
      path: ['answers', 'list', 'element', 'list', 'element'],
      maxRep: 2,
      maxDef: 5,
      ...encodeNestedStringList(rows.map((r) => r.answers)),
    })
  }
  if (includeMetadata) {
    cols.push(
      {
        path: ['metadata', 'source'],
        maxRep: 0,
        maxDef: 2,
        reps: rows.map(() => 0),
        defs: rows.map((r) => (r.source == null ? 1 : 2)),
        values: rows.filter((r) => r.source != null).map((r) => r.source),
      },
      {
        path: ['metadata', 'qa_pair_ids', 'list', 'element'],
        maxRep: 1,
        maxDef: 4,
        ...encodeStringList(
          rows.map((r) => r.qaIds ?? []),
          4,
        ),
      },
    )
  }
  return cols
}

function encodeColumnPages(col, { codec, useDict, useV2 }) {
  if (useDict && col.splitFallback) {
    const dict = buildDictPage([col.values[0]], codec)
    const p1 = buildDataPageV1({
      reps: [0],
      defs: [1],
      maxRep: 0,
      maxDef: 1,
      payload: Buffer.concat([Buffer.from([1]), encRleValues([0], 1)]),
      encoding: 8,
      codec,
    })
    const p2 = buildDataPageV1({
      reps: col.reps.slice(1),
      defs: col.defs.slice(1),
      maxRep: 0,
      maxDef: 1,
      payload: encPlainStrings(col.values.slice(1)),
      encoding: 0,
      codec,
    })
    return { hasDict: true, pages: [dict, p1, p2] }
  }
  if (useDict) {
    const uniq = [...new Set(col.values)]
    const idxMap = new Map(uniq.map((v, i) => [v, i]))
    const bw = uniq.length <= 1 ? 1 : 32 - Math.clz32(uniq.length - 1)
    const payload =
      col.values.length > 0
        ? Buffer.concat([
            Buffer.from([bw]),
            encRleValues(
              col.values.map((v) => idxMap.get(v)),
              bw,
            ),
          ])
        : Buffer.alloc(0)
    return {
      hasDict: true,
      pages: [
        buildDictPage(uniq, codec),
        buildDataPageV1({
          reps: col.reps,
          defs: col.defs,
          maxRep: col.maxRep,
          maxDef: col.maxDef,
          payload,
          encoding: 8,
          codec,
        }),
      ],
    }
  }
  const builder = useV2 ? buildDataPageV2 : buildDataPageV1
  return {
    hasDict: false,
    pages: [
      builder({
        reps: col.reps,
        defs: col.defs,
        maxRep: col.maxRep,
        maxDef: col.maxDef,
        payload: encPlainStrings(col.values),
        encoding: 0,
        codec,
      }),
    ],
  }
}

function writeColumnChunk(col, state, options) {
  const { hasDict, pages } = encodeColumnPages(col, options)
  const colStart = state.offset
  const dictOffset = hasDict ? colStart : undefined
  const dataOffset = hasDict ? colStart + pages[0].bytes.length : colStart
  for (const page of pages) {
    state.chunks.push(page.bytes)
    state.offset += page.bytes.length
  }
  const totalComp = state.offset - colStart
  const totalUncomp = pages.reduce((acc, p) => acc + p.uncomp, 0)
  return [
    [2, 6, BigInt(colStart)],
    [
      3,
      12,
      [
        [1, 5, 6],
        [2, 9, [5, [0, 3, 8]]],
        [3, 9, [8, col.path]],
        [
          4,
          options.rawCodecField ? options.rawCodecField[0] : 5,
          options.rawCodecField ? options.rawCodecField[1] : options.codec,
        ],
        [5, 6, BigInt(col.defs.length)],
        [6, 6, BigInt(totalUncomp)],
        [7, 6, BigInt(totalComp)],
        [9, 6, BigInt(dataOffset)],
        [11, 6, dictOffset !== undefined ? BigInt(dictOffset) : undefined],
      ],
    ],
  ]
}

/** Build a valid in-memory Parquet Buffer with the MemoryAgentBench schema. */
export function buildSyntheticMabParquet(rowGroups, options = {}) {
  const opts = {
    codec: 1,
    useDict: false,
    useV2: false,
    includeMetadata: true,
    includeAnswers: true,
    ...options,
  }
  const state = { chunks: [Buffer.from('PAR1')], offset: 4 }
  const rgStructs = []
  let totalRows = 0
  for (const rows of rowGroups) {
    totalRows += rows.length
    const cols = collectRowGroupColumns(rows, opts)
    const colChunks = cols.map((col) => writeColumnChunk(col, state, opts))
    rgStructs.push([
      [1, 9, [12, colChunks]],
      [2, 6, BigInt(state.offset - 4)],
      [3, 6, BigInt(rows.length)],
    ])
  }
  const footer = encStruct([
    [1, 5, 2],
    [2, 9, [12, buildMabSchema(opts)]],
    [3, 6, BigInt(totalRows)],
    [4, 9, [12, rgStructs]],
  ])
  const footerLen = Buffer.alloc(4)
  footerLen.writeUInt32LE(footer.length, 0)
  state.chunks.push(footer, footerLen, Buffer.from('PAR1'))
  return Buffer.concat(state.chunks)
}
