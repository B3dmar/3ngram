#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// 1-to-1 `// TRUSTED:` / `-- TRUSTED:` escape-hatch boundary gate (issue #780).
//
// Complements scripts/check-db-access.sh and no-raw-db.grit:
// - Every non-test TS/ESM DB escape hatch (getAdminDb(), ownerPool,
//   new [pg.]Pool(), new [pg.]Client()) must be bound 1-to-1 to an
//   immediately preceding `// TRUSTED: <rationale>` comment (>= 10 chars).
// - Every SQL escape hatch (SECURITY DEFINER, DISABLE ROW LEVEL SECURITY,
//   NO FORCE ROW LEVEL SECURITY, BYPASSRLS — never NOBYPASSRLS) outside frozen
//   historical migrations 0000..0060 must be bound 1-to-1 to a preceding
//   `-- TRUSTED: <rationale>` comment (>= 10 chars) in the contiguous comment
//   block immediately above the statement.
// - Every `// TRUSTED:` or `-- TRUSTED:` comment must bind 1-to-1 to an actual
//   escape hatch; orphaned or empty/short rationales fail closed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MIN_RATIONALE_LENGTH = 10
const MAX_TS_LOOKAHEAD_LINES = 3

const TS_TRUSTED_RE = /^\s*\/\/\s*TRUSTED:(.*)$/
const SQL_TRUSTED_RE = /^\s*--\s*TRUSTED:(.*)$/
const TS_ESCAPE_HATCH_RE = /\b(?:getAdminDb\s*\(|ownerPool\b|new\s+(?:pg\.)?(?:Pool|Client)\s*\()/g
const SQL_ESCAPE_HATCH_RE =
  /\bSECURITY\s+DEFINER\b|\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b|\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b|(?<![A-Za-z_])BYPASSRLS\b/i
const HISTORICAL_MIGRATION_RE = /^packages\/db\/migrations\/00(0[0-9]|[1-5][0-9]|60)_[^/]+\.sql$/

const CONTINUATION_KEYWORDS = new Set([
  'await',
  'new',
  'typeof',
  'void',
  'delete',
  'else',
  'in',
  'of',
  'yield',
  'export',
  'default',
  'const',
  'let',
  'var',
])

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'else',
  'do',
  'await',
  'yield',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'new',
  'export',
  'default',
])

export function isHistoricalMigration(filePath) {
  return HISTORICAL_MIGRATION_RE.test(filePath.replaceAll('\\', '/'))
}

export function isExcludedTsFile(filePath) {
  const normalized = filePath.replaceAll('\\', '/')
  return (
    normalized === 'scripts/check-trusted-boundaries.mjs' ||
    /(^|\/)test\//.test(normalized) ||
    /\.test\.[^/]+$/.test(normalized)
  )
}

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r'
}

/**
 * Strip TS/JS comments (replacing with spaces) and string/template/regex
 * contents (keeping outer delimiters so non-comment lines never appear blank),
 * preserving exact newline positions for 1-based line mapping.
 */
