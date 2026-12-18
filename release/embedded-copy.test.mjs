// The release workflow runs in each plugin's checkout, so it carries its own copy
// of rename-unreleased.mjs in a heredoc. This test fails when the two drift apart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('plugin-release.yml embeds rename-unreleased.mjs unchanged', () => {
  const script = readFileSync(new URL('./rename-unreleased.mjs', import.meta.url), 'utf8')
  const yml = readFileSync(new URL('../.github/workflows/plugin-release.yml', import.meta.url), 'utf8')
  const m = yml.match(/<<'RENAME_UNRELEASED_EOF'\n([\s\S]*?)\n {10}RENAME_UNRELEASED_EOF\n/)
  assert.ok(m, 'heredoc not found in plugin-release.yml')
  const embedded = m[1].split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n')
  assert.equal(embedded + '\n', script)
})
