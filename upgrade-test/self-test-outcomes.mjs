// Runs the runner on the fixture plugin in the ways that must not pass, and checks what it
// says: a failure has to name the phase it happened in, and a run with nothing to upgrade
// from has to be skipped, not failed. Started by the self-test workflow; locally with
// `node upgrade-test/self-test-outcomes.mjs` (needs pnpm and the npm registry).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = path.dirname(fileURLToPath(import.meta.url))
const runner = path.join(directory, 'runner.mjs')
const fixture = path.join(directory, 'fixture', 'plugin')

const scratch = mkdtempSync(path.join(os.tmpdir(), 'upgrade-test-outcomes-'))
const summaryFile = path.join(scratch, 'summary.md')

/**
 * Runs the runner (on SQLite unless `adapter` says otherwise) and returns its exit code, everything it printed and the job
 * summary it wrote. The summary goes to a file of this script, and the run is told that it
 * is not on GitHub Actions: the failures here are expected and must not show up as the
 * summary and the error annotations of a job that passed.
 */
const run = ({ adapter = 'sqlite', breakAt, mode, plugin = fixture }) => {
  rmSync(summaryFile, { force: true })
  const { status, stderr, stdout } = spawnSync(process.execPath, [runner, '--plugin', plugin, '--adapter', adapter, '--mode', mode], {
    encoding: 'utf8',
    env: { ...process.env, FIXTURE_BREAK: breakAt ?? '', GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: summaryFile },
  })
  return { output: `${stdout}\n${stderr}`, status, summary: existsSync(summaryFile) ? readFileSync(summaryFile, 'utf8') : '' }
}

const expectFailure = ({ adapter, breakAt, mode, phase, plugin, reason }) => {
  const { output, status, summary } = run({ adapter, breakAt, mode, plugin })
  assert.ok(summary.includes(`failed in phase \`${phase}\``), `FIXTURE_BREAK=${breakAt} in ${mode} mode: the job summary does not name the phase ${phase}:\n${summary}`)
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

// A rename on Postgres without an answer in "promptAnswers": Drizzle's question whether the
// enum is created or renamed has to fail the run with what to add, in both modes. Needs
// Docker for the Postgres server, or DATABASE_URI.
{
  const copy = path.join(scratch, 'no-answers')
  cpSync(path.dirname(fixture), copy, { recursive: true })
  const configFile = path.join(copy, 'plugin', 'upgrade-test', 'config.json')
  writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, 'utf8')), promptAnswers: [] }))
  for (const mode of ['migrations', 'push']) {
    expectFailure({
      adapter: 'postgres',
      breakAt: 'no-answer',
      mode,
      phase: 'upgrade-schema',
      plugin: path.join(copy, 'plugin'),
      reason: /Drizzle asks whether the enum enum_notes_note_priority is created or renamed[^\n]*Add the answer a host gives to "promptAnswers"/,
    })
  }
}

// A seed that says the old version cannot be upgraded from.
{
  const { output, status, summary } = run({ breakAt: 'skip', mode: 'migrations' })
  assert.equal(status, 0, `a seed that skips made the run fail:\n${output}`)
  assert.match(summary, /\| file:\.\.\/v1 \| migrations \| skipped: the self-test asked the seed to skip \|/)
  assert.match(output, /SKIPPED: the self-test asked the seed to skip/)
  console.log('ok: a seed that calls skip() ends the run as skipped')
}

// A plugin without a published version: the fixture's package is not on npm, so "latest"
// has nothing to resolve to.
{
  const copy = path.join(scratch, 'first-release')
  try {
    cpSync(fixture, path.join(copy, 'plugin'), { recursive: true })
    writeFileSync(path.join(copy, 'plugin', 'upgrade-test', 'config.json'), JSON.stringify({ adapters: ['sqlite'], from: ['latest'] }))
    const { output, status } = run({ mode: 'migrations', plugin: path.join(copy, 'plugin') })
    assert.equal(status, 0, `a plugin without a published version made the run fail:\n${output}`)
    assert.match(output, /SKIPPED: @xtr-dev\/upgrade-test-fixture has no published version to upgrade from \(first release\)/)
    console.log('ok: a plugin without a published version is skipped')
  } finally {
    rmSync(scratch, { force: true, recursive: true })
  }
}