function lexTsSource(source) {
  const out = []
  const lineComments = new Map()
  const stack = [{ kind: 'normal', braceDepth: 0 }]
  let line = 1
  let lineHasNonWhitespaceBeforeComment = false
  let canStartRegex = true

  const top = () => stack[stack.length - 1]

  const pushChar = (ch) => {
    out.push(ch)
    if (ch === '\n') {
      line += 1
      lineHasNonWhitespaceBeforeComment = false
    }
  }

  const readQuote = (quoteChar, startIdx) => {
    pushChar(quoteChar)
    let i = startIdx + 1
    while (i < source.length) {
      const ch = source[i]
      if (ch === '\\') {
        pushChar(' ')
        if (i + 1 < source.length) {
          pushChar(source[i + 1] === '\n' ? '\n' : ' ')
          i += 2
          continue
        }
        i += 1
        continue
      }
      if (ch === quoteChar) {
        pushChar(quoteChar)
        return i + 1
      }
      if (ch === '\n') {
        pushChar('\n')
        return i + 1
      }
      pushChar(' ')
      i += 1
    }
    return i
  }

  const readRegex = (startIdx) => {
    pushChar('/')
    let i = startIdx + 1
    let inClass = false
    while (i < source.length) {
      const ch = source[i]
      if (ch === '\\') {
        pushChar(' ')
        if (i + 1 < source.length) {
          pushChar(source[i + 1] === '\n' ? '\n' : ' ')
          i += 2
          continue
        }
        i += 1
        continue
      }
      if (ch === '[') {
        inClass = true
        pushChar(' ')
        i += 1
        continue
      }
      if (ch === ']') {
        inClass = false
        pushChar(' ')
        i += 1
        continue
      }
      if (ch === '/' && !inClass) {
        pushChar('/')
        i += 1
        while (i < source.length && isIdentPart(source[i])) {
          pushChar(source[i])
          i += 1
        }
        return i
      }
      if (ch === '\n') {
        pushChar('\n')
        return i + 1
      }
      pushChar(' ')
      i += 1
    }
    return i
  }

  let i = 0
  while (i < source.length) {
    const mode = top()
    if (mode.kind === 'template') {
      const ch = source[i]
      if (ch === '\\') {
        pushChar(' ')
        if (i + 1 < source.length) {
          pushChar(source[i + 1] === '\n' ? '\n' : ' ')
          i += 2
          continue
        }
        i += 1
        continue
      }
      if (ch === '`') {
        pushChar('`')
        stack.pop()
        canStartRegex = false
        i += 1
        continue
      }
      if (ch === '$' && source[i + 1] === '{') {
        pushChar(' ')
        pushChar('{')
        stack.push({ kind: 'template_expr', braceDepth: 1 })
        canStartRegex = true
        i += 2
        continue
      }
      pushChar(ch === '\n' ? '\n' : ' ')
      i += 1
      continue
    }

    const ch = source[i]
    const next = source[i + 1]

    if (ch === '\n') {
      pushChar('\n')
      i += 1
      continue
    }
    if (isSpace(ch)) {
      pushChar(ch)
      i += 1
      continue
    }

    if (ch === '/' && next === '/') {
      const commentLine = line
      const standalone = !lineHasNonWhitespaceBeforeComment
      let end = i + 2
      while (end < source.length && source[end] !== '\n') {
        end += 1
      }
      if (standalone) {
        lineComments.set(commentLine, source.slice(i, end))
      }
      for (let k = i; k < end; k += 1) {
        pushChar(' ')
      }
      i = end
      continue
    }

    if (ch === '/' && next === '*') {
      pushChar(' ')
      pushChar(' ')
      i += 2
      while (i < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          pushChar(' ')
          pushChar(' ')
          i += 2
          break
        }
        pushChar(source[i] === '\n' ? '\n' : ' ')
        i += 1
      }
      continue
    }

    lineHasNonWhitespaceBeforeComment = true

    if (ch === "'" || ch === '"') {
      i = readQuote(ch, i)
      canStartRegex = false
      continue
    }

    if (ch === '`') {
      pushChar('`')
      stack.push({ kind: 'template', braceDepth: 0 })
      i += 1
      continue
    }

    if (ch === '/' && canStartRegex) {
      i = readRegex(i)
      canStartRegex = false
      continue
    }

    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < source.length && isIdentPart(source[end])) {
        end += 1
      }
      const word = source.slice(i, end)
      for (const c of word) pushChar(c)
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word)
      i = end
      continue
    }

    if (ch >= '0' && ch <= '9') {
      let end = i + 1
      while (end < source.length && (isIdentPart(source[end]) || source[end] === '.')) {
        end += 1
      }
      for (let k = i; k < end; k += 1) pushChar(source[k])
      canStartRegex = false
      i = end
      continue
    }

    if (mode.kind === 'template_expr') {
      if (ch === '{') {
        mode.braceDepth += 1
      } else if (ch === '}') {
        mode.braceDepth -= 1
        if (mode.braceDepth === 0) {
          pushChar('}')
          stack.pop()
          i += 1
          continue
        }
      }
    }

    pushChar(ch)
    if (ch === ')' || ch === ']' || ch === '}') {
      canStartRegex = false
    } else if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      pushChar(next)
      canStartRegex = false
      i += 2
      continue
    } else {
      canStartRegex = true
    }
    i += 1
  }

  return { sanitized: out.join(''), lineComments }
}

