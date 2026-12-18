import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renameUnreleased } from './rename-unreleased.mjs'

const script = new URL('./rename-unreleased.mjs', import.meta.url).pathname

test('"To X.Y.Z" style, as in billing and feature-flags', () => {
  const input = '# Upgrading\n\n## Unreleased\n\nNotes.\n\n## To 0.17.0\n\nOld.\n'
  const r = renameUnreleased(input, '0.18.0')
  assert.equal(r.text, '# Upgrading\n\n## To 0.18.0\n\nNotes.\n\n## To 0.17.0\n\nOld.\n')
  assert.equal(r.line, 3)
})

test('bare "X.Y.Z" style, as in ecommerce, automation and notifications', () => {
  const input = '# Upgrading\n\n## Unreleased\n\nNotes.\n\n## 0.10.0\n\nOld.\n'
  assert.equal(renameUnreleased(input, '0.11.0').text,
    '# Upgrading\n\n## 0.11.0\n\nNotes.\n\n## 0.10.0\n\nOld.\n')
})

test('no released sections yet defaults to "## X.Y.Z"', () => {
  assert.equal(renameUnreleased('# Upgrading\n\n## Unreleased\n', '1.0.0').text, '# Upgrading\n\n## 1.0.0\n')
})

test('[Unreleased] and "To Unreleased" variants', () => {
  assert.equal(renameUnreleased('## [Unreleased]\n## To 1.0.0\n', '1.1.0').text, '## To 1.1.0\n## To 1.0.0\n')
  assert.equal(renameUnreleased('## To Unreleased\n', '1.1.0').text, '## 1.1.0\n')
})

test('only the first section-level heading; other mentions stay', () => {
  const input = [
    '# Upgrading', 'Unreleased changes go below.', '### Unreleased', '```md', '## Unreleased', '```',
    '## Unreleased', 'See ## Unreleased.', '## Unreleased', '## 0.1.0', '',
  ].join('\n')
  const r = renameUnreleased(input, '0.2.0')
  assert.equal(r.line, 7)
  assert.equal(r.text, input.replace('```\n## Unreleased\nSee', '```\n## 0.2.0\nSee'))
})

test('no Unreleased heading returns null', () => {
  assert.equal(renameUnreleased('# Upgrading\n\n## 0.1.0\n', '0.2.0'), null)
})

test('CRLF line endings are kept', () => {
  assert.equal(renameUnreleased('## Unreleased\r\n## To 1.0.0\r\n', '1.1.0').text, '## To 1.1.0\r\n## To 1.0.0\r\n')
})

test('CLI: dry run changes nothing, real run writes, missing file is fine', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrading-'))
  const file = join(dir, 'UPGRADING.md')
  const input = '# Upgrading\n\n## Unreleased\n\n## To 0.1.0\n'
  writeFileSync(file, input)
  const dry = execFileSync('node', [script, file, '0.2.0', '--dry-run'], { encoding: 'utf8' })
  assert.match(dry, /would rename "## Unreleased" to "## To 0\.2\.0"/)
  assert.equal(readFileSync(file, 'utf8'), input)
  execFileSync('node', [script, file, '0.2.0'])
  assert.equal(readFileSync(file, 'utf8'), '# Upgrading\n\n## To 0.2.0\n\n## To 0.1.0\n')
  const again = execFileSync('node', [script, file, '0.3.0'], { encoding: 'utf8' })
  assert.match(again, /nothing to rename/)
  const missing = join(dir, 'nope.md')
  assert.match(execFileSync('node', [script, missing, '0.2.0'], { encoding: 'utf8' }), /not found/)
  assert.equal(existsSync(missing), false)
})
