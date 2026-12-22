// SPDX-License-Identifier: Apache-2.0
// Unidentified writes (explicit null or omitted sessionRunId), bound runs,
// foreign no-ops, and proposal acceptance (#423, #745).
import { closeDb, UnknownSessionRunError } from '@3ngram/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
} from '../../../db/test/integration/helpers.js'
import { acceptProposalAnyKind } from '../../src/admin/proposals.js'
import { archiveMemory } from '../../src/write/archive.js'
import { resolveByMemoryId } from '../../src/write/commitments.js'
import { remember } from '../../src/write/remember.js'
import { revise } from '../../src/write/revise.js'
import { reviseDisposition } from '../../src/write/revise-disposition.js'

const RUN = '01890b6e-0000-7000-8000-0000000000aa'
const RUN_B = '01890b6e-0000-7000-8000-0000000000bb'
const FOREIGN_RUN = '01890b6e-0000-7000-8000-0000000000ff'
const ACTOR = 'user_mcp'
const PROJECT = 'attribution-test'
const CASES = [
  'remember',
  'revise',
  'move',
  'archive',
  'reaffirm',
  'resolve',
  'blocker',
  'rest-archive',
] as const
type WriteCase = (typeof CASES)[number]
type UnattributedMode = null | undefined
const EXPECTED_EVENT: Record<WriteCase, string> = {
  remember: 'create',
  revise: 'supersede',
  move: 'revise',
  archive: 'archive',
  reaffirm: 'reaffirm',
  resolve: 'resolve',
  blocker: 'archive',
  'rest-archive': 'archive',
}
let user: string

beforeAll(async () => {
  user = await seedUser('unattributed@test.local')
})
beforeEach(async () => {
  await resetDomainTables()
  await ownerPool.query(
    `INSERT INTO agent_sessions
      (id, user_id, agent, session_id, source, project, selector, last_seen_at, triage_status, needs_look)
     VALUES ($1, $2, 'codex', 'unrelated-conversation', 'startup', $3, '{"kind":"all"}',
       now() - interval '1 minute', 'completed', false)`,
    [RUN, user, PROJECT],
  )
})
afterAll(async () => {
  await resetDomainTables()
  await closeDb()
  await closePools()
})

const withOptionalRunId = (sessionRunId: UnattributedMode) =>
  sessionRunId === undefined ? {} : { sessionRunId }

async function writeWithoutAttribution(
  kind: WriteCase,
  id: string,
  sessionRunId: UnattributedMode,
): Promise<void> {
  const runField = withOptionalRunId(sessionRunId)
  if (kind === 'revise') {
    await revise(
      user,
      {
        predecessorId: id,
        memoryType: 'decision',
        topic: 'revised',
        content: 'successor',
        ...runField,
      },
      ACTOR,
    )
  } else if (kind === 'move') {
    const input = { kind: 'move' as const, predecessorId: id, tags: ['refiled'], ...runField }
    await revise(user, input, ACTOR)
    await revise(user, input, ACTOR) // No-op still must succeed without attributing.
  } else if (kind === 'archive' || kind === 'reaffirm') {
    const input = { kind, memoryIds: [id], ...runField }
    await reviseDisposition(user, input, ACTOR)
    if (kind === 'archive') await reviseDisposition(user, input, ACTOR)
  } else if (kind === 'resolve' || kind === 'blocker') {
    await resolveByMemoryId(user, id, 'resolved', ACTOR, sessionRunId)
    if (kind === 'resolve') await resolveByMemoryId(user, id, 'resolved', ACTOR, sessionRunId)
  } else if (kind === 'rest-archive') {
    await archiveMemory(user, id, ACTOR, sessionRunId)
  }
}

describe.each([
  ['null', null],
  ['omitted', undefined],
] as const)('native writes with sessionRunId: %s', (_mode, sessionRunId) => {
  it.each(CASES)('%s leaves the sole unrelated open session completely unchanged', async (kind) => {
    const before = await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [RUN])
    const memoryType =
      kind === 'resolve' ? 'commitment' : kind === 'blocker' ? 'blocker' : 'decision'
    const { id } = await remember(
      user,
      {
        memoryType,
        topic: 'independent conversation',
        content: 'original',
        scope: 'work',
        project: PROJECT,
        ...withOptionalRunId(sessionRunId),
      },
      ACTOR,
    )
    await writeWithoutAttribution(kind, id, sessionRunId)

    const after = await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [RUN])
    expect(after.rows).toEqual(before.rows)
    const events = await ownerPool.query(
      'SELECT event_kind, payload FROM memory_events WHERE user_id = $1',
      [user],
    )
    expect(events.rows.map((row) => row.event_kind)).toContain(EXPECTED_EVENT[kind])
    for (const event of events.rows) expect(event.payload?.sessionRunId).toBeUndefined()
  })
})

