// SPDX-License-Identifier: Apache-2.0
// Low-level Parquet binary codecs: Thrift Compact Protocol, raw Snappy block
// decompression, GZIP/ZSTD wrappers, and RLE/Bit-Packing Hybrid decoding.
// Zero npm dependencies; fails closed with ContentFreeError (hard rule 6).

import * as zlib from 'node:zlib'
import { ContentFreeError } from './content-free-error.mjs'

export const CODEC = Object.freeze({ UNCOMPRESSED: 0, SNAPPY: 1, GZIP: 2, ZSTD: 6 })
const MAX_THRIFT_DEPTH = 32
const MAX_PAGE_BYTES = 128 * 1024 * 1024

export function failParquet(reason) {
  return new ContentFreeError(`parquet: ${reason}`)
}

export function safeInt(n, label) {
  if (typeof n !== 'number' && typeof n !== 'bigint') throw failParquet(`invalid ${label}`)
  const num = Number(n)
  if (!Number.isSafeInteger(num) || num < 0) throw failParquet(`invalid ${label}`)
  return num
}

/** Content-free formatting for a Thrift enum/code field; never echoes buffers/strings. */
export function safeCode(value) {
  return typeof value === 'number' && Number.isInteger(value) ? String(value) : 'invalid'
}

export function bitWidth(maxVal) {
  return maxVal === 0 ? 0 : 32 - Math.clz32(maxVal)
}

export function readUnsignedVarint(buf, state, limit = buf.length) {
  let result = 0n
  let shift = 0n
  for (let i = 0; i < 10; i++) {
    if (state.pos >= limit) throw failParquet('truncated varint')
    const byte = buf[state.pos++]
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return result
    shift += 7n
  }
  throw failParquet('varint exceeds 10 bytes')
}

function zigzagDecode(n) {
  return (n >> 1n) ^ -(n & 1n)
}

function readThriftByte(buf, state, limit) {
  if (state.pos >= limit) throw failParquet('truncated thrift byte')
  return buf.readInt8(state.pos++)
}

function readThriftCollection(buf, state, depth, limit) {
  if (state.pos >= limit) throw failParquet('truncated thrift list header')
  const header = buf[state.pos++]
  let size = header >>> 4
  const elemType = header & 0x0f
  if (size === 15) size = safeInt(readUnsignedVarint(buf, state, limit), 'list size')
  const items = []
  for (let i = 0; i < size; i++) {
    items.push(readThriftValue(buf, state, elemType, depth + 1, limit, true))
  }
  return items
}

function readThriftMap(buf, state, depth, limit) {
  const size = safeInt(readUnsignedVarint(buf, state, limit), 'map size')
  if (size === 0) return []
  if (state.pos >= limit) throw failParquet('truncated thrift map header')
  const kv = buf[state.pos++]
  const entries = []
  for (let i = 0; i < size; i++) {
    const k = readThriftValue(buf, state, kv >>> 4, depth + 1, limit, true)
    const v = readThriftValue(buf, state, kv & 0x0f, depth + 1, limit, true)
    entries.push([k, v])
  }
  return entries
}

function readThriftValue(buf, state, type, depth, limit, inContainer) {
  if (depth > MAX_THRIFT_DEPTH) throw failParquet('thrift nesting limit exceeded')
  if (type === 1) return inContainer ? readThriftByte(buf, state, limit) !== 0 : true
  if (type === 2) return inContainer ? readThriftByte(buf, state, limit) !== 0 : false
  if (type === 3) return readThriftByte(buf, state, limit)
  if (type === 4 || type === 5) return Number(zigzagDecode(readUnsignedVarint(buf, state, limit)))
  if (type === 6) return zigzagDecode(readUnsignedVarint(buf, state, limit))
  if (type === 7) {
    if (state.pos + 8 > limit) throw failParquet('truncated thrift double')
    const val = buf.readDoubleLE(state.pos)
    state.pos += 8
    return val
  }
  if (type === 8) {
    const len = safeInt(readUnsignedVarint(buf, state, limit), 'binary length')
    if (state.pos + len > limit) throw failParquet('truncated thrift binary')
    const slice = buf.subarray(state.pos, state.pos + len)
    state.pos += len
    return slice
  }
  if (type === 9 || type === 10) return readThriftCollection(buf, state, depth, limit)
  if (type === 11) return readThriftMap(buf, state, depth, limit)
  if (type === 12) return readThriftStruct(buf, state, depth + 1, limit)
  throw failParquet(`unknown thrift wire type ${type}`)
}

/** Decode one Thrift Compact Protocol struct, returning `{ [fieldId]: value }`. */
export function readThriftStruct(buf, state, depth = 0, limit = buf.length) {
  if (depth > MAX_THRIFT_DEPTH) throw failParquet('thrift nesting limit exceeded')
  const fields = {}
  let lastId = 0
  while (true) {
    if (state.pos >= limit) throw failParquet('truncated thrift struct')
    const header = buf[state.pos++]
    if (header === 0) return fields
    const delta = header >>> 4
    const type = header & 0x0f
    const id =
      delta === 0 ? Number(zigzagDecode(readUnsignedVarint(buf, state, limit))) : lastId + delta
    lastId = id
    fields[id] = readThriftValue(buf, state, type, depth, limit, false)
  }
}

function readSnappyLiteralLength(src, state, tag) {
  const code = tag >>> 2
  if (code < 60) return code + 1
  const extra = code - 59
  if (state.pos + extra > src.length) throw failParquet('truncated snappy literal length')
  let len = 0
  for (let i = 0; i < extra; i++) len |= src[state.pos++] << (8 * i)
  return (len >>> 0) + 1
}

