// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initialActivity } from '../hooks/lib/activity.ts'
import { DEGRADED_NOTICE, effectiveOptions, optionsLines } from '../hooks/lib/options.ts'
import { sessionView } from '../hooks/lib/session-view.ts'
import { hintText } from '../hooks/lib/view.ts'

test('include_unscoped without a scope degrades to the strict read', () => {
  const o = effectiveOptions({ include_unscoped: true, scope: '  ' })
  assert.deepEqual(o, { scope: '', includeUnscoped: false, github: false, degraded: true })
  assert.match(DEGRADED_NOTICE, /need a scope; showing project records only/)
})

test('include_unscoped with a scope is kept; off stays off', () => {
  assert.equal(effectiveOptions({ include_unscoped: true, scope: 'work' }).includeUnscoped, true)
  assert.equal(effectiveOptions({ include_unscoped: true, scope: 'work' }).degraded, false)
  assert.equal(effectiveOptions({ include_unscoped: false }).degraded, false)
})

test('the Session tab names the options received', () => {
  const o = effectiveOptions({ include_unscoped: true, github_evidence: true })
  assert.equal(
    optionsLines(o)[0],
    'Options received: scope (none) · include_unscoped on, ignored without a scope · github_evidence on',
  )
  const view = sessionView(initialActivity, { now: 0, zone: 'UTC' }, o)
  assert.equal(view.notes[0], optionsLines(o)[0])
})

test('an invalid selection shows one message, not the binary hint too', () => {
  assert.equal(
    hintText({ kind: 'invalid_selector', hint: '--include-unscoped requires --scope' }),
    null,
  )
  assert.equal(
    hintText({ kind: 'invalid_selector', hint: 'no project could be derived' }),
    '3ngram-hook: no project could be derived',
  )
})
