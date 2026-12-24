// SPDX-License-Identifier: Apache-2.0
// Schema drift, part 1 (issue #143): src/schema must equal the newest committed
// drizzle snapshot, so a schema edit without a generated migration fails. No
// database. Part 2 (migrations against the schema) is in
// integration/migration-roundtrip.int.test.ts.
import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { differences, schemaJson } from './schema-json.js'

const meta = new URL('../migrations/meta/', import.meta.url)

/** Flattens a snapshot to `tables.public.memories.indexes.x.where` → value. */
function leaves(value: unknown, path = '', out = new Map<string, string>()): Map<string, string> {
  if (value !== null && typeof value === 'object' && Object.keys(value).length > 0) {
    for (const [key, child] of Object.entries(value)) {
      leaves(child, path ? `${path}.${key}` : key, out)
    }
  } else {
    out.set(path, JSON.stringify(value))
  }
  return out
}

it('src/schema matches the newest migration snapshot (run drizzle-kit generate)', async () => {
  const newest = readdirSync(meta)
    .filter((file) => file.endsWith('_snapshot.json'))
    .sort()
    .at(-1)
  const {
    id: _a,
    prevId: _b,
    ...committed
  } = JSON.parse(readFileSync(new URL(String(newest), meta), 'utf8'))
  const { id: _c, prevId: _d, ...current } = await schemaJson()
  expect(differences(leaves(current), leaves(committed), ['src/schema', String(newest)])).toEqual(
    [],
  )
})
