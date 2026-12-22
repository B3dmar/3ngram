// SPDX-License-Identifier: Apache-2.0
// Zero-JVM drift check for packages/db/src/MemoryLockOrder.model/MemoryLockOrder.tla.
// Every `\* src: <file>: <exact TS snippet>` annotation must stay anchored to an
// executable (non-comment) line in the owning packages/db/src/*.ts file.

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC_DIR = resolve(HERE, '../src')
const MODEL_PATH = resolve(SRC_DIR, 'MemoryLockOrder.model/MemoryLockOrder.tla')

interface Anchor {
  lineNumber: number
  file: string
  snippet: string
}

function extractAnchors(tlaSource: string): Anchor[] {
  const anchors: Anchor[] = []
  const lines = tlaSource.split('\n')
  for (const [index, line] of lines.entries()) {
    const match = line.match(/^\\?\*\s*src:\s*([^:\s]+\.ts):\s*(.+)$/)
    if (match?.[1] && match[2]) {
      anchors.push({
        lineNumber: index + 1,
        file: match[1].trim(),
        snippet: match[2].trim(),
      })
    }
  }
  return anchors
}

function isCommentLine(trimmedLine: string): boolean {
  return (
    trimmedLine.startsWith('//') ||
    trimmedLine.startsWith('/*') ||
    trimmedLine.startsWith('*') ||
    trimmedLine.startsWith('*/')
  )
}

describe('MemoryLockOrder.tla src anchors', () => {
  it('has >= 6 anchors and every snippet matches a non-comment TS line verbatim', () => {
    const modelSource = readFileSync(MODEL_PATH, 'utf8')
    const anchors = extractAnchors(modelSource)

    expect(anchors.length).toBeGreaterThanOrEqual(6)

    for (const anchor of anchors) {
      const tsPath = resolve(SRC_DIR, anchor.file)
      const tsLines = readFileSync(tsPath, 'utf8').split('\n')
      const matched = tsLines.some((line) => {
        const trimmed = line.trim()
        return !isCommentLine(trimmed) && line.includes(anchor.snippet)
      })
      expect(
        matched,
        `MemoryLockOrder.tla:${anchor.lineNumber} anchor not found on an executable line in ${anchor.file}: ${anchor.snippet}`,
      ).toBe(true)
    }
  })
})
