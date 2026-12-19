import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkBump, hasUnreleasedSteps } from './check-unreleased-bump.mjs'

const script = new URL('./check-unreleased-bump.mjs', import.meta.url).pathname
const WITH_STEPS = '# Upgrading\n\n## Unreleased\n\nRun the migration.\n\n## To 1.2.0\n\nOld.\n'
const WITHOUT = '# Upgrading\n\n## To 1.2.0\n\nOld.\n'
const EMPTY = '# Upgrading\n\n## Unreleased\n\n\n## To 1.2.0\n\nOld.\n'

test('patch with Unreleased steps fails and names the next minor', () => {
  assert.equal(checkBump(WITH_STEPS, '1.2.3', '1.2.4'),
    'UPGRADING.md has upgrade steps under "## Unreleased", which hosts must act on, so this cannot be a ' +
    'patch release. Rerun with release-as set to the next minor (1.3.0), or mark the change breaking with `fix!:`.')
  assert.match(checkBump(WITH_STEPS, '0.17.2', '0.17.3'), /\(0\.18\.0\)/)
})

test('patch without Unreleased steps passes', () => {
  assert.equal(checkBump(WITHOUT, '1.2.3', '1.2.4'), null)
})

test('minor or major with Unreleased steps passes, before and from 1.0', () => {
  assert.equal(checkBump(WITH_STEPS, '0.17.2', '0.18.0'), null)
  assert.equal(checkBump(WITH_STEPS, '1.2.3', '1.3.0'), null)
  assert.equal(checkBump(WITH_STEPS, '1.2.3', '2.0.0'), null)
})

test('an empty Unreleased heading passes', () => {
  assert.equal(hasUnreleasedSteps(EMPTY), false)
  assert.equal(checkBump(EMPTY, '1.2.3', '1.2.4'), null)
  assert.equal(checkBump('# Upgrading\n\n## Unreleased\n', '1.2.3', '1.2.4'), null)
})

test('pre-releases follow the rule on their base version', () => {
  assert.match(checkBump(WITH_STEPS, '1.2.3', '1.2.4-beta.0'), /\(1\.3\.0\)/)
  assert.equal(checkBump(WITH_STEPS, '1.2.3', '1.3.0-beta.0'), null)
  assert.equal(checkBump(WITH_STEPS, '1.3.0-beta.0', '1.3.0-beta.1'), null)
})

test('section content ends at the next level-1 or level-2 heading, not at ### or inside a fence', () => {
  assert.equal(hasUnreleasedSteps('## Unreleased\n### Database\n'), true)
  assert.equal(hasUnreleasedSteps('## Unreleased\n\n# Other\ntext\n'), false)
  assert.equal(hasUnreleasedSteps('## Unreleased\n```sh\n## not a heading\n```\n'), true)
  assert.equal(hasUnreleasedSteps('```\n## Unreleased\nx\n```\n'), false)
  assert.equal(hasUnreleasedSteps('## [Unreleased]\r\nStep.\r\n'), true)
})

test('CLI: release-as skips the check; exit 1 with the message on stderr, exit 0 otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bump-'))
  const file = join(dir, 'UPGRADING.md')
  writeFileSync(file, WITH_STEPS)
  const fail = spawnSync('node', [script, file, '1.2.3', '1.2.4'], { encoding: 'utf8' })
  assert.equal(fail.status, 1)
  assert.match(fail.stderr, /next minor \(1\.3\.0\)/)
  assert.match(execFileSync('node', [script, file, '1.2.3', '1.3.0'], { encoding: 'utf8' }), /allowed/)
  assert.match(execFileSync('node', [script, file, '1.2.3', '1.2.4', '1.2.4'], { encoding: 'utf8' }), /release-as 1\.2\.4 was given/)
  assert.equal(spawnSync('node', [script, file, '1.2.3', '1.2.4', '']).status, 1, 'an empty release-as still checks')
  assert.match(execFileSync('node', [script, join(dir, 'nope.md'), '1.2.3', '1.2.4'], { encoding: 'utf8' }), /not found/)
})
