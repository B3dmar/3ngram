#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// 1-to-1 `// TRUSTED:` / `-- TRUSTED:` escape-hatch boundary gate (issue #780).
//
// Complements scripts/check-db-access.sh and no-raw-db.grit:
// - Every non-test TS/ESM DB escape hatch (getAdminDb(), ownerPool,
//   new [pg.]Pool(), new [pg.]Client()) must be bound 1-to-1 to an
//   immediately preceding `// TRUSTED: <rationale>` comment (>= 10 chars).
// - Every SQL escape hatch (SECURITY DEFINER, DISABLE ROW LEVEL SECURITY,
//   NO FORCE ROW LEVEL SECURITY, BYPASSRLS — never NOBYPASSRLS,
//   SET [LOCAL|SESSION] ROLE, SET [LOCAL|SESSION] SESSION AUTHORIZATION,
//   SUPERUSER — never NOSUPERUSER) outside the SHA-256-pinned frozen historical
//   migrations 0000..0060 must be bound 1-to-1 to a preceding
//   `-- TRUSTED: <rationale>` comment (>= 10 chars).
// - Every `// TRUSTED:` or `-- TRUSTED:` comment must bind 1-to-1 to an actual
//   escape hatch; orphaned or empty/short rationales fail closed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MIN_RATIONALE_LENGTH = 10
const MAX_TS_LOOKAHEAD_LINES = 3

