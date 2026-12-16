// Runs the runner on the fixture plugin in the ways that must not pass, and checks what it
// says: a failure has to name the phase it happened in, and a run with nothing to upgrade
// from has to be skipped, not failed. Started by the self-test workflow; locally with
// `node upgrade-test/self-test-outcomes.mjs` (needs pnpm and the npm registry).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = path.dirname(fileURLToPath(import.meta.url))
const runner = path.join(directory, 'runner.mjs')
const fixture = path.join(directory, 'fixture', 'plugin')

/** Runs the runner on SQLite and returns its exit code and everything it printed. */
const run = ({ breakAt, mode, plugin = fixture }) => {
  const { status, stderr, stdout } = spawnSync(process.execPath, [runner, '--plugin', plugin, '--adapter', 'sqlite', '--mode', mode], {
    encoding: 'utf8',
    env: { ...process.env, FIXTURE_BREAK: breakAt ?? '' },
  })
  return { output: `${stdout}\n${stderr}`, status }
}

const expectFailure = ({ breakAt, mode, phase, reason }) => {
  const { output, status } = run({ breakAt, mode })
  assert.equal(status, 1, `FIXTURE_BREAK=${breakAt} in ${mode} mode did not fail:\n${output}`)
  assert.ok(output.includes(`UPGRADE TEST FAILED in phase "${phase}"`), `FIXTURE_BREAK=${breakAt} in ${mode} mode did not name the phase ${phase}:\n${output}`)
  assert.match(output, reason, `FIXTURE_BREAK=${breakAt} in ${mode} mode did not give the reason:\n${output}`)
  console.log(`ok: FIXTURE_BREAK=${breakAt}, ${mode} mode, fails in phase ${phase}`)
}

// Assertions of the plugin that do not hold.
expectFailure({ breakAt: 'assert', mode: 'migrations', phase: 'assert', reason: /broken on purpose by the self-test/ })
// Upgrade steps that leave work behind, from a migration file and from a script.
expectFailure({ breakAt: 'steps', mode: 'migrations', phase: 'upgrade-steps', reason: /still pending after they ran: backfill-slugs/ })
expectFailure({ breakAt: 'steps', mode: 'push', phase: 'upgrade-steps', reason: /still pending after they ran: backfill-slugs/ })
// A schema change that the data of the old version does not allow: a unique index on
// titles that occur twice. `payload migrate` fails on it, and so does the start of Payload
// that pushes the schema.
expectFailure({ breakAt: 'schema', mode: 'migrations', phase: 'upgrade-schema', reason: /payload migrate with the build failed/ })
expectFailure({ breakAt: 'schema', mode: 'push', phase: 'upgrade-schema', reason: /Starting Payload failed/ })

// A seed that says the old version cannot be upgraded from.
{
  const { output, status } = run({ breakAt: 'skip', mode: 'migrations' })
  assert.equal(status, 0, `a seed that skips made the run fail:\n${output}`)
  assert.match(output, /SKIPPED: the self-test asked the seed to skip/)
  console.log('ok: a seed that calls skip() ends the run as skipped')
}

// A plugin without a published version: the fixture's package is not on npm, so "latest"
// has nothing to resolve to.
{
  const copy = mkdtempSync(path.join(os.tmpdir(), 'upgrade-test-first-release-'))
  try {
    cpSync(fixture, path.join(copy, 'plugin'), { recursive: true })
    writeFileSync(path.join(copy, 'plugin', 'upgrade-test', 'config.json'), JSON.stringify({ adapters: ['sqlite'], from: ['latest'] }))
    const { output, status } = run({ mode: 'migrations', plugin: path.join(copy, 'plugin') })
    assert.equal(status, 0, `a plugin without a published version made the run fail:\n${output}`)
    assert.match(output, /SKIPPED: @xtr-dev\/upgrade-test-fixture has no published version to upgrade from \(first release\)/)
    console.log('ok: a plugin without a published version is skipped')
  } finally {
    rmSync(copy, { force: true, recursive: true })
  }
}