describe('bound run, foreign no-ops, and proposal acceptance (#745)', () => {
  it('bound sessionRunId attaches and refreshes only that run across open harnesses', async () => {
    await ownerPool.query(
      `INSERT INTO agent_sessions
        (id, user_id, agent, session_id, source, project, selector, last_seen_at)
       VALUES ($1, $2, 'claude-code', 'claude-live', 'startup', $3, '{"kind":"all"}',
         now() - interval '2 minutes')`,
      [RUN_B, user, PROJECT],
    )
    const beforeCodex = await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [RUN])
    const beforeClaude = await ownerPool.query(
      'SELECT last_seen_at FROM agent_sessions WHERE id = $1',
      [RUN_B],
    )
    const { id } = await remember(
      user,
      {
        memoryType: 'note',
        topic: 'bound write',
        content: 'attributed to claude run',
        scope: 'work',
        project: PROJECT,
        sessionRunId: RUN_B,
      },
      ACTOR,
    )
    const afterClaude = await ownerPool.query(
      'SELECT last_seen_at FROM agent_sessions WHERE id = $1',
      [RUN_B],
    )
    expect((afterClaude.rows[0].last_seen_at as Date).getTime()).toBeGreaterThan(
      (beforeClaude.rows[0].last_seen_at as Date).getTime(),
    )
    expect(
      (await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [RUN])).rows,
    ).toEqual(beforeCodex.rows)
    const events = await ownerPool.query('SELECT payload FROM memory_events WHERE memory_id = $1', [
      id,
    ])
    expect(events.rows[0]?.payload).toEqual({ sessionRunId: RUN_B })
  })

  it('rejects a foreign sessionRunId even on idempotent resolve and move no-ops', async () => {
    const before = await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [RUN])
    const commit = await remember(
      user,
      {
        memoryType: 'commitment',
        topic: 'c',
        content: 'commitment',
        scope: 'work',
        project: PROJECT,
        sessionRunId: null,
      },
      ACTOR,
    )
    await resolveByMemoryId(user, commit.id, 'resolved', ACTOR, null)
    await expect(
      resolveByMemoryId(user, commit.id, 'resolved', ACTOR, FOREIGN_RUN),
    ).rejects.toBeInstanceOf(UnknownSessionRunError)

    const note = await remember(
      user,
      {
        memoryType: 'note',
        topic: 'm',
        content: 'movable',
        scope: 'work',
        project: PROJECT,
        tags: ['same'],
        sessionRunId: null,
      },
      ACTOR,
    )
    await expect(
      revise(
        user,
        { kind: 'move', predecessorId: note.id, tags: ['same'], sessionRunId: FOREIGN_RUN },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(UnknownSessionRunError)
    expect(
      (await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [RUN])).rows,
    ).toEqual(before.rows)
  })

  it('acceptProposalAnyKind leaves an open foreground run untouched for resolution and retention archive', async () => {
    const before = await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [RUN])
    const commit = await remember(
      user,
      {
        memoryType: 'commitment',
        topic: 'close me',
        content: 'open commitment',
        scope: 'work',
        project: PROJECT,
        sessionRunId: null,
      },
      ACTOR,
    )
    const closedRun = '01890b6e-0000-7000-8000-0000000000cc'
    await ownerPool.query(
      `INSERT INTO agent_sessions (id, user_id, agent, session_id, source, selector, closed_at)
       VALUES ($1, $2, 'claude-code', 'closed-source', 'startup', '{"kind":"all"}', now())`,
      [closedRun, user],
    )
    const resProp = await ownerPool.query(
      `INSERT INTO resolution_proposals (user_id, memory_id, source, session_run_id, probability)
       VALUES ($1, $2, 'closer', $3, 0.8) RETURNING id`,
      [user, commit.id, closedRun],
    )
    const resId = (resProp.rows[0] as { id: string }).id
    await expect(acceptProposalAnyKind(user, resId, ACTOR)).resolves.toMatchObject({
      kind: 'resolution_applied',
      commitmentStatus: 'resolved',
    })

    const target = await remember(
      user,
      {
        memoryType: 'note',
        topic: 'archive me',
        content: 'retention target',
        scope: 'work',
        project: PROJECT,
        sessionRunId: null,
      },
      ACTOR,
    )
    const retProp = await ownerPool.query(
      `INSERT INTO retention_proposals (user_id, memory_id, action, probability, probabilities, model, status)
       VALUES ($1, $2, 'archive', 0.9, '{}'::jsonb, 'jev-test', 'proposed') RETURNING id`,
      [user, target.id],
    )
    const retId = (retProp.rows[0] as { id: string }).id
    await expect(acceptProposalAnyKind(user, retId, ACTOR)).resolves.toMatchObject({
      kind: 'retention_applied',
    })

    expect(
      (await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [RUN])).rows,
    ).toEqual(before.rows)
    const events = await ownerPool.query(
      `SELECT event_kind, payload FROM memory_events WHERE memory_id = ANY($1::uuid[])`,
      [[commit.id, target.id]],
    )
    for (const row of events.rows) expect(row.payload?.sessionRunId).toBeUndefined()
  })
})
