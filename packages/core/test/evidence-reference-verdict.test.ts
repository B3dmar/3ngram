// SPDX-License-Identifier: Apache-2.0
// The server's done-state mapping for a memory reference (issue #662,
// criterion 4): one function maps the server's read of the memory `doneWhen`
// names to done or not done. The database read it consumes is integration
// tested in test/integration/evidence-stage.int.test.ts.
import type { MemoryReferenceRow } from '@3ngram/db'
import { describe, expect, it } from 'vitest'
import { memoryReferenceVerdict } from '../src/admin/evidence-proposals.js'

const SUCCESSOR = '01a28082-428b-7a6e-ac2e-28aa00c849d6'

const read = (over: Partial<MemoryReferenceRow>): MemoryReferenceRow => ({
  memoryType: 'commitment',
  status: 'active',
  closed: false,
  commitmentStatus: 'open',
  successorId: null,
  ...over,
})

const NOT_DONE = { done: false, supersededBy: null }

describe('memoryReferenceVerdict', () => {
  it('is done for a resolved commitment', () => {
    expect(memoryReferenceVerdict(read({ commitmentStatus: 'resolved' }))).toEqual({ done: true })
  })

  it('is not done for an open, waiting or expired commitment, or one with no row', () => {
    for (const commitmentStatus of ['open', 'waiting', 'expired', null]) {
      expect(memoryReferenceVerdict(read({ commitmentStatus }))).toEqual(NOT_DONE)
    }
  })

  it('is done for a blocker resolve archived (archived and closed)', () => {
    expect(
      memoryReferenceVerdict(
        read({ memoryType: 'blocker', status: 'archived', closed: true, commitmentStatus: null }),
      ),
    ).toEqual({ done: true })
  })

  it('is not done for a live blocker or one the archive route archived (validity open)', () => {
    for (const status of ['active', 'archived']) {
      expect(
        memoryReferenceVerdict(
          read({ memoryType: 'blocker', status, closed: false, commitmentStatus: null }),
        ),
      ).toEqual(NOT_DONE)
    }
  })

  it('reports the successor of a superseded memory, whatever else it reads as', () => {
    for (const over of [
      { closed: true, commitmentStatus: null },
      // revise demoting a commitment resolves the row it leaves behind
      { closed: true, commitmentStatus: 'resolved' },
      { memoryType: 'blocker', closed: true, commitmentStatus: null },
    ]) {
      expect(memoryReferenceVerdict(read({ ...over, successorId: SUCCESSOR }))).toEqual({
        done: false,
        supersededBy: SUCCESSOR,
      })
    }
  })

  it('is not done for a memory the server could not read', () => {
    expect(memoryReferenceVerdict(undefined)).toEqual(NOT_DONE)
  })
})