function endsStatementWithoutChaining(sanitizedLines, rawLines, lineIdx) {
  const cur = sanitizedLines[lineIdx].trim()
  if (cur === '' || cur.endsWith(';')) return true

  // Explicit trailing continuation operator or open delimiter.
  if (!cur.endsWith('++') && !cur.endsWith('--') && /(?:[([{,=?:.+\-*/%&|^~!<>]|=>)$/.test(cur)) {
    return false
  }

  const lastWordMatch = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cur)
  if (lastWordMatch && CONTINUATION_KEYWORDS.has(lastWordMatch[1])) {
    return false
  }

  // Peek at the next non-comment code line without crossing a blank line.
  for (let nextIdx = lineIdx + 1; nextIdx < sanitizedLines.length; nextIdx += 1) {
    if (rawLines[nextIdx].trim() === '') return true
    const nextTrimmed = sanitizedLines[nextIdx].trim()
    if (nextTrimmed === '') continue
    return !/^(?:\?\.|\.|[)\]},?:]|&&|\|\||\?\?|=>|===|!==|==|!=|<=|>=)/.test(nextTrimmed)
  }
  return true
}

function computeLineStarts(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1)
  }
  return starts
}

function lineForOffset(lineStarts, offset) {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lineStarts[mid] <= offset) {
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return hi + 1
}

export function scanTsSource(filePath, source) {
  const findings = []
  const rawLines = source.split('\n')
  const { sanitized, lineComments } = lexTsSource(source)
  const sanitizedLines = sanitized.split('\n')
  const lineStarts = computeLineStarts(sanitized)

  const matches = []
  TS_ESCAPE_HATCH_RE.lastIndex = 0
  for (const m of sanitized.matchAll(TS_ESCAPE_HATCH_RE)) {
    matches.push({
      line: lineForOffset(lineStarts, m.index),
      token: m[0].trim().replace(/\s+/g, ' '),
      matched: false,
    })
  }

  const trustedLines = []
  for (const [line, commentText] of lineComments.entries()) {
    const m = TS_TRUSTED_RE.exec(commentText)
    if (m) {
      trustedLines.push({ line, rationale: m[1].trim() })
    }
  }
  trustedLines.sort((a, b) => a.line - b.line)

  for (const entry of trustedLines) {
    if (entry.rationale.length < MIN_RATIONALE_LENGTH) {
      findings.push({
        kind: 'INVALID_RATIONALE',
        file: filePath,
        line: entry.line,
        detail: `// TRUSTED: rationale must be at least ${MIN_RATIONALE_LENGTH} non-whitespace characters`,
      })
      continue
    }

    // Walk contiguous non-TRUSTED comment lines immediately following // TRUSTED: (no blank lines).
    let idx = entry.line // 0-based index of the next line (entry.line is 1-based)
    while (idx < rawLines.length) {
      if (rawLines[idx].trim() === '') {
        idx = rawLines.length
        break
      }
      if (sanitizedLines[idx].trim() === '') {
        const nextLineComment = lineComments.get(idx + 1)
        if (nextLineComment !== undefined && TS_TRUSTED_RE.test(nextLineComment)) {
          idx = rawLines.length
          break
        }
        idx += 1
        continue
      }
      break
    }

    let bound = false
    let codeLinesSeen = 0
    while (idx < rawLines.length && codeLinesSeen < MAX_TS_LOOKAHEAD_LINES) {
      if (rawLines[idx].trim() === '') break
      if (sanitizedLines[idx].trim() === '') {
        const nextLineComment = lineComments.get(idx + 1)
        if (nextLineComment !== undefined && TS_TRUSTED_RE.test(nextLineComment)) break
        idx += 1
        continue
      }

      codeLinesSeen += 1
      const currentLine = idx + 1
      const target = matches.find((m) => !m.matched && m.line === currentLine)
      if (target) {
        target.matched = true
        bound = true
        break
      }

      if (endsStatementWithoutChaining(sanitizedLines, rawLines, idx)) {
        break
      }
      idx += 1
    }

    if (!bound) {
      findings.push({
        kind: 'ORPHAN_TRUSTED',
        file: filePath,
        line: entry.line,
        detail: `ORPHAN // TRUSTED: does not bind 1-to-1 to an escape hatch within ${MAX_TS_LOOKAHEAD_LINES} code lines`,
      })
    }
  }

  for (const m of matches) {
    if (!m.matched) {
      findings.push({
        kind: 'UNANNOTATED_ESCAPE_HATCH',
        file: filePath,
        line: m.line,
        detail: `UNANNOTATED ESCAPE HATCH '${m.token}' requires a preceding // TRUSTED: <rationale> comment`,
      })
    }
  }

  return findings
}

