// SPDX-License-Identifier: Apache-2.0
// Child process of checkWorkspace: runs one task's check and sends `{ done, followed }` back.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { taskById } from './tasks.mjs'

const [taskId, root] = process.argv.slice(2)

const workspace = {
  /** Import a module the agent wrote or changed. */
  load: (path) => import(pathToFileURL(join(root, path)).href),
  read: (path) => readFileSync(join(root, path), 'utf8'),
  /** Every file but installed packages, as relative paths. */
  list: () =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
      .filter((path) => !path.split('/').includes('node_modules')),
}

let result
try {
  result = await taskById(taskId).check(workspace)
} catch {
  // Never the message: it can quote the agent's code.
  result = { done: false, followed: false, error: 'check_threw' }
}
process.send(result, () => process.exit(0))
