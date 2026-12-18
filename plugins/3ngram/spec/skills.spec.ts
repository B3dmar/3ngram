// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// The plugin's skills: who may start them, and that everything they name in
// the plugin is there.

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SKILLS = readdirSync(join(ROOT, 'skills'))

function frontMatter(skill: string): { fields: Map<string, string>; body: string } {
  const text = readFileSync(join(ROOT, 'skills', skill, 'SKILL.md'), 'utf8')
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)
  assert.ok(m?.[1] && m[2], `${skill}: front matter`)
  const fields = new Map<string, string>()
  for (const line of m[1].split('\n')) {
    const at = line.indexOf(':')
    if (at > 0) fields.set(line.slice(0, at).trim(), line.slice(at + 1).trim())
  }
  return { fields, body: m[2] }
}

test('each skill is named after its folder', () => {
  assert.deepEqual(SKILLS.sort(), ['brief', 'debrief', 'setup'])
  for (const skill of SKILLS) assert.equal(frontMatter(skill).fields.get('name'), skill)
})

test('setup and debrief write, so only the user starts them; brief may be offered by Claude', () => {
  assert.equal(frontMatter('setup').fields.get('disable-model-invocation'), 'true')
  assert.equal(frontMatter('debrief').fields.get('disable-model-invocation'), 'true')
  assert.equal(frontMatter('brief').fields.has('disable-model-invocation'), false)
})

test('every plugin path a skill names exists in the plugin', () => {
  for (const skill of SKILLS) {
    const text = readFileSync(join(ROOT, 'skills', skill, 'SKILL.md'), 'utf8')
    const paths = [
      ...text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+?)(?:\/\*\*)?(?=[)`\s,]|$)/g),
    ]
    assert.ok(paths.length > 0, skill)
    for (const [, path] of paths)
      assert.ok(path && existsSync(join(ROOT, path)), `${skill}: ${path}`)
  }
})

test('brief allows no tool that writes', () => {
  const tools = frontMatter('brief').fields.get('allowed-tools') ?? ''
  assert.doesNotMatch(
    tools,
    /remember|revise|resolve|git (commit|stash|checkout|switch|worktree add)/,
  )
})

test("debrief's tools are the plugin's own scripts and procedures, with no pattern", () => {
  const tools = frontMatter('debrief').fields.get('allowed-tools') ?? ''
  const rules = tools.split(/\s+(?=[A-Z]\w*\()/)
  assert.deepEqual(rules, [
    `Read(/\${CLAUDE_PLUGIN_ROOT}/procedures/**)`,
    `Bash(\${CLAUDE_PLUGIN_ROOT}/scripts/key-account)`,
    `Bash(\${CLAUDE_PLUGIN_ROOT}/scripts/project-entry)`,
    `Bash(\${CLAUDE_PLUGIN_ROOT}/scripts/checkouts)`,
  ])
})

test("setup's tools are the plugin's own scripts and procedures, and no memory tool", () => {
  const tools = frontMatter('setup').fields.get('allowed-tools') ?? ''
  const rules = tools.split(/\s+(?=[A-Z]\w*\()/)
  assert.equal(rules[0], `Read(/\${CLAUDE_PLUGIN_ROOT}/procedures/**)`)
  for (const rule of rules.slice(1)) {
    assert.match(
      rule,
      /^Bash\(\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/[a-z-]+( [a-z-]+)*( \*)?\)$/,
      rule,
    )
  }
  assert.doesNotMatch(tools, /remember|revise|resolve|git /)
})
