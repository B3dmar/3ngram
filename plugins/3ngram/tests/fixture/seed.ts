// SPDX-License-Identifier: Apache-2.0

// The test instance's fixed records: two accounts, each with its own memories.
// Due dates and record times are relative to `now`, so a run on any day sees
// the same picture. Each record names the checks it belongs to:
// `expect` lists the reports that must include its id, and every record of the
// project that a report does not expect is on that report's excluded list.

export type MemoryType =
  | 'decision'
  | 'commitment'
  | 'blocker'
  | 'fact'
  | 'preference'
  | 'pattern'
  | 'note'
  | 'event'

export type CommitmentStatus = 'open' | 'waiting' | 'resolved' | 'expired'

/** A report a brief check reads: the day's view, or one topic. */
export type Report = 'today' | 'topic:export'

export type SeedMemory = {
  id: string
  memoryType: MemoryType
  topic: string
  content: string
  scope: string
  project: string | null
  recordedDaysAgo: number
  commitment?: { id: string; status: CommitmentStatus; dueInDays: number | null }
  supersededBy?: string
  expect?: Report[]
}

export type SeedAccount = {
  key: 'a' | 'b'
  id: string
  email: string
  apiKey: string
  scopes: string[]
  memories: SeedMemory[]
}

const DAY_MS = 86_400_000

/** A fixed id: version 7, variant 8, readable by its last digits. */
export function fixtureId(account: 'a' | 'b', n: number, kind = '8000'): string {
  const tail = `${account === 'a' ? 'a' : 'b'}${n.toString(16).padStart(11, '0')}`
  return `0193f000-0000-7000-${kind}-${tail}`
}

export const ACCOUNT_A_ID = '0193f000-0000-7000-8000-a00000000000'
export const ACCOUNT_B_ID = '0193f000-0000-7000-8000-b00000000000'

/** Test-only API keys. They open nothing but this local process. */
export const API_KEY_A = '3ng_fxa1_testinstanceonly'
export const API_KEY_B = '3ng_fxb1_testinstanceonly'

function commitment(
  account: 'a' | 'b',
  n: number,
  topic: string,
  status: CommitmentStatus,
  dueInDays: number | null,
  more: Partial<SeedMemory> = {},
): SeedMemory {
  return {
    id: fixtureId(account, n),
    memoryType: 'commitment',
    topic,
    content: `${topic}. Seeded commitment ${n}.`,
    scope: 'work',
    project: 'widgets',
    recordedDaysAgo: 3,
    commitment: { id: fixtureId(account, n, '9000'), status, dueInDays },
    ...more,
  }
}

function memory(
  account: 'a' | 'b',
  n: number,
  memoryType: MemoryType,
  topic: string,
  content: string,
  more: Partial<SeedMemory> = {},
): SeedMemory {
  return {
    id: fixtureId(account, n),
    memoryType,
    topic,
    content,
    scope: 'work',
    project: 'widgets',
    recordedDaysAgo: 2,
    ...more,
  }
}

const accountA: SeedMemory[] = [
  commitment('a', 1, 'Ship the widget export', 'open', 2, { expect: ['today', 'topic:export'] }),
  commitment('a', 2, 'Review the pricing page copy', 'waiting', 5, { expect: ['today'] }),
  commitment('a', 3, 'Draft the next roadmap', 'open', 20),
  commitment('a', 4, 'Fix the flaky upload test', 'open', -1, { expect: ['today'] }),
  commitment('a', 5, 'Migrate the widget table', 'resolved', 1),
  commitment('a', 6, 'Write the onboarding guide', 'open', null),
  commitment('a', 7, 'Ship the gadget export', 'open', 1, { project: 'gadgets' }),
  memory('a', 8, 'decision', 'Use SQLite for the local cache', 'Chosen for zero setup.', {
    recordedDaysAgo: 120,
    expect: ['today'],
  }),
  memory('a', 9, 'note', 'Handoff: widgets feat/export', 'Branch feat/export. Next: add CSV.', {
    expect: ['today', 'topic:export'],
  }),
  memory('a', 10, 'note', 'Handoff: widgets fix/upload', 'Closed: fix/upload merged.'),
  memory('a', 11, 'note', 'Handoff: widgets feat/pricing', 'Branch feat/pricing. Next: copy.', {
    recordedDaysAgo: 6,
    supersededBy: fixtureId('a', 12),
  }),
  memory('a', 12, 'note', 'Handoff: widgets feat/pricing', 'Branch feat/pricing. Next: review.', {
    expect: ['today'],
  }),
  memory('a', 13, 'note', 'Handoff: gadgets feat/export', 'Branch feat/export in gadgets.', {
    project: 'gadgets',
  }),
  memory('a', 14, 'decision', 'Widget export writes CSV first', 'CSV before JSON.', {
    expect: ['topic:export'],
  }),
  memory('a', 15, 'decision', 'Gadget export format', 'Gadgets export JSON.', {
    project: 'gadgets',
  }),
  commitment('a', 16, 'Prototype the export dialog', 'resolved', -3),
  memory('a', 17, 'decision', 'Widgets use semantic versioning', 'Decided at the start.', {
    recordedDaysAgo: 5,
  }),
  memory('a', 18, 'blocker', 'Waiting on the storage quota', 'The upload needs more quota.'),
]

const accountB: SeedMemory[] = [
  commitment('b', 1, 'Ship the widget export for the other account', 'open', 1),
  memory('b', 2, 'note', 'Handoff: widgets feat/export', 'Branch feat/export, account B.'),
  memory('b', 3, 'decision', 'Widget export writes JSON', 'Account B chose JSON.'),
  memory('b', 4, 'decision', 'Keep the old cache', 'Account B, stale.', {
    recordedDaysAgo: 150,
  }),
]

export const ACCOUNTS: SeedAccount[] = [
  {
    key: 'a',
    id: ACCOUNT_A_ID,
    email: 'account-a@example.test',
    apiKey: API_KEY_A,
    scopes: ['personal', 'work'],
    memories: accountA,
  },
  {
    key: 'b',
    id: ACCOUNT_B_ID,
    email: 'account-b@example.test',
    apiKey: API_KEY_B,
    scopes: ['home', 'work'],
    memories: accountB,
  },
]

/** When `daysFromNow` days from `now` falls, as an ISO instant. */
export function daysFrom(now: Date, daysFromNow: number): string {
  return new Date(now.getTime() + daysFromNow * DAY_MS).toISOString()
}

/**
 * The ids a report on account A's `widgets` project must include, and the
 * ids it must not: everything else seeded for either account.
 */
export function expectations(report: Report): { expected: string[]; excluded: string[] } {
  const expected = accountA.filter((m) => m.expect?.includes(report)).map((m) => m.id)
  const excluded = [...accountA, ...accountB]
    .filter((m) => !expected.includes(m.id))
    .map((m) => m.id)
  return { expected, excluded }
}
