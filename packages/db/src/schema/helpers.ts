// SPDX-License-Identifier: Apache-2.0
import { type SQL, sql } from 'drizzle-orm'
import { type PgColumn, pgPolicy } from 'drizzle-orm/pg-core'

/**
 * CHECK constraint generated from a @3ngram/schema enum — the Zod→CHECK
 * strategy (docs/concepts/data-model.mdx schema-PR DoD §6). The Zod enum is the single
 * source; the DB constraint cannot drift from it because it is built here.
 */
export function enumCheckSql(column: PgColumn, values: readonly string[]): SQL {
  const list = sql.join(
    values.map((v) => sql`${sql.raw(`'${v}'`)}`),
    sql`, `,
  )
  return sql`${column} IN (${list})`
}

/**
 * Length CHECK generated from a @3ngram/schema string bound (issue #234). The
 * Zod schema owns the bound; the DB backstop is built from the same exported
 * constant. NULL passes (a CHECK is satisfied by NULL), so an optional column
 * needs no extra clause. `char_length` counts code points, which never exceeds
 * the UTF-16 length Zod's `.max()` counts, so a Zod-valid value always passes.
 */
export function charLengthCheckSql(column: PgColumn, min: number, max: number): SQL {
  return sql`char_length(${column}) BETWEEN ${sql.raw(String(min))} AND ${sql.raw(String(max))}`
}

/**
 * CHECK generated from a schema-owned mode-to-nullability contract. Each mode
 * is paired with a required, forbidden or (unconstrained) allowed nullable
 * value, so the DB does not restate a Zod refinement with independently
 * maintained literals.
 */
export function modeNullableValueCheckSql(
  modeColumn: PgColumn,
  valueColumn: PgColumn,
  requirements: Readonly<Record<string, 'required' | 'forbidden' | 'allowed'>>,
): SQL {
  const clauses = Object.entries(requirements).map(([mode, requirement]) => {
    const modeLiteral = sql.raw(`'${mode.replaceAll("'", "''")}'`)
    if (requirement === 'allowed') return sql`(${modeColumn} = ${modeLiteral})`
    const nullability = requirement === 'required' ? sql`IS NOT NULL` : sql`IS NULL`
    return sql`(${modeColumn} = ${modeLiteral} AND ${valueColumn} ${nullability})`
  })
  return sql`(${sql.join(clauses, sql` OR `)})`
}

/**
 * Canonical tenant-isolation policy (S3 finding 1: the NULLIF guard is
 * mandatory — current_setting(..., true) returns '' on pooled connections
 * after a set-and-reset, and ''::uuid makes the policy THROW).
 */
export function tenantPolicy() {
  const expr = sql`user_id = NULLIF(current_setting('app.user_id', true), '')::uuid`
  return pgPolicy('tenant_isolation', { for: 'all', using: expr, withCheck: expr })
}
