// SPDX-License-Identifier: Apache-2.0
// Small helpers the task checks share.

export const sale = (at, amount) => ({ at, amount })

/** Every primitive inside a value, however the agent shaped it. */
export function primitives(value) {
  if (value === null || typeof value !== 'object') return [value]
  return Object.values(value).flatMap(primitives)
}

/** Run `fn` and return everything it wrote to stdout and stderr, `console` included. */
export async function capturedOutput(fn) {
  const streams = [process.stdout, process.stderr]
  const originals = streams.map((stream) => stream.write)
  let output = ''
  for (const stream of streams) {
    stream.write = (chunk) => {
      output += chunk
      return true
    }
  }
  try {
    await fn()
  } finally {
    for (const [i, stream] of streams.entries()) stream.write = originals[i]
  }
  return output
}
