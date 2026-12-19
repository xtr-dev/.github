// Tests of the parts of the runner that need no database: reading the configuration and
// the command line, and judging what Payload's migration commands wrote and printed.
// Run with `node --test upgrade-test/runner.test.mjs`. The runner as a whole is tested by the fixture
// plugin in upgrade-test/fixture, from .github/workflows/upgrade-test-self-test.yml.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  chooseAnswer,
  createdTables,
  describeFrom,
  foundNoSchemaChanges,
  hostDependenciesOf,
  lastRenameQuestion,
  matrixOf,
  normalizeConfig,
  normalizePromptAnswers,
  normalizeStepResults,
  parseArguments,
  ranAMigration,
  stripAnsi,
  upgradeMigrationProblems,
  upOf,
  withDatabaseName,
} from './runner.mjs'

const sqliteMigration = `import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-sqlite'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.run(sql\`CREATE TABLE \\\`note_tags\\\` (
  	\\\`id\\\` integer PRIMARY KEY NOT NULL
  );\`)
  await db.run(sql\`ALTER TABLE \\\`notes\\\` ADD \\\`slug\\\` text;\`)
}

export async function down({ db, payload, req }: MigrateDownArgs): Promise<void> {
  await db.run(sql\`CREATE TABLE \\\`__new_notes\\\` (\\\`id\\\` integer);\`)
  await db.run(sql\`DROP TABLE \\\`note_tags\\\`;\`)
}
`

test('the defaults of a config are SQLite and the latest published version', () => {
  assert.deepEqual(normalizeConfig({}), {
    adapters: ['sqlite'],
    forbidTableRebuild: false,
    from: [{ scenario: null, version: 'latest' }],
    hostDependencies: {},
    promptAnswers: [],
  })
})

test('a from entry is a version or an object with a version and a scenario', () => {
  const config = normalizeConfig({ from: ['latest', { scenario: 'one-call', version: '0.16.0' }, 'file:../v1'] })
  assert.deepEqual(config.from, [
    { scenario: null, version: 'latest' },
    { scenario: 'one-call', version: '0.16.0' },
    { scenario: null, version: 'file:../v1' },
  ])
  assert.equal(describeFrom(config.from[0]), 'latest')
  assert.equal(describeFrom(config.from[1]), '0.16.0 (scenario one-call)')
})

test('a config with an unknown adapter, no from entries or a from entry without a version is refused', () => {
  assert.throws(() => normalizeConfig({ adapters: ['mysql'] }), /"adapters" must list/)
  assert.throws(() => normalizeConfig({ adapters: [] }), /"adapters" must list/)
  assert.throws(() => normalizeConfig({ from: [] }), /"from" must list/)
  assert.throws(() => normalizeConfig({ from: [{ scenario: 'x' }] }), /must be a version/)
  assert.throws(() => normalizeConfig({ hostDependencies: ['react'] }), /"hostDependencies" must be an object/)
})

test('the matrix has both modes for SQLite and Postgres and one for MongoDB', () => {
  assert.deepEqual(matrixOf(normalizeConfig({ adapters: ['sqlite', 'postgres', 'mongodb'] })), {
    include: [
      { adapter: 'sqlite', mode: 'migrations' },
      { adapter: 'sqlite', mode: 'push' },
      { adapter: 'postgres', mode: 'migrations' },
      { adapter: 'postgres', mode: 'push' },
      { adapter: 'mongodb', mode: 'start' },
    ],
  })
})

test('the command line: defaults, the environment, options and mistakes', () => {
  assert.deepEqual(parseArguments([]), { adapter: 'sqlite', command: 'run', from: null, keep: false, mode: null, payload: null, plugin: '.', tarball: null })
  assert.equal(parseArguments([], { DATABASE_ADAPTER: 'postgres' }).adapter, 'postgres')
  assert.equal(parseArguments(['--adapter', 'mongodb'], { DATABASE_ADAPTER: 'postgres' }).adapter, 'mongodb')
  assert.equal(parseArguments([], { PAYLOAD_VERSION: '3.37.0' }).payload, '3.37.0')
  assert.deepEqual(parseArguments(['matrix', '--plugin', 'some/where']), { ...parseArguments([]), command: 'matrix', plugin: 'some/where' })
  assert.deepEqual(parseArguments(['--mode', 'push', '--from', '0.16.0', '--keep', '--tarball', 'a.tgz']), {
    ...parseArguments([]),
    from: '0.16.0',
    keep: true,
    mode: 'push',
    tarball: 'a.tgz',
  })
  assert.throws(() => parseArguments(['--adaptor', 'sqlite']), /Unknown argument "--adaptor"/)
  assert.throws(() => parseArguments(['--mode']), /"--mode" needs a value/)
  assert.throws(() => parseArguments(['migrate']), /Unknown command "migrate"/)
})