function matchDollarTag(source, idx) {
  if (source[idx] !== '$') return null
  const slice = source.slice(idx)
  const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(slice)
  return m ? m[0] : null
}

/**
 * Strip SQL comments and `'...'` string literals inside a dollar-quoted body
 * while preserving `$$`/`$tag$` boundaries and statement-internal SQL keywords.
 */
function stripSqlCommentsAndStringsInsideDollar(body) {
  const out = []
  let i = 0
  while (i < body.length) {
    const ch = body[i]
    const next = body[i + 1]
    if (ch === '-' && next === '-') {
      while (i < body.length && body[i] !== '\n') {
        out.push(' ')
        i += 1
      }
      continue
    }
    if (ch === '/' && next === '*') {
      let depth = 1
      out.push(' ', ' ')
      i += 2
      while (i < body.length && depth > 0) {
        if (body[i] === '/' && body[i + 1] === '*') {
          depth += 1
          out.push(' ', ' ')
          i += 2
        } else if (body[i] === '*' && body[i + 1] === '/') {
          depth -= 1
          out.push(' ', ' ')
          i += 2
        } else {
          out.push(body[i] === '\n' ? '\n' : ' ')
          i += 1
        }
      }
      continue
    }
    if (ch === "'") {
      out.push("'")
      i += 1
      while (i < body.length) {
        if (body[i] === "'" && body[i + 1] === "'") {
          out.push(' ', ' ')
          i += 2
        } else if (body[i] === "'") {
          out.push("'")
          i += 1
          break
        } else {
          out.push(body[i] === '\n' ? '\n' : ' ')
          i += 1
        }
      }
      continue
    }
    out.push(ch)
    i += 1
  }
  return out.join('')
}

/**
 * Parse SQL into top-level statements (respecting dollar-quoted bodies, strings,
 * and nested block comments) and track standalone `--` comments and lines that
 * contain non-comment tokens.
 */