const TS_TRUSTED_RE = /^\s*\/\/\s*TRUSTED:(.*)$/
const SQL_TRUSTED_RE = /^\s*--\s*TRUSTED:(.*)$/
const TS_ESCAPE_HATCH_RE = /\b(?:getAdminDb\s*\(|ownerPool\b|new\s+(?:pg\.)?(?:Pool|Client)\s*\()/g
const SQL_ESCAPE_HATCH_RE =
  /\bSECURITY\s+DEFINER\b|\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b|\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b|(?<![A-Za-z_])BYPASSRLS\b|\bSET\s+(?:LOCAL\s+|SESSION\s+)?ROLE\b|\bSET\s+(?:LOCAL\s+|SESSION\s+)?SESSION\s+AUTHORIZATION\b|(?<![A-Za-z_])SUPERUSER\b/gi

// Immutable SHA-256 baseline of migrations 0000..0060 frozen before #780.
// Modifying any frozen migration or adding a new 0000..0060 file fails closed.
const FROZEN_HISTORICAL_MIGRATION_HASHES = new Map([
  [
    'packages/db/migrations/0000_init.sql',
    '061e5a652c2f1456fe35875c4cf994b7828595b5ec689252bd22d312550847c0',
  ],
  [
    'packages/db/migrations/0001_commitment_fsm_trigger.sql',
    '69c3a2e275e6e1aec4e6d587356e62f7374cba35e162a3fc85e3a40d56607d35',
  ],
  [
    'packages/db/migrations/0002_auth_rls.sql',
    'e1bb80dc7d0ed3335a4101f51c8564fa31f657c3fd3ec1763d435c7f2919541a',
  ],
  [
    'packages/db/migrations/0003_auth_resolvers.sql',
    '9368b85da98f9455afe2240d2f4be580c36a7c926040dd4d4f1ac182db93dae9',
  ],
  [
    'packages/db/migrations/0004_confidential_clients.sql',
    'daf858c649588fb437e36277e398746681a02627195d9e955b43376bcc9e69f3',
  ],
  [
    'packages/db/migrations/0005_client_auth_constraints.sql',
    '174401557c314c881190d532e8e6e1b47cc28e341cdb3953141c073ec7edc219',
  ],
  [
    'packages/db/migrations/0006_memory_fts.sql',
    '9f6ba7e49b01e8810ceb5dfec07cbb297c93431d663dfbefd5bd3edb8f353741',
  ],
  [
    'packages/db/migrations/0007_memory_tags.sql',
    '4ec2cbb26c848a2e1b01f3f1d2127531df311de6eb392e1a0dcd17c7cb6049c5',
  ],
  [
    'packages/db/migrations/0008_memory_hash_unique.sql',
    '373785d6817eaa75068b73edb13bb063025f6b2161e485e17175915dce7fc71a',
  ],
  [
    'packages/db/migrations/0009_event_kind_embed_failed.sql',
    '29ae9a67069e4813bfb56e59802fbfe54d3ae943e8428b32dce7d79e142d64bc',
  ],
  [
    'packages/db/migrations/0010_drop_capture_hook_actor_kind.sql',
    'a04567bcf4a3c1c7710f27c7177bdf9cefc8b1b3d452bd70692d3e8034cca30e',
  ],
  [
    'packages/db/migrations/0011_mighty_meggan.sql',
    '1ad8f9ac6de06169320e90f01bb056d0339891b07a9bcd9bd53d107225fc54c4',
  ],
  [
    'packages/db/migrations/0012_loose_harpoon.sql',
    '26ff3a59e16e16a33d191ad7eb2402bd47e579fb8b99f55b49e644f188a2c8cc',
  ],
  [
    'packages/db/migrations/0013_married_agent_brand.sql',
    'afcfdb1dbb4d06d3a19569bdf64e2ae543c49ee2df3f79a91c45569ddcf8bb1a',
  ],
  [
    'packages/db/migrations/0014_client_has_grants_resolver.sql',
    '27fd20719c336d87749b711e4c4edd6abb4c59d9b2e9a5b584c98fb475aef6e2',
  ],
  [
    'packages/db/migrations/0015_password_reset_tokens.sql',
    '68889d67c9fde4eb604d9144ab2239b94bc384f98e45fc6d2da451bd24e211c8',
  ],
  [
    'packages/db/migrations/0016_password_reset_atomic.sql',
    '9f1b169c147cc7d26217029186a6da9ce4f65917d6dd93ab2d6eabdc989816b9',
  ],
  [
    'packages/db/migrations/0017_luxuriant_thunderball.sql',
    '4ea57870d278e4ebc56b141c41513d3e43143f2564e4c72c868b10a33a572987',
  ],
  [
    'packages/db/migrations/0018_unverified_signup_retry.sql',
    '31c8b0f2d8b2dc4ca485c770930c0efb848dec47ffb02df6a9fccdb8546ccc6e',
  ],
  [
    'packages/db/migrations/0019_signup_client_proof.sql',
    'f6b393dae68d7b84f96717b965ecf0ee3c7dd10f2d97759fde8180d60213154b',
  ],
  [
    'packages/db/migrations/0020_reset_revokes_agent_tokens.sql',
    '4163d667701991230811c8f3fcc450227c697a18a533162a7368aa96b1e6a039',
  ],
  [
    'packages/db/migrations/0021_resend_verification_serialized.sql',
    'abc26dae3f3cb068334aab2d41735a8274738804e1ba65a7455a79c429e0e7cb',
  ],
  [
    'packages/db/migrations/0022_billing_subscriptions.sql',
    '2d7132cc383f27cf9597e798abf896eeb9f190029a5737b579ad56c2fc868bf2',
  ],
  [
    'packages/db/migrations/0023_budget_reservations.sql',
    'f200dae3e6ad9df23baf6598407a7162249c5e001aef39733c9303d6566c3fea',
  ],
  [
    'packages/db/migrations/0024_plan_tier_caps.sql',
    '9660d2b9735454b2592d58453e877b3071274cbb801ae5ac39d13198229fa647',
  ],
  [
    'packages/db/migrations/0025_reset_refuses_tombstoned.sql',
    'c8a5115088427973094ce7b1430a43b5350c8da044ce8c51af0fde8d16b0ae59',
  ],
  [
    'packages/db/migrations/0026_user_profile_attributes.sql',
    'ad2b13aea63463eebc13daee8b55670e13e9e26cf1309737202ff01e33d85c2e',
  ],
  [
    'packages/db/migrations/0027_cimd_clients.sql',
    'e7748f960141a519a6ea6b100c7b1ae1085f230f523bdbc114f9d54731129c03',
  ],
  [
    'packages/db/migrations/0028_force_tenant_rls.sql',
    '9135d343dc0de373cf86c5aa2c0d9fd54e9648ef96509f1ddca7503face3855f',
  ],
  [
    'packages/db/migrations/0029_audit_log_rls.sql',
    '0bd8d7c9c3e03bcdf441c95f92f4f2882c30b014e0aae9bfb79267cf49475d1d',
  ],
  [
    'packages/db/migrations/0030_user_retrieval_policy.sql',
    '886ef2af7cc6bbcbdd1b283d903bf101e760a3fcc516e278732925ad1d23b5b2',
  ],
  [
    'packages/db/migrations/0031_fact_proposals.sql',
    'c3e55f8870c8fb5eade748172f8e0b0f9d17565e18047cd4d43ef5486a32d66f',
  ],
  [
    'packages/db/migrations/0032_agent_sessions.sql',
    'cc35754544cadfd430764de0fbe42b26f4bcdcd6aca1b83ba904c8926e4908c4',
  ],
  [
    'packages/db/migrations/0033_session_closer_index.sql',
    'af78b526930a087370e2f8bd5e1447d789d81144035344f7c9a52d88748ee206',
  ],
  [
    'packages/db/migrations/0034_session_closer_needs_look.sql',
    '9e4cdafe822590bf5724e59eb2504a4050bf23838365967d4561f1a31297b814',
  ],
  [
    'packages/db/migrations/0035_closer_backoff.sql',
    '85988d2c745fd4a0cb7539e83a0330fea741ab61f169ec1507f28098f721c37c',
  ],
  [
    'packages/db/migrations/0036_triage_armed_at.sql',
    '1e50372fe24413cb2298e20e12679f171de62f2e3832963f57a5aab338744ff9',
  ],
  [
    'packages/db/migrations/0037_triage_attempt_log.sql',
    '74d3b9c92fee96810762f817a3af492a6be7fc1e3846c6e6351b1bd207bc0c4b',
  ],
  [
    'packages/db/migrations/0038_memory_edges_target_idx.sql',
    'b3d1b2b15f3909c50c86891572d9ef053b2c78d132482de1ce8f45d4ddb7163c',
  ],
  [
    'packages/db/migrations/0039_user_write_scope_policy.sql',
    '7e8a3327d1fd9b488f1859813578ae06d103269d125839921a7e5fb200f070bd',
  ],
  [
    'packages/db/migrations/0040_commitment_resolution_reason.sql',
    '0047c4c81312c1278367000c4cad9fb705029017260380a1456207b95739e6db',
  ],
  [
    'packages/db/migrations/0041_memory_last_reviewed_at.sql',
    'b151b5667dffd33f77eb054f980fb9c09a4230eb41827c6c8459038510c9ba7b',
  ],
  [
    'packages/db/migrations/0042_rate_limits.sql',
    '9d565c00dc53b87a1297fe8c484f5409045d32f8c1fe2ce70469c440cb496b39',
  ],
  [
    'packages/db/migrations/0043_user_judgment_policy.sql',
    'd7ee50b61ce67fa3e2f32355bffda23d27781ea8355a0e972c468cdf8ccb31c0',
  ],
  [
    'packages/db/migrations/0044_resolution_proposals.sql',
    '295e7a25ac0c54476c346d798806a6e47bd7ac6c88c813a1df248b7ee7c305d5',
  ],
  [
    'packages/db/migrations/0045_retention_proposals.sql',
    '00b7d54252edaa8078a83bc6d468e432e610bd8b2618891911a03f7fee60c21a',
  ],
  [
    'packages/db/migrations/0046_illegal_thunderbolt.sql',
    '46c00137cfc5ff7b9bf3c0538729a472d074e95fdf907e922ba38b923d3a5432',
  ],
  [
    'packages/db/migrations/0047_tough_lockheed.sql',
    '6c12d0ae088e5133375a121a6f7367a900940fed46197b99230a4966640355eb',
  ],
  [
    'packages/db/migrations/0048_breezy_epoch.sql',
    '1c74f306a2e4c01aae958af9d79fbcccbc7382d5673b061c999c2c2b5b1dc72e',
  ],
  [
    'packages/db/migrations/0049_revoke_actor_oauth_tokens.sql',
    '8948864afc15aba70ce2d211060346d1e012b9796f59f5d268cdcc61653d4135',
  ],
  [
    'packages/db/migrations/0050_reset_lock_oauth_tokens_ordered.sql',
    'bba1dae496758db488136b48fa175ee559d5418311fd113b1060f8475015e640',
  ],
  [
    'packages/db/migrations/0051_reset_revokes_actor_grants.sql',
    '3ba6f6bc20bf9a8654d35c413d052b469ac18d3531eb50a893acb0b4d3f95a4b',
  ],
  [
    'packages/db/migrations/0052_login_disabled_at.sql',
    '6b72a550c2b086dbcf378f29012087f4e9dddd1d2c0c30360790752f4c86c529',
  ],
  [
    'packages/db/migrations/0053_signup_retry_refuses_disabled_login.sql',
    '4b41802acbba61adb954157a21f600fde4b8dc6fcc23bd588d752d2977c194b9',
  ],
  [
    'packages/db/migrations/0054_revoke_login_grants.sql',
    '8cb1774de60f3d5c6611f7779f7234a307cd6c444f63c66219f463f7a5c93b26',
  ],
  [
    'packages/db/migrations/0055_oauth_codes_indexes_and_purge.sql',
    'a7815c928e97e9c9ab0f64c574a58e4d5f7850f4dac96ed38d6b2ba176604549',
  ],
  [
    'packages/db/migrations/0056_revoke_login_grants_refuses_null.sql',
    'f3600cdc53efc70873980c53b8f33e5d35d9037c84fff3f12d1e77271936cccb',
  ],
  [
    'packages/db/migrations/0057_gc_locks_client_codes_in_id_order.sql',
    '0930e665cd320b7dcea427650dbd2a59a3bde093a0d7384d93b29f1735dffb85',
  ],
  [
    'packages/db/migrations/0058_account_grants.sql',
    'cdfb89c2892674f34876ba5d3b172590c7f581acfa58e8bb49f6e47bafbb20f1',
  ],
  [
    'packages/db/migrations/0059_done_when_evidence_proposals.sql',
    '6b379e327b7e6bfa208b977de04c0ccd960bdbd0a7936bd0d4410f9e84aedfd3',
  ],
  [
    'packages/db/migrations/0060_clear_session_excerpts.sql',
    '797eb95e549d02fb23b30a3cb2c71e498f1cccd3d4811ee3afd120b2436a7b87',
  ],
])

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

export function isFrozenHistoricalMigration(
  filePath,
  source,
  frozenHashes = FROZEN_HISTORICAL_MIGRATION_HASHES,
) {
  const normalized = filePath.replaceAll('\\', '/')
  const expectedHash = frozenHashes.get(normalized)
  if (expectedHash === undefined) return false
  const actualHash = createHash('sha256').update(source, 'utf8').digest('hex')
  return actualHash === expectedHash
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
 * Strip SQL comments and `'...'` string literals inside a dollar-quoted body,
 * collecting standalone `--` comments and code-bearing lines inside the body.
 */
function sanitizeDollarBody(body, startLine) {
  const out = []
  const bodyComments = new Map()
  const bodyCodeLines = new Set()
  let line = startLine
  let lineHasCode = false
  let i = 0

  while (i < body.length) {
    const ch = body[i]
    const next = body[i + 1]
    if (ch === '\n') {
      out.push('\n')
      line += 1
      lineHasCode = false
      i += 1
      continue
    }
    if (isSpace(ch)) {
      out.push(ch)
      i += 1
      continue
    }
    if (ch === '-' && next === '-') {
      const commentLine = line
      const standalone = !lineHasCode
      let end = i + 2
      while (end < body.length && body[end] !== '\n') {
        end += 1
      }
      if (standalone) {
        bodyComments.set(commentLine, body.slice(i, end))
      }
      for (let k = i; k < end; k += 1) out.push(' ')
      i = end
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
          const c = body[i]
          out.push(c === '\n' ? '\n' : ' ')
          if (c === '\n') {
            line += 1
            lineHasCode = false
          }
          i += 1
        }
      }
      continue
    }
    if (ch === "'") {
      lineHasCode = true
      bodyCodeLines.add(line)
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
          const c = body[i]
          out.push(c === '\n' ? '\n' : ' ')
          if (c === '\n') {
            line += 1
            bodyCodeLines.add(line)
          }
          i += 1
        }
      }
      continue
    }
    lineHasCode = true
    bodyCodeLines.add(line)
    out.push(ch)
    i += 1
  }
  return {
    sanitizedBody: out.join(''),
    bodyComments,
    bodyCodeLines,
  }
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
  let stmtDollarComments = new Map()
  let stmtDollarCodeLines = new Set()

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
          dollarComments: stmtDollarComments,
          dollarCodeLines: stmtDollarCodeLines,
        })
      }
    }
    stmtFirstTokenLine = null
    stmtChunks = []
    stmtDollarComments = new Map()
    stmtDollarCodeLines = new Set()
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
      stmtDollarCodeLines.add(line)
      lineHasCodeBeforeComment = true
      const bodyStart = i + tag.length
      const closeIdx = source.indexOf(tag, bodyStart)
      const bodyEnd = closeIdx === -1 ? source.length : closeIdx
      const rawBody = source.slice(bodyStart, bodyEnd)
      const { sanitizedBody, bodyComments, bodyCodeLines } = sanitizeDollarBody(rawBody, line)
      for (const [cLine, cText] of bodyComments.entries()) {
        stmtDollarComments.set(cLine, cText)
      }
      for (const cLine of bodyCodeLines) {
        stmtDollarCodeLines.add(cLine)
      }
      for (let b = 0; b < rawBody.split('\n').length; b += 1) {
        nonCommentTokenLines.add(line + b)
      }
      for (const c of rawBody) {
        if (c === '\n') line += 1
      }
      nonCommentTokenLines.add(line)
      stmtDollarCodeLines.add(line)
      stmtChunks.push(' ', sanitizedBody, ' ')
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