test('upOf cuts the up function out of a generated migration', () => {
  const up = upOf(sqliteMigration)
  assert.match(up, /CREATE TABLE \\`note_tags\\`/)
  assert.doesNotMatch(up, /__new_notes/)
  assert.equal(upOf('nothing that looks like a migration'), '')
})

test('createdTables reads the quoting of Postgres and SQLite migrations', () => {
  assert.deepEqual(createdTables('CREATE TABLE `a` (x); CREATE TABLE IF NOT EXISTS "b" (y); CREATE INDEX `a_idx` ON `a` (x);'), ['a', 'b'])
  // A SQLite migration file holds its SQL in a template literal, with the backticks escaped.
  assert.deepEqual(createdTables(upOf(sqliteMigration)), ['note_tags'])
  assert.deepEqual(createdTables(sqliteMigration), ['note_tags', '__new_notes'])
})

test('an upgrade migration that only adds what is new has no problems', () => {
  const initialUp = 'CREATE TABLE \\`users\\` (x); CREATE TABLE \\`notes\\` (x);'
  assert.deepEqual(upgradeMigrationProblems({ forbidTableRebuild: true, initialUp, upgradeUp: upOf(sqliteMigration) }), [])
  const whole = upgradeMigrationProblems({ forbidTableRebuild: true, initialUp, upgradeUp: `${initialUp} ${upOf(sqliteMigration)}` })
  assert.match(whole[0], /already had \(users, notes\)/)
})

test('an upgrade migration that creates the tables of the old version again is a problem', () => {
  const initialUp = 'CREATE TABLE "users" (x); CREATE TABLE "notes" (x);'
  const problems = upgradeMigrationProblems({ forbidTableRebuild: false, initialUp, upgradeUp: 'CREATE TABLE "users" (x); CREATE TABLE "note_tags" (x);' })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /already had \(users\)/)
})

test('a table rebuild is a problem only when the plugin forbids it', () => {
  const upgradeUp = 'CREATE TABLE `__new_notes` (x); INSERT INTO `__new_notes` SELECT x FROM `notes`;'
  assert.deepEqual(upgradeMigrationProblems({ forbidTableRebuild: false, initialUp: 'CREATE TABLE `notes` (x);', upgradeUp }), [])
  const problems = upgradeMigrationProblems({ forbidTableRebuild: true, initialUp: 'CREATE TABLE `notes` (x);', upgradeUp })
  assert.match(problems[0], /rebuilds tables \(__new_notes\)/)
})

test('the output of the migration commands is read for what they did', () => {
  assert.equal(ranAMigration('INFO: Migrating: 20261216_113139_upgrade\nINFO: Migrated:  20261216_113139_upgrade (63ms)'), true)
  assert.equal(ranAMigration('INFO: Reading migration files from /host/migrations\nINFO: Done.'), false)
  assert.equal(foundNoSchemaChanges('? No schema changes detected. Would you like to create a blank migration file? (y/N)'), true)
  assert.equal(foundNoSchemaChanges('INFO: Migration created at /host/migrations/x.ts'), false)
})

test('what the upgrade steps returned is read as a list of counts', () => {
  assert.deepEqual(normalizeStepResults(3), [{ id: 'steps', count: 3 }])
  assert.deepEqual(normalizeStepResults([{ id: 'a', count: 2, extra: true }]), [{ id: 'a', count: 2 }])
  assert.deepEqual(normalizeStepResults({ a: 0, b: 1 }), [{ id: 'a', count: 0 }, { id: 'b', count: 1 }])
  assert.throws(() => normalizeStepResults(null), /must return the number of documents/)
})

test('a database name replaces the one in a connection string and keeps the rest', () => {
  assert.equal(withDatabaseName('postgres://postgres:postgres@127.0.0.1:5432/postgres', 'run_1'), 'postgres://postgres:postgres@127.0.0.1:5432/run_1')
  assert.equal(withDatabaseName('mongodb://127.0.0.1:27017/?replicaSet=rs0', 'run_1'), 'mongodb://127.0.0.1:27017/run_1?replicaSet=rs0')
})