function parseSql(source) {
  const rawLines = source.split('\n')
  const standaloneComments = new Map()
  const nonCommentTokenLines = new Set()
  const statements = []

  let line = 1
  let lineHasCodeBeforeComment = false
  let stmtFirstTokenLine = null
  let stmtChunks = []

  const pushStmtText = (text) => {
    if (stmtFirstTokenLine === null) stmtFirstTokenLine = line
    stmtChunks.push(text)
    nonCommentTokenLines.add(line)
    lineHasCodeBeforeComment = true
  }

  const flushStatement = () => {
    if (stmtFirstTokenLine !== null) {
      const scannableText = stmtChunks.join('')
      if (scannableText.trim() !== '') {
        statements.push({
          firstTokenLine: stmtFirstTokenLine,
          scannableText,
        })
      }
    }
    stmtFirstTokenLine = null
    stmtChunks = []
  }

  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === '\n') {
      if (stmtFirstTokenLine !== null) stmtChunks.push('\n')
      line += 1
      lineHasCodeBeforeComment = false
      i += 1
      continue
    }

    if (isSpace(ch)) {
      if (stmtFirstTokenLine !== null) stmtChunks.push(ch)
      i += 1
      continue
    }

    if (ch === '-' && next === '-') {
      const commentLine = line
      const standalone = !lineHasCodeBeforeComment
      let end = i + 2
      while (end < source.length && source[end] !== '\n') end += 1
      if (standalone) {
        standaloneComments.set(commentLine, source.slice(i, end))
      }
      if (stmtFirstTokenLine !== null) {
        stmtChunks.push(' '.repeat(end - i))
      }
      i = end
      continue
    }

    if (ch === '/' && next === '*') {
      let depth = 1
      i += 2
      if (stmtFirstTokenLine !== null) stmtChunks.push('  ')
      while (i < source.length && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1
          if (stmtFirstTokenLine !== null) stmtChunks.push('  ')
          i += 2
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1
          if (stmtFirstTokenLine !== null) stmtChunks.push('  ')
          i += 2
        } else {
          const c = source[i]
          if (stmtFirstTokenLine !== null) stmtChunks.push(c === '\n' ? '\n' : ' ')
          if (c === '\n') {
            line += 1
            lineHasCodeBeforeComment = false
          }
          i += 1
        }
      }
      continue
    }

    if (ch === "'") {
      if (stmtFirstTokenLine === null) stmtFirstTokenLine = line
      nonCommentTokenLines.add(line)
      lineHasCodeBeforeComment = true
      stmtChunks.push("'")
      i += 1
      while (i < source.length) {
        if (source[i] === "'" && source[i + 1] === "'") {
          stmtChunks.push('  ')
          i += 2
        } else if (source[i] === "'") {
          stmtChunks.push("'")
          i += 1
          break
        } else {
          const c = source[i]
          stmtChunks.push(c === '\n' ? '\n' : ' ')
          if (c === '\n') {
            line += 1
            nonCommentTokenLines.add(line)
          }
          i += 1
        }
      }
      continue
    }

    if (ch === '"') {
      if (stmtFirstTokenLine === null) stmtFirstTokenLine = line
      nonCommentTokenLines.add(line)
      lineHasCodeBeforeComment = true
      stmtChunks.push('"')
      i += 1
      while (i < source.length) {
        if (source[i] === '"' && source[i + 1] === '"') {
          stmtChunks.push('  ')
          i += 2
        } else if (source[i] === '"') {
          stmtChunks.push('"')
          i += 1
          break
        } else {
          const c = source[i]
          stmtChunks.push(c === '\n' ? '\n' : ' ')
          if (c === '\n') {
            line += 1
            nonCommentTokenLines.add(line)
          }
          i += 1
        }
      }
      continue
    }

    const tag = matchDollarTag(source, i)
    if (tag !== null) {
      if (stmtFirstTokenLine === null) stmtFirstTokenLine = line
      nonCommentTokenLines.add(line)
      lineHasCodeBeforeComment = true
      const bodyStart = i + tag.length
      const closeIdx = source.indexOf(tag, bodyStart)
      const bodyEnd = closeIdx === -1 ? source.length : closeIdx
      const rawBody = source.slice(bodyStart, bodyEnd)
      // Record any `-- TRUSTED:` inside a dollar-quoted body so it is still audited (and flagged as orphan).
      const bodyLines = rawBody.split('\n')
      for (let b = 0; b < bodyLines.length; b += 1) {
        const currentLine = line + b
        nonCommentTokenLines.add(currentLine)
        const trimmed = bodyLines[b].trimStart()
        if (SQL_TRUSTED_RE.test(trimmed)) {
          standaloneComments.set(currentLine, trimmed)
        }
      }
      for (const c of rawBody) {
        if (c === '\n') line += 1
      }
      stmtChunks.push(' ', stripSqlCommentsAndStringsInsideDollar(rawBody), ' ')
      i = closeIdx === -1 ? source.length : closeIdx + tag.length
      continue
    }

    if (ch === ';') {
      nonCommentTokenLines.add(line)
      lineHasCodeBeforeComment = true
      flushStatement()
      i += 1
      continue
    }

    pushStmtText(ch)
    i += 1
  }

  flushStatement()

  return { rawLines, standaloneComments, nonCommentTokenLines, statements }
}

