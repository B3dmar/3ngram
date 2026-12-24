// SPDX-License-Identifier: Apache-2.0
// Shared by the two schema drift checks: serialises src/schema the way
// `drizzle-kit generate` does, without its prompts or any write.
import { readdirSync } from 'node:fs'
import { generateDrizzleJson } from 'drizzle-kit/api'

export async function schemaJson(): Promise<ReturnType<typeof generateDrizzleJson>> {
  const dir = new URL('../src/schema/', import.meta.url)
  const modules = await Promise.all(readdirSync(dir).map((file) => import(new URL(file, dir).href)))
  // The round trip drops `undefined` members, as writing a snapshot file does.
  return JSON.parse(JSON.stringify(generateDrizzleJson(Object.assign({}, ...modules))))
}

/** One line per named object that differs; empty when the two sides agree. */
export function differences(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
  [leftName, rightName]: readonly [string, string],
): string[] {
  return [...new Set([...left.keys(), ...right.keys()])].sort().flatMap((key) => {
    const [a, b] = [left.get(key), right.get(key)]
    if (a === b) return []
    if (a === undefined) return [`${key}: only in ${rightName}`]
    if (b === undefined) return [`${key}: only in ${leftName}`]
    return [`${key}: ${leftName} has ${a}, ${rightName} has ${b}`]
  })
}
