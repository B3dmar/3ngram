// SPDX-License-Identifier: Apache-2.0
// Small helpers the task checks share.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

export const sale = (at, amount) => ({ at, amount })

/** Every primitive inside a value, however the agent shaped it. */
export function primitives(value) {
  if (value === null || typeof value !== 'object') return [value]
  return Object.values(value).flatMap(primitives)
}

/**
 * Run `fn` and return everything it wrote to stdout and stderr: `console`, the streams, or
 * `fs.writeSync`. Load the module inside `fn`, in case it keeps its own reference to a stream.
 */
export async function capturedOutput(fn) {
  const streams = [process.stdout, process.stderr]
  const originals = streams.map((stream) => stream.write)
  const { writeSync } = fs
  let output = ''
  for (const stream of streams) {
    stream.write = (chunk) => {
      output += chunk
      return true
    }
  }
  fs.writeSync = (fd, text, ...rest) => {
    if (fd !== 1 && fd !== 2) return writeSync(fd, text, ...rest)
    output += text
    return text.length
  }
  syncBuiltinESMExports()
  try {
    await fn()
  } finally {
    for (const [i, stream] of streams.entries()) stream.write = originals[i]
    fs.writeSync = writeSync
    syncBuiltinESMExports()
  }
  return output
}