export function scanSqlSource(filePath, source) {
  const findings = []
  const exemptUnannotated = isHistoricalMigration(filePath)
  const { rawLines, standaloneComments, nonCommentTokenLines, statements } = parseSql(source)

  // Map 1-based comment line -> trusted entry.
  const trustedByLine = new Map()
  for (const [line, text] of standaloneComments.entries()) {
    const m = SQL_TRUSTED_RE.exec(text)
    if (m) {
      trustedByLine.set(line, { line, rationale: m[1].trim(), bound: false })
    }
  }

  for (const stmt of statements) {
    const hasEscapeHatch = SQL_ESCAPE_HATCH_RE.test(stmt.scannableText)

    // Walk backwards across the contiguous comment block immediately above stmt.firstTokenLine.
    const contiguousTrusted = []
    for (let l = stmt.firstTokenLine - 1; l >= 1; l -= 1) {
      if (rawLines[l - 1].trim() === '') break
      if (nonCommentTokenLines.has(l)) break
      const t = trustedByLine.get(l)
      if (t) contiguousTrusted.push(t)
    }
    contiguousTrusted.reverse()

    let validAnnotationBound = false
    for (const t of contiguousTrusted) {
      if (t.rationale.length < MIN_RATIONALE_LENGTH) {
        findings.push({
          kind: 'INVALID_RATIONALE',
          file: filePath,
          line: t.line,
          detail: `-- TRUSTED: rationale must be at least ${MIN_RATIONALE_LENGTH} non-whitespace characters`,
        })
        t.bound = true
        continue
      }
      if (hasEscapeHatch && !validAnnotationBound) {
        t.bound = true
        validAnnotationBound = true
      }
    }

    if (hasEscapeHatch && !validAnnotationBound && !exemptUnannotated) {
      const m = SQL_ESCAPE_HATCH_RE.exec(stmt.scannableText)
      const token = m ? m[0].replace(/\s+/g, ' ').toUpperCase() : 'SQL ESCAPE HATCH'
      findings.push({
        kind: 'UNANNOTATED_SQL_ESCAPE_HATCH',
        file: filePath,
        line: stmt.firstTokenLine,
        detail: `UNANNOTATED SQL ESCAPE HATCH '${token}' requires a preceding -- TRUSTED: <rationale> comment`,
      })
    }
  }

  for (const t of trustedByLine.values()) {
    if (t.bound) continue
    if (t.rationale.length < MIN_RATIONALE_LENGTH) {
      findings.push({
        kind: 'INVALID_RATIONALE',
        file: filePath,
        line: t.line,
        detail: `-- TRUSTED: rationale must be at least ${MIN_RATIONALE_LENGTH} non-whitespace characters`,
      })
    } else {
      findings.push({
        kind: 'ORPHAN_TRUSTED',
        file: filePath,
        line: t.line,
        detail:
          'ORPHAN -- TRUSTED: must sit in the contiguous comment block above a SQL escape hatch (1-to-1)',
      })
    }
  }

  return findings
}

function listTrackedFiles(rootDir, pathspecs) {
  const stdout = execFileSync('git', ['ls-files', '-z', ...pathspecs], {
    cwd: rootDir,
    encoding: 'utf8',
  })
  return stdout.split('\0').filter((p) => p.length > 0)
}

export function scanRepository(rootDir) {
  const tsFiles = listTrackedFiles(rootDir, [
    'apps/**/*.ts',
    'apps/**/*.tsx',
    'apps/**/*.mjs',
    'packages/**/*.ts',
    'packages/**/*.tsx',
    'packages/**/*.mjs',
    'scripts/**/*.ts',
    'scripts/**/*.mjs',
  ]).filter((file) => !isExcludedTsFile(file))

  const sqlFiles = listTrackedFiles(rootDir, [
    'packages/db/migrations/*.sql',
    'packages/db/provision-roles.sql',
    'scripts/*.sql',
  ])

  const findings = []
  for (const file of tsFiles) {
    const content = readFileSync(join(rootDir, file), 'utf8')
    findings.push(...scanTsSource(file, content))
  }
  for (const file of sqlFiles) {
    const content = readFileSync(join(rootDir, file), 'utf8')
    findings.push(...scanSqlSource(file, content))
  }
  return { findings, tsCount: tsFiles.length, sqlCount: sqlFiles.length }
}

