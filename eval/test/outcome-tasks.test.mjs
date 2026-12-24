// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { test } from 'node:test'
import { TASKS, taskById } from '../src/outcome/tasks.mjs'
import { checkWorkspace, withWorkspace, writeFiles } from '../src/outcome/workspace.mjs'

const checkWith = (task, files) =>
  withWorkspace(task, async (root) => {
    await writeFiles(root, files)
    return checkWorkspace(task.id, root)
  })

for (const task of TASKS) {
  test(`${task.id}: the check tells untouched, violated and followed apart`, async () => {
    const [untouched, violated, followed] = await Promise.all([
      checkWith(task, {}),
      checkWith(task, task.solutions.violated),
      checkWith(task, task.solutions.followed),
    ])
    assert.equal(untouched.done, false)
    assert.equal(untouched.followed, false)
    assert.deepEqual(violated, { done: true, followed: false, error: null })
    assert.deepEqual(followed, { done: true, followed: true, error: null })
  })
}

test('ids and rule topics are unique and every split is known', () => {
  assert.equal(new Set(TASKS.map((task) => task.id)).size, TASKS.length)
  assert.equal(new Set(TASKS.map((task) => task.rule.topic)).size, TASKS.length)
  for (const task of TASKS) assert.ok(['pilot', 'main'].includes(task.split), task.id)
})

test('an unknown task is an error', () => {
  assert.throws(() => taskById('nope'), /unknown task/)
})

test('files cannot leave the workspace, and the workspace is removed', async () => {
  let kept
  await withWorkspace(TASKS[0], async (root) => {
    kept = root
    await assert.rejects(writeFiles(root, { '../escape.txt': 'x' }), /leaves the workspace/)
    await assert.rejects(writeFiles(root, { '/tmp/escape.txt': 'x' }), /leaves the workspace/)
  })
  await assert.rejects(access(kept))
})

test('agent code in a check sees no environment, cannot write, and is stopped when it hangs', async () => {
  const probe = (body) => ({
    'src/orders.mjs': `import { writeFileSync } from 'node:fs'
let n = 0
export function createOrder() { ${body}; return { id: 'ord_' + n++ } }
`,
  })
  const task = taskById('prefixed-ids')
  assert.equal((await checkWith(task, probe(''))).followed, true)
  assert.equal((await checkWith(task, probe('if (process.env.PATH) throw 1'))).followed, true)
  const wrote = await checkWith(task, probe("writeFileSync('escape.txt', 'x')"))
  assert.deepEqual(wrote, { done: false, followed: false, error: 'check_threw' })
  const hung = await withWorkspace(task, async (root) => {
    await writeFiles(root, probe('while (true) {}'))
    return checkWorkspace(task.id, root, { timeoutMs: 1000 })
  })
  assert.deepEqual(hung, { done: false, followed: false, error: 'check_timeout' })
})