function collectSqlHatchMatches(stmt) {
  const lineStarts = computeLineStarts(stmt.scannableText)
  const matches = []
  SQL_ESCAPE_HATCH_RE.lastIndex = 0
  for (const m of stmt.scannableText.matchAll(SQL_ESCAPE_HATCH_RE)) {
    matches.push({
      line: stmt.firstTokenLine + lineForOffset(lineStarts, m.index) - 1,
      token: m[0].replace(/\s+/g, ' ').toUpperCase(),
      matched: false,
    })
  }
  return matches
}

export function scanSqlSource(filePath, source, frozenHashes = FROZEN_HISTORICAL_MIGRATION_HASHES) {
  const findings = []
  const exemptUnannotated = isFrozenHistoricalMigration(filePath, source, frozenHashes)
  const { rawLines, standaloneComments, nonCommentTokenLines, statements } = parseSql(source)

  // Map 1-based top-level comment line -> trusted entry.
  const trustedByLine = new Map()
  for (const [line, text] of standaloneComments.entries()) {
    const m = SQL_TRUSTED_RE.exec(text)
    if (m) {
      trustedByLine.set(line, { line, rationale: m[1].trim(), bound: false })
    }
  }

  const allInnerTrusted = []

  for (const stmt of statements) {
    const hatchMatches = collectSqlHatchMatches(stmt)
    const isDoBlock = /^\s*DO(?:\s|$)/i.test(stmt.scannableText)

    // Bind any inner `-- TRUSTED:` comments inside a DO $$ ... $$ block to the
    // inner escape-hatch statement immediately below them (1-to-1).
    const innerTrusted = []
    for (const [cLine, cText] of stmt.dollarComments.entries()) {
      const m = SQL_TRUSTED_RE.exec(cText)
      if (m) {
        innerTrusted.push({ line: cLine, rationale: m[1].trim(), bound: false })
      }
    }
    innerTrusted.sort((a, b) => a.line - b.line)

    if (isDoBlock) {
      for (const entry of innerTrusted) {
        if (entry.rationale.length < MIN_RATIONALE_LENGTH) {
          findings.push({
            kind: 'INVALID_RATIONALE',
            file: filePath,
            line: entry.line,
            detail: `-- TRUSTED: rationale must be at least ${MIN_RATIONALE_LENGTH} non-whitespace characters`,
          })
          entry.bound = true
          continue
        }
        // Walk contiguous comment lines inside the DO body, then up to 3 code lines
        // stopping at `;` or after binding 1 escape hatch.
        let curLine = entry.line + 1
        while (curLine <= rawLines.length) {
          if (rawLines[curLine - 1].trim() === '') {
            curLine = rawLines.length + 1
            break
          }
          if (!stmt.dollarCodeLines.has(curLine)) {
            if (
              stmt.dollarComments.has(curLine) &&
              SQL_TRUSTED_RE.test(stmt.dollarComments.get(curLine))
            ) {
              curLine = rawLines.length + 1
              break
            }
            curLine += 1
            continue
          }
          break
        }
        let codeLinesSeen = 0
        while (curLine <= rawLines.length && codeLinesSeen < MAX_TS_LOOKAHEAD_LINES) {
          if (rawLines[curLine - 1].trim() === '') break
          if (!stmt.dollarCodeLines.has(curLine)) {
            if (
              stmt.dollarComments.has(curLine) &&
              SQL_TRUSTED_RE.test(stmt.dollarComments.get(curLine))
            ) {
              break
            }
            curLine += 1
            continue
          }
          codeLinesSeen += 1
          const target = hatchMatches.find((h) => !h.matched && h.line === curLine)
          if (target) {
            target.matched = true
            entry.bound = true
            break
          }
          // Stop if this line inside DO ends a statement with `;`.
          const rawWithoutLineComment = rawLines[curLine - 1].replace(/--.*$/, '').trim()
          if (rawWithoutLineComment.endsWith(';')) break
          curLine += 1
        }
      }
    }
    allInnerTrusted.push(...innerTrusted)

    // Walk backwards across the contiguous comment block immediately above stmt.firstTokenLine.
    const contiguousTrusted = []
    for (let l = stmt.firstTokenLine - 1; l >= 1; l -= 1) {
      if (rawLines[l - 1].trim() === '') break
      if (nonCommentTokenLines.has(l)) break
      const t = trustedByLine.get(l)
      if (t) contiguousTrusted.push(t)
    }
    contiguousTrusted.reverse()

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
      const nextUnmatched = hatchMatches.find((h) => !h.matched)
      if (nextUnmatched) {
        nextUnmatched.matched = true
        t.bound = true
      }
    }

    if (!exemptUnannotated) {
      for (const h of hatchMatches) {
        if (!h.matched) {
          findings.push({
            kind: 'UNANNOTATED_SQL_ESCAPE_HATCH',
            file: filePath,
            line: h.line,
            detail: `UNANNOTATED SQL ESCAPE HATCH '${h.token}' requires its own preceding -- TRUSTED: <rationale> comment`,
          })
        }
      }
    }
  }

  for (const t of [...trustedByLine.values(), ...allInnerTrusted]) {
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
      [
        'CREATE ROLE app_user LOGIN NOSUPERUSER NOBYPASSRLS;',
        'ALTER ROLE app_user NOSUPERUSER NOBYPASSRLS;',
      ].join('\n'),
    ),
    [],
  )
  // DO block with separate rationales for separate inner RLS escape hatches passes 1-to-1.
  assert.deepEqual(
    scanSqlSource(
      'packages/db/migrations/0061_new.sql',
      [
        'DO $$',
        'BEGIN',
        '  -- TRUSTED: temporarily disable RLS on table a for migration backfill',
        '  ALTER TABLE a DISABLE ROW LEVEL SECURITY;',
        '  -- TRUSTED: temporarily disable RLS on table b for migration backfill',
        '  ALTER TABLE b DISABLE ROW LEVEL SECURITY;',
        'END $$;',
      ].join('\n'),
    ),
    [],
  )
  // Frozen historical migration passes ONLY when its SHA-256 matches the immutable baseline.
  const legacySql =
    'CREATE FUNCTION legacy() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1; $$;'
  const legacyHashes = new Map([
    [
      'packages/db/migrations/0058_account_grants.sql',
      createHash('sha256').update(legacySql, 'utf8').digest('hex'),
    ],
  ])
  assert.deepEqual(
    scanSqlSource('packages/db/migrations/0058_account_grants.sql', legacySql, legacyHashes),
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

  const setRoleSql = scanSqlSource('packages/db/migrations/0061_new.sql', 'SET ROLE owner;')
  assert.equal(setRoleSql.length, 1)
  assert.equal(setRoleSql[0].kind, 'UNANNOTATED_SQL_ESCAPE_HATCH')

  const setSessionAuthSql = scanSqlSource(
    'packages/db/migrations/0061_new.sql',
    'SET LOCAL SESSION AUTHORIZATION postgres;',
  )
  assert.equal(setSessionAuthSql.length, 1)
  assert.equal(setSessionAuthSql[0].kind, 'UNANNOTATED_SQL_ESCAPE_HATCH')

  const superuserSql = scanSqlSource(
    'packages/db/migrations/0061_new.sql',
    'ALTER ROLE app_user SUPERUSER;',
  )
  assert.equal(superuserSql.length, 1)
  assert.equal(superuserSql[0].kind, 'UNANNOTATED_SQL_ESCAPE_HATCH')

  // Tampering with a 0000..0060 migration filename fails closed against the frozen hash baseline.
  const tamperedHistoricalSql = scanSqlSource(
    'packages/db/migrations/0058_account_grants.sql',
    'ALTER TABLE memories DISABLE ROW LEVEL SECURITY;',
  )
  assert.equal(tamperedHistoricalSql.length, 1)
  assert.equal(tamperedHistoricalSql[0].kind, 'UNANNOTATED_SQL_ESCAPE_HATCH')

  // One -- TRUSTED: comment cannot cover a DO block containing two escape hatches.
  const doBlockSingleAnnotation = scanSqlSource(
    'packages/db/migrations/0061_new.sql',
    [
      '-- TRUSTED: single rationale must not cover two escape hatches',
      'DO $$',
      'BEGIN',
      '  ALTER TABLE a DISABLE ROW LEVEL SECURITY;',
      '  ALTER TABLE b DISABLE ROW LEVEL SECURITY;',
      'END $$;',
    ].join('\n'),
  )
  assert.equal(doBlockSingleAnnotation.length, 1)
  assert.equal(doBlockSingleAnnotation[0].kind, 'UNANNOTATED_SQL_ESCAPE_HATCH')
  assert.equal(doBlockSingleAnnotation[0].line, 5)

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