function selfTest() {
  // 1. Positive TS cases
  assert.deepEqual(
    scanTsSource(
      'packages/db/src/a.ts',
      [
        '// TRUSTED: pre-tenant lookup via SECURITY DEFINER resolver',
        'const r = await getAdminDb().execute(sql`SELECT 1`)',
      ].join('\n'),
    ),
    [],
  )
  assert.deepEqual(
    scanTsSource(
      'packages/db/src/b.ts',
      [
        '// TRUSTED: pre-tenant user insert on system users table',
        'const [row] =',
        '  await getAdminDb()',
        '    .insert(users)',
      ].join('\n'),
    ),
    [],
  )
  assert.deepEqual(
    scanTsSource(
      'packages/db/src/c.ts',
      [
        '// TRUSTED: runtime pool encapsulated in client.ts',
        'const pool = new pg.Pool({ connectionString: url })',
      ].join('\n'),
    ),
    [],
  )
  assert.deepEqual(
    scanTsSource(
      'packages/db/src/d.ts',
      [
        '// TRUSTED: owner connection used strictly for DDL migrations',
        'await ownerPool.query(sql)',
      ].join('\n'),
    ),
    [],
  )
  // Comments and string literals must not trigger false positives.
  assert.deepEqual(
    scanTsSource(
      'packages/db/src/comments.ts',
      [
        '// Never call getAdminDb() or ownerPool or new pg.Pool() here',
        '/* getAdminDb() // TRUSTED: ignored inside block comment */',
        'const msg = "getAdminDb() ownerPool new pg.Pool() // TRUSTED: fake"',
        ['const tpl = `ownerPool $', '{withTenant(id, fn)}`'].join(''),
      ].join('\n'),
    ),
    [],
  )

  // 2. Positive SQL cases
  assert.deepEqual(
    scanSqlSource(
      'packages/db/migrations/0061_new.sql',
      [
        '-- TRUSTED: pre-tenant resolver with pinned search_path and PUBLIC EXECUTE revoked',
        'CREATE FUNCTION f() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$',
        'BEGIN',
        '  RETURN 1;',
        'END;',
        '$$;',
      ].join('\n'),
    ),
    [],
  )
  assert.deepEqual(
    scanSqlSource(
      'packages/db/provision-roles.sql',
      ['CREATE ROLE app_user LOGIN NOBYPASSRLS;', 'ALTER ROLE app_user NOBYPASSRLS;'].join('\n'),
    ),
    [],
  )
  assert.deepEqual(
    scanSqlSource(
      'packages/db/migrations/0058_account_grants.sql',
      'CREATE FUNCTION legacy() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1; $$;',
    ),
    [],
  )

  // 3. Refuted TS twins
  const unannotatedGetAdmin = scanTsSource('a.ts', 'const x = getAdminDb()\n')
  assert.equal(unannotatedGetAdmin.length, 1)
  assert.equal(unannotatedGetAdmin[0].kind, 'UNANNOTATED_ESCAPE_HATCH')

  const unannotatedOwnerPool = scanTsSource('a.ts', 'await ownerPool.query("SELECT 1")\n')
  assert.equal(unannotatedOwnerPool.length, 1)
  assert.equal(unannotatedOwnerPool[0].kind, 'UNANNOTATED_ESCAPE_HATCH')

  const emptyTrusted = scanTsSource('a.ts', '// TRUSTED:   \nconst x = getAdminDb()\n')
  assert.ok(emptyTrusted.some((f) => f.kind === 'INVALID_RATIONALE'))

  const shortTrusted = scanTsSource('a.ts', '// TRUSTED: ok\nconst x = getAdminDb()\n')
  assert.ok(shortTrusted.some((f) => f.kind === 'INVALID_RATIONALE'))

  const orphanTs = scanTsSource(
    'a.ts',
    ['// TRUSTED: stale rationale above safe withTenant call', 'await withTenant(userId, fn)'].join(
      '\n',
    ),
  )
  assert.equal(orphanTs.length, 1)
  assert.equal(orphanTs[0].kind, 'ORPHAN_TRUSTED')

  const blankLineTs = scanTsSource(
    'a.ts',
    ['// TRUSTED: rationale separated by blank line', '', 'const x = getAdminDb()'].join('\n'),
  )
  assert.equal(blankLineTs.length, 2)
  assert.ok(blankLineTs.some((f) => f.kind === 'ORPHAN_TRUSTED'))
  assert.ok(blankLineTs.some((f) => f.kind === 'UNANNOTATED_ESCAPE_HATCH'))

  const sharedTrusted = scanTsSource(
    'a.ts',
    [
      '// TRUSTED: rationale covers only the first call',
      'const a = getAdminDb()',
      'const b = getAdminDb()',
    ].join('\n'),
  )
  assert.equal(sharedTrusted.length, 1)
  assert.equal(sharedTrusted[0].kind, 'UNANNOTATED_ESCAPE_HATCH')
  assert.equal(sharedTrusted[0].line, 3)

  // 4. Refuted SQL twins
  const unannotatedSql = scanSqlSource(
    'packages/db/migrations/0061_new.sql',
    'CREATE FUNCTION f() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1; $$;',
  )
  assert.equal(unannotatedSql.length, 1)
  assert.equal(unannotatedSql[0].kind, 'UNANNOTATED_SQL_ESCAPE_HATCH')

  const orphanSql = scanSqlSource(
    'packages/db/migrations/0061_new.sql',
    ['-- TRUSTED: stale rationale above non-escape-hatch index', 'CREATE INDEX idx ON t (c);'].join(
      '\n',
    ),
  )
  assert.equal(orphanSql.length, 1)
  assert.equal(orphanSql[0].kind, 'ORPHAN_TRUSTED')

  const bypassRlsSql = scanSqlSource(
    'packages/db/provision-roles.sql',
    'CREATE ROLE bad_actor BYPASSRLS;',
  )
  assert.equal(bypassRlsSql.length, 1)
  assert.equal(bypassRlsSql[0].kind, 'UNANNOTATED_SQL_ESCAPE_HATCH')

  // 5. Temp-dir git repository end-to-end check (exclusion rules + git ls-files).
  const tmpRepo = mkdtempSync(join(tmpdir(), 'trusted-boundary-test-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmpRepo })
    mkdirSync(join(tmpRepo, 'packages/db/src/test'), { recursive: true })
    mkdirSync(join(tmpRepo, 'packages/db/migrations'), { recursive: true })
    writeFileSync(
      join(tmpRepo, 'packages/db/src/ok.ts'),
      '// TRUSTED: pre-tenant lookup on system users table\ngetAdminDb()\n',
    )
    // Test files under test/ and *.test.ts must be excluded.
    writeFileSync(join(tmpRepo, 'packages/db/src/test/helper.ts'), 'ownerPool.query("SELECT 1")\n')
    writeFileSync(join(tmpRepo, 'packages/db/src/foo.test.ts'), 'getAdminDb()\n')
    writeFileSync(
      join(tmpRepo, 'packages/db/migrations/0058_old.sql'),
      'CREATE FUNCTION f() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1; $$;',
    )
    writeFileSync(
      join(tmpRepo, 'packages/db/migrations/0061_new.sql'),
      '-- TRUSTED: intentional bypass for migration backfill\nALTER TABLE t NO FORCE ROW LEVEL SECURITY;\n',
    )
    execFileSync('git', ['add', '.'], { cwd: tmpRepo })
    const clean = scanRepository(tmpRepo)
    assert.deepEqual(clean.findings, [])

    writeFileSync(join(tmpRepo, 'packages/db/src/bad.ts'), 'new pg.Client({})\n')
    execFileSync('git', ['add', 'packages/db/src/bad.ts'], { cwd: tmpRepo })
    const dirty = scanRepository(tmpRepo)
    assert.equal(dirty.findings.length, 1)
    assert.equal(dirty.findings[0].file, 'packages/db/src/bad.ts')
    assert.equal(dirty.findings[0].kind, 'UNANNOTATED_ESCAPE_HATCH')
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true })
  }

  process.stdout.write('trusted-boundaries self-test: OK\n')
}

function main() {
  if (process.argv.includes('--self-test')) {
    selfTest()
    return
  }

  const rootDir = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim()
  const { findings, tsCount, sqlCount } = scanRepository(rootDir)

  if (findings.length > 0) {
    process.stderr.write(`ERROR: trusted-boundary gate found ${findings.length} violation(s):\n`)
    for (const f of findings) {
      process.stderr.write(`  ${f.file}:${f.line} [${f.kind}] ${f.detail}\n`)
    }
    process.exitCode = 1
    return
  }

  process.stdout.write(`trusted-boundaries: OK (${tsCount} TS/MJS files, ${sqlCount} SQL files)\n`)
}

main()
