// The release workflow runs in each plugin's checkout, so it carries its own copy
// of each script in release/ in a heredoc. This test fails when a copy drifts apart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const yml = readFileSync(new URL('../.github/workflows/plugin-release.yml', import.meta.url), 'utf8')

for (const [file, marker] of [
  ['rename-unreleased.mjs', 'RENAME_UNRELEASED_EOF'],
  ['check-unreleased-bump.mjs', 'CHECK_UNRELEASED_BUMP_EOF'],
]) {
  test(`plugin-release.yml embeds ${file} unchanged`, () => {
    const script = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
    const m = yml.match(new RegExp(`<<'${marker}'\\n([\\s\\S]*?)\\n {10}${marker}\\n`))
    assert.ok(m, `${marker} heredoc not found in plugin-release.yml`)
    const embedded = m[1].split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n')
    assert.equal(embedded + '\n', script)
  })
}