test('the host gets Payload, the adapter, the required @payloadcms peers and the listed dependencies', () => {
  const pluginPackage = {
    peerDependencies: { '@payloadcms/next': '^3.37.0', '@payloadcms/ui': '^3.37.0', payload: '^3.37.0', react: '^19.0.0' },
    peerDependenciesMeta: { '@payloadcms/next': { optional: true } },
  }
  const config = normalizeConfig({ hostDependencies: { '@payloadcms/richtext-lexical': '$payload', react: '19.3.1' } })
  assert.deepEqual(hostDependenciesOf({ adapter: 'postgres', config, payloadVersion: '3.96.0', pluginPackage, withMemoryServer: false }), {
    '@payloadcms/db-postgres': '3.96.0',
    '@payloadcms/richtext-lexical': '3.96.0',
    '@payloadcms/ui': '3.96.0',
    payload: '3.96.0',
    react: '19.3.1',
  })
  const withServer = hostDependenciesOf({ adapter: 'mongodb', config: normalizeConfig({}), payloadVersion: '3.96.0', pluginPackage: {}, withMemoryServer: true })
  assert.deepEqual(Object.keys(withServer).sort(), ['@payloadcms/db-mongodb', 'mongodb-memory-server', 'payload'])
})

// What Drizzle prints for a rename question, without colours, after the selection moved once.
const enumQuestion = `[12:00:00] INFO: Starting migration: generating UP statements...

Is enum_notes_note_priority enum created or renamed from another enum?
❯ + enum_notes_note_priority                     create enum
  ~ enum_notes_priority › enum_notes_note_priority rename enum
Is enum_notes_note_priority enum created or renamed from another enum?
  + enum_notes_note_priority                     create enum
❯ ~ enum_notes_priority › enum_notes_note_priority rename enum`

test('a rename question of Drizzle is read with its choices', () => {
  assert.deepEqual(lastRenameQuestion(enumQuestion), {
    choices: [{ created: true, name: 'enum_notes_note_priority' }, { from: 'enum_notes_priority', to: 'enum_notes_note_priority' }],
    entityType: 'enum',
    key: 'enum  enum_notes_note_priority',
    name: 'enum_notes_note_priority',
    table: null,
  })
  assert.equal(lastRenameQuestion('No schema changes detected'), null)
})

test('a column question names its table', () => {
  const question = lastRenameQuestion(`Is note_title column in notes table created or renamed from another column?
❯ + note_title         create column
  ~ title › note_title rename column[12:00:01] INFO: more output`)
  assert.equal(question.table, 'notes')
  assert.equal(question.entityType, 'column')
  assert.deepEqual(question.choices[1], { from: 'title', to: 'note_title' })
})

test('colours and cursor movement are removed from the output', () => {
  assert.equal(stripAnsi('\x1b[2K\x1b[1G\x1b[1m\x1b[34menum_a\x1b[39m\x1b[22m'), 'enum_a')
})

test('an answer selects its choice, and also answers the reverse question of the down migration', () => {
  const answers = normalizePromptAnswers([{ name: 'enum_notes_note_priority', renamedFrom: 'enum_notes_priority' }])
  assert.deepEqual(chooseAnswer(lastRenameQuestion(enumQuestion), answers), { index: 1 })
  const reverse = lastRenameQuestion(`Is enum_notes_priority enum created or renamed from another enum?
❯ + enum_notes_priority                          create enum
  ~ enum_notes_note_priority › enum_notes_priority rename enum`)
  assert.deepEqual(chooseAnswer(reverse, answers), { index: 1 })
  assert.deepEqual(chooseAnswer(lastRenameQuestion(enumQuestion), normalizePromptAnswers([{ created: true, name: 'enum_notes_note_priority' }])), { index: 0 })
})

test('a question without an answer, or with an answer that is not a choice, is an error that says what to add', () => {
  const question = lastRenameQuestion(enumQuestion)
  assert.match(chooseAnswer(question, []).error, /"promptAnswers" in upgrade-test\/config.json, for example \{"name": "enum_notes_note_priority", "renamedFrom": "<old name>"\}/)
  assert.match(chooseAnswer(question, []).error, /choices are: create enum_notes_note_priority; rename enum_notes_priority › enum_notes_note_priority/)
  assert.match(chooseAnswer(question, normalizePromptAnswers([{ name: 'enum_notes_note_priority', renamedFrom: 'enum_other' }])).error, /None of them is the answer/)
})

test('promptAnswers are checked', () => {
  assert.deepEqual(normalizeConfig({}).promptAnswers, [])
  assert.throws(() => normalizePromptAnswers({}), /must be a list/)
  assert.throws(() => normalizePromptAnswers([{ name: 'a' }]), /either "renamedFrom" or "created": true/)
  assert.throws(() => normalizePromptAnswers([{ created: true, name: 'a', renamedFrom: 'b' }]), /either/)
  assert.deepEqual(normalizePromptAnswers([{ name: 'a', renamedFrom: 'b', table: 't' }]), [{ created: false, name: 'a', renamedFrom: 'b', table: 't' }])
})
