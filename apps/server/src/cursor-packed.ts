// SPDX-License-Identifier: Apache-2.0
// Packed wire form of the relevance (frozen ordering) cursor (issue #453):
// 24 bytes per entry instead of ~58 JSON characters. All integers and floats
// are big-endian, and the token is base64url of:
//
//   u8 version (5) | 8 bytes fp | u16 off | u16 count | u8 scope length
//   | policy scope | count * 16-byte uuid | count * float64 score
//
// Scope length 0 means no policyScope key, 255 means null. A scope is
// kebab-case, a subset of the base64url alphabet, so it packs 4 characters into
// 3 bytes ('A' padded), which keeps the longest scope within the size budget.
//
// This module only reads the layout. Values (uuid, finite score, offset range,
// scope shape) are validated by cursorPayloadSchema in cursor.ts.
import type { CursorPayload } from '@3ngram/schema'

type FrozenPayload = Extract<CursorPayload, { v: 2 }>

const VERSION = 5
const HEADER_BYTES = 14
const ENTRY_BYTES = 24
const NULL_SCOPE = 255
const MAX_SCOPE_LENGTH = 64
/** Largest token that can hold a valid payload (1000 entries, longest scope). */
const MAX_TOKEN_LENGTH = Math.ceil(((HEADER_BYTES + 48 + 1000 * ENTRY_BYTES) * 4) / 3)

const packedScopeBytes = (length: number) => Math.ceil(length / 4) * 3

export function packCursor(payload: FrozenPayload & { fp: string }): string {
  const { ids, scores, off, fp, policyScope } = payload
  const scope = policyScope ?? ''
  const scopeBytes = Buffer.from(scope.padEnd(Math.ceil(scope.length / 4) * 4, 'A'), 'base64url')
  const header = Buffer.alloc(HEADER_BYTES)
  header.writeUInt8(VERSION, 0)
  header.write(fp, 1, 'hex')
  header.writeUInt16BE(off, 9)
  header.writeUInt16BE(ids.length, 11)
  header.writeUInt8(policyScope === null ? NULL_SCOPE : scope.length, 13)
  const packedScores = Buffer.alloc(scores.length * 8)
  scores.forEach((score, i) => {
    packedScores.writeDoubleBE(score, i * 8)
  })
  const packedIds = Buffer.from(ids.join('').replaceAll('-', ''), 'hex')
  return Buffer.concat([header, scopeBytes, packedIds, packedScores]).toString('base64url')
}

export function isPackedCursor(token: string): boolean {
  return Buffer.from(token.slice(0, 4), 'base64url')[0] === VERSION
}

function uuidAt(bytes: Buffer, offset: number): string {
  const hex = bytes.toString('hex', offset, offset + 16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Read a packed token into the unvalidated v2 payload shape. Returns `undefined`
 * when the layout is wrong (oversized, truncated, trailing bytes), so the caller
 * rejects it exactly like any other garbled token.
 */
export function unpackCursor(token: string): unknown {
  if (token.length > MAX_TOKEN_LENGTH) return undefined
  const bytes = Buffer.from(token, 'base64url')
  if (bytes.length < HEADER_BYTES) return undefined
  const count = bytes.readUInt16BE(11)
  const scopeByte = bytes.readUInt8(13)
  const scopeLength = scopeByte === NULL_SCOPE ? 0 : scopeByte
  if (scopeLength > MAX_SCOPE_LENGTH) return undefined
  const idsAt = HEADER_BYTES + packedScopeBytes(scopeLength)
  const scoresAt = idsAt + count * 16
  if (bytes.length !== idsAt + count * ENTRY_BYTES) return undefined
  const scope = bytes.toString('base64url', HEADER_BYTES, idsAt).slice(0, scopeLength)
  return {
    v: 2,
    ids: Array.from({ length: count }, (_, i) => uuidAt(bytes, idsAt + i * 16)),
    scores: Array.from({ length: count }, (_, i) => bytes.readDoubleBE(scoresAt + i * 8)),
    off: bytes.readUInt16BE(9),
    fp: bytes.toString('hex', 1, 9),
    ...(scopeByte === 0 ? {} : { policyScope: scopeByte === NULL_SCOPE ? null : scope }),
  }
}