function readSnappyCopy(src, state, tag) {
  const type = tag & 0x03
  if (type === 1) {
    if (state.pos >= src.length) throw failParquet('truncated snappy copy-1')
    return { len: ((tag >>> 2) & 0x07) + 4, offset: ((tag & 0xe0) << 3) | src[state.pos++] }
  }
  if (type === 2) {
    if (state.pos + 2 > src.length) throw failParquet('truncated snappy copy-2')
    const offset = src[state.pos] | (src[state.pos + 1] << 8)
    state.pos += 2
    return { len: (tag >>> 2) + 1, offset }
  }
  if (state.pos + 4 > src.length) throw failParquet('truncated snappy copy-4')
  const offset = src.readUInt32LE(state.pos)
  state.pos += 4
  return { len: (tag >>> 2) + 1, offset }
}

/** Strict pure-JS raw Snappy block decompressor with bounds checks. */
export function snappyUncompress(src, expectedSize) {
  const state = { pos: 0 }
  const outLen = safeInt(readUnsignedVarint(src, state, src.length), 'snappy output length')
  if (outLen > MAX_PAGE_BYTES) throw failParquet('snappy output exceeds page limit')
  if (expectedSize !== undefined && outLen !== expectedSize) {
    throw failParquet(`snappy length mismatch (${outLen} != ${expectedSize})`)
  }
  const out = Buffer.allocUnsafe(outLen)
  let outPos = 0
  while (state.pos < src.length) {
    const tag = src[state.pos++]
    if ((tag & 0x03) === 0) {
      const len = readSnappyLiteralLength(src, state, tag)
      if (state.pos + len > src.length || outPos + len > outLen) {
        throw failParquet('snappy literal out of bounds')
      }
      src.copy(out, outPos, state.pos, state.pos + len)
      state.pos += len
      outPos += len
    } else {
      const { len, offset } = readSnappyCopy(src, state, tag)
      if (offset <= 0 || offset > outPos || outPos + len > outLen) {
        throw failParquet('snappy copy out of bounds')
      }
      for (let i = 0; i < len; i++) {
        out[outPos] = out[outPos - offset]
        outPos++
      }
    }
  }
  if (outPos !== outLen) throw failParquet(`snappy truncated output (${outPos} != ${outLen})`)
  return out
}

function decompressWithZlib(fn, bytes, expectedSize, label) {
  let out
  try {
    out = fn(bytes)
  } catch {
    throw failParquet(`${label} decompression failed`)
  }
  if (out.length !== expectedSize) {
    throw failParquet(`${label} length mismatch (${out.length} != ${expectedSize})`)
  }
  return out
}

/** Decompress one Parquet page payload and validate its uncompressed size. */
export function decompressPage(bytes, codec, expectedSize) {
  if (expectedSize < 0 || expectedSize > MAX_PAGE_BYTES) {
    throw failParquet('invalid uncompressed page size')
  }
  if (codec === CODEC.UNCOMPRESSED) {
    if (bytes.length !== expectedSize) {
      throw failParquet(`uncompressed page size mismatch (${bytes.length} != ${expectedSize})`)
    }
    return bytes
  }
  if (codec === CODEC.SNAPPY) return snappyUncompress(bytes, expectedSize)
  if (codec === CODEC.GZIP) return decompressWithZlib(zlib.gunzipSync, bytes, expectedSize, 'gzip')
  if (codec === CODEC.ZSTD && typeof zlib.zstdDecompressSync === 'function') {
    return decompressWithZlib(zlib.zstdDecompressSync, bytes, expectedSize, 'zstd')
  }
  throw failParquet(`unsupported compression codec ${safeCode(codec)}`)
}

function readBitPackedGroup(buf, state, end, bw, groups, count, out) {
  const packedBytes = groups * bw
  if (state.pos + packedBytes > end) throw failParquet('truncated bit-packed run')
  const total = groups * 8
  const mask = (1n << BigInt(bw)) - 1n
  let bitBuf = 0n
  let bitCount = 0
  let p = state.pos
  for (let i = 0; i < total; i++) {
    while (bitCount < bw) {
      bitBuf |= BigInt(buf[p++]) << BigInt(bitCount)
      bitCount += 8
    }
    if (out.length < count) out.push(Number(bitBuf & mask))
    bitBuf >>= BigInt(bw)
    bitCount -= bw
  }
  state.pos += packedBytes
}

/** Decode Parquet RLE / Bit-Packing Hybrid values of `bw` bits. */
export function decodeRleHybrid(buf, start, end, bw, count) {
  if (typeof bw !== 'number' || !Number.isInteger(bw) || bw < 0 || bw > 32) {
    throw failParquet(`invalid RLE bit width ${safeCode(bw)}`)
  }
  if (count === 0) return []
  if (bw === 0) return new Array(count).fill(0)
  const out = []
  const state = { pos: start }
  const byteWidth = Math.ceil(bw / 8)
  while (out.length < count) {
    if (state.pos >= end) throw failParquet('truncated RLE/bit-packed stream')
    const header = readUnsignedVarint(buf, state, end)
    if ((header & 1n) === 0n) {
      const runLen = safeInt(header >> 1n, 'RLE run length')
      if (runLen === 0) throw failParquet('zero-length RLE run')
      if (state.pos + byteWidth > end) throw failParquet('truncated RLE run value')
      let val = 0n
      for (let i = 0; i < byteWidth; i++) val |= BigInt(buf[state.pos++]) << BigInt(8 * i)
      const numVal = Number(val)
      const take = Math.min(runLen, count - out.length)
      for (let i = 0; i < take; i++) out.push(numVal)
    } else {
      const groups = safeInt(header >> 1n, 'bit-packed group count')
      if (groups === 0) throw failParquet('zero-length bit-packed run')
      readBitPackedGroup(buf, state, end, bw, groups, count, out)
    }
  }
  return out
}
