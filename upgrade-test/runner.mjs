#!/usr/bin/env node

// Upgrade test for a Payload plugin: a host application is installed with a version of the
// plugin that is already published, its database gets a schema and data from that version,
// and then the plugin is replaced by the build of the checkout and upgraded the way a host
// does it. The plugin's tests start on empty databases, so only a run like this one shows a
// schema change or a data change that fails on what an earlier version stored.
//
// One run covers one plugin, one database adapter and one mode:
//
//   migrations  SQLite, Postgres. The schema changes through `payload migrate:create` and
//               `payload migrate` with NODE_ENV=production, as on a deployed host.
//   push        SQLite, Postgres. Payload pushes the schema when it starts with
//               NODE_ENV=development, as on a developer's machine.
//   start       MongoDB, which has no schema to migrate: Payload starts on the old data.
//
// The plugin supplies its side in a folder `upgrade-test/` (see upgrade-test/README.md in
// the repository of this file): how to add the plugin to a Payload config, a seed that runs
// with the old version, assertions that run with the build, and optionally its upgrade steps.
//
// Needs Node.js, npm and pnpm. Postgres needs either DATABASE_URI (a server on which the
// user may create databases) or Docker. MongoDB needs either DATABASE_URI (a replica set)
// or nothing: an in-memory replica set is started.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The modes each adapter is tested in, in the order a run without `--mode` goes through them. */
export const MODES = {
  mongodb: ['start'],
  postgres: ['migrations', 'push'],
  sqlite: ['migrations', 'push'],
}

const ADAPTER_PACKAGES = {
  mongodb: '@payloadcms/db-mongodb',
  postgres: '@payloadcms/db-postgres',
  sqlite: '@payloadcms/db-sqlite',
}

// Installed into the host when no MongoDB server is given. The server binary it downloads on
// first use is chosen by the package, or by MONGOMS_VERSION when that is set.
const MONGODB_MEMORY_SERVER_VERSION = '12.0.0'

/**
 * The phases of a run, in order. A failure is reported with the name of the phase it
 * happened in, so these names are what a contributor searches the documentation for.
 */
export const PHASES = {
  prepare: 'pack the build and resolve the version to upgrade from',
  'install-old': 'install the host application with the old version of the plugin',
  'schema-old': 'create the schema with the old version',
  seed: "run the plugin's seed with the old version",
  'install-build': 'replace the old version with the build',
  'upgrade-schema': 'bring the schema up to date with the build',
  'before-steps': "run the plugin's checks before its upgrade steps",
  'upgrade-steps': "run the plugin's upgrade steps",
  assert: "run the plugin's assertions on the upgraded data",
  'second-run-schema': 'repeat the schema upgrade, which must find nothing to do',
  'second-run-steps': 'repeat the upgrade steps, which must change nothing',
  'second-run-assert': 'repeat the assertions',
}

/** Ends a run that cannot happen, such as the first release of a plugin. Not a failure. */
class Skip extends Error {}

/**
 * Reads the arguments of the command line. `--plugin` is the checkout of the plugin
 * (default: the current directory); the other options narrow or pin what is run.
 */
export const parseArguments = (argv, env = {}) => {
  const options = {
    adapter: env.DATABASE_ADAPTER || 'sqlite',
    command: 'run',
    from: null,
    keep: false,
    mode: null,
    payload: env.PAYLOAD_VERSION || null,
    plugin: '.',
    tarball: null,
  }
  const rest = [...argv]
  if (rest[0] && !rest[0].startsWith('--')) {
    options.command = rest.shift()
  }
  while (rest.length > 0) {
    const flag = rest.shift()
    if (flag === '--keep') {
      options.keep = true
      continue
    }
    const name = flag.startsWith('--') ? flag.slice(2) : ''
    if (!['adapter', 'from', 'mode', 'payload', 'plugin', 'tarball'].includes(name)) {
      throw new Error(`Unknown argument "${flag}"`)
    }
    if (rest.length === 0) {
      throw new Error(`"${flag}" needs a value`)
    }
    options[name] = rest.shift()
  }
  if (!['matrix', 'run'].includes(options.command)) {
    throw new Error(`Unknown command "${options.command}" (expected "run" or "matrix")`)
  }
  return options
}

/**
 * Checks `upgrade-test/config.json` of a plugin and fills in the defaults.
 *
 * An entry of `from` is a version to upgrade from: "latest" (the `latest` dist-tag on npm),
 * a version number, or `file:<path>` for a folder or tarball relative to the plugin (used by
 * this repository's own fixture, which is not published). As an object it can carry a
 * `scenario`, a label the plugin's scripts read to do the same upgrade in another way.
 */
export const normalizeConfig = (raw) => {
  const config = raw ?? {}
  const adapters = config.adapters ?? ['sqlite']
  if (!Array.isArray(adapters) || adapters.length === 0 || adapters.some((adapter) => !MODES[adapter])) {
    throw new Error(`"adapters" must list one or more of ${Object.keys(MODES).sort().join(', ')}`)
  }
  const entries = config.from ?? ['latest']
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('"from" must list at least one version, for example ["latest"]')
  }
  const from = entries.map((entry) => {
    const { scenario = null, version } = typeof entry === 'string' ? { version: entry } : (entry ?? {})
    if (typeof version !== 'string' || version === '') {
      throw new Error('Every entry of "from" must be a version, or an object with a "version"')
    }
    return { scenario, version }
  })
  const hostDependencies = config.hostDependencies ?? {}
  if (typeof hostDependencies !== 'object' || Array.isArray(hostDependencies)) {
    throw new Error('"hostDependencies" must be an object of package names and versions')
  }
  return { adapters, forbidTableRebuild: config.forbidTableRebuild === true, from, hostDependencies, promptAnswers: normalizePromptAnswers(config.promptAnswers) }
}

/**
 * Checks the `promptAnswers` of a config: the answers to Drizzle's question whether a name
 * in the new schema is created or renamed. Each is `{ name, renamedFrom }` or
 * `{ name, created: true }`, with an optional `table` for a column.
 */
export const normalizePromptAnswers = (raw) => {
  const answers = raw ?? []
  if (!Array.isArray(answers)) {
    throw new Error('"promptAnswers" must be a list, for example [{ "name": "enum_notes_note_priority", "renamedFrom": "enum_notes_priority" }]')
  }
  return answers.map((answer) => {
    const { created, name, renamedFrom, table } = answer ?? {}
    const nameOk = typeof name === 'string' && name !== ''
    const oneChoice = (typeof renamedFrom === 'string' && renamedFrom !== '') !== (created === true)
    if (!nameOk || !oneChoice || (table !== undefined && typeof table !== 'string')) {
      throw new Error(`Every entry of "promptAnswers" needs a "name" and either "renamedFrom" or "created": true (got ${JSON.stringify(answer)})`)
    }
    return { created: created === true, name, renamedFrom: renamedFrom ?? null, table: table ?? null }
  })
}

/** The adapter and mode combinations a plugin is tested in, as a GitHub Actions matrix. */
export const matrixOf = (config) => ({
  include: config.adapters.flatMap((adapter) => MODES[adapter].map((mode) => ({ adapter, mode }))),
})

/** The label of a `from` entry in messages, with its scenario when it has one. */
export const describeFrom = ({ scenario, version }) => (scenario ? `${version} (scenario ${scenario})` : version)

/** The body of the `up` function of a migration file that Payload generated. */
export const upOf = (source) => {
  const start = source.indexOf('export async function up')
  const end = source.indexOf('export async function down')
  return start === -1 ? '' : source.slice(start, end === -1 ? undefined : end)
}

/**
 * The names of the tables an SQL text creates. Postgres quotes names with double quotes
 * and SQLite with backticks, which a migration file escapes because its SQL is in a
 * template literal.
 */
export const createdTables = (sql) =>
  [...sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)? \\?[`"]([^`"\\]+)/g)].map((match) => match[1])

/**
 * What is wrong with the migration that `payload migrate:create` generated for the upgrade.
 *
 * It must hold the changes of the plugin only. A migration that creates a table the old
 * version already had is a migration of the whole schema: Payload did not see the existing
 * migrations, and a host would fail on "table already exists".
 *
 * A table rebuild (SQLite copies a table into `__new_<table>` when a column's definition
 * changes) is reported as a problem only when the plugin forbids it: the copy statement
 * selects the new columns from the old table, so a rebuild fails when the same release also
 * adds columns to that table.
 */
export const upgradeMigrationProblems = ({ forbidTableRebuild, initialUp, upgradeUp }) => {
  const problems = []
  const existing = new Set(createdTables(initialUp))
  const again = createdTables(upgradeUp).filter((table) => existing.has(table))
  if (again.length > 0) {
    problems.push(`it creates tables the old version already had (${again.join(', ')}), so it is a migration of the whole schema and not of the plugin's changes`)
  }
  const rebuilt = createdTables(upgradeUp).filter((table) => table.startsWith('__new_'))
  if (forbidTableRebuild && rebuilt.length > 0) {
    problems.push(`it rebuilds tables (${rebuilt.join(', ')}), which upgrade-test/config.json forbids with "forbidTableRebuild"`)
  }
  return problems
}

/** Removes the escape sequences for colours and cursor movement from terminal output. */
export const stripAnsi = (text) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b[@-_]/g, '')

/**
 * The last question in `text` (output without escape sequences) in which Drizzle asks
 * whether a name of the new schema is created or renamed, or null. Drizzle asks it for
 * enums, tables, columns, schemas and other entities, both when `payload migrate:create`
 * compares the schema with the last migration and when a schema push compares it with the
 * database. It lists the choices one per line, the first one selected:
 *
 *   Is enum_notes_note_priority enum created or renamed from another enum?
 *   ❯ + enum_notes_note_priority                     create enum
 *     ~ enum_notes_priority › enum_notes_note_priority rename enum
 *
 * `key` tells one question from another: Drizzle prints a question again each time the
 * selection moves.
 */
export const lastRenameQuestion = (text) => {
  const questions = [...text.matchAll(/Is (\S+) (?:column in (\S+) table|(\w+)) created or renamed from another \w+\?\n/g)]
  const last = questions.at(-1)
  if (!last) {
    return null
  }
  const [, name, table = null, entityType = 'column'] = last
  const choices = []
  for (const line of text.slice(last.index + last[0].length).split('\n')) {
    const choice = line.match(/^(?:❯ | {2})([+~]) (\S+)(?: › (\S+))?\s+(?:create|rename) \w+/)
    if (!choice) {
      break
    }
    choices.push(choice[1] === '+' ? { created: true, name: choice[2] } : { from: choice[2], to: choice[3] })
  }
  return { choices, entityType, key: `${entityType} ${table ?? ''} ${name}`, name, table }
}

/** A choice of a question as Drizzle shows it. */
const describeChoice = (choice) => (choice.created ? `create ${choice.name}` : `rename ${choice.from} › ${choice.to}`)

/**
 * Which choice of a Drizzle question to select, from the plugin's `promptAnswers`: `{ index }`
 * (0 is the first choice), or `{ error }` when no answer fits.
 *
 * An answer `{ name, renamedFrom }` also answers the reverse question. `payload
 * migrate:create` compares the schemas a second time for the `down` function of the
 * migration, and then asks whether `renamedFrom` is created or renamed from `name`.
 */
export const chooseAnswer = (question, answers) => {
  const fits = (answer) => answer.table === null || answer.table === question.table
  const direct = answers.find((answer) => answer.name === question.name && fits(answer))
  const reverse = answers.find((answer) => answer.renamedFrom === question.name && fits(answer))
  let index = -1
  if (direct?.created) {
    index = question.choices.findIndex((choice) => choice.created)
  } else if (direct) {
    index = question.choices.findIndex((choice) => choice.from === direct.renamedFrom && choice.to === question.name)
  } else if (reverse) {
    index = question.choices.findIndex((choice) => choice.from === reverse.name && choice.to === question.name)
  }
  if (index !== -1) {
    return { index }
  }
  const asked = `Drizzle asks whether the ${question.entityType} ${question.name}${question.table ? ` of the table ${question.table}` : ''} is created or renamed. The choices are: ${question.choices.map(describeChoice).join('; ')}.`
  if (direct || reverse) {
    return { error: `${asked} None of them is the answer in "promptAnswers" of upgrade-test/config.json: ${JSON.stringify(direct ?? reverse)}.` }
  }
  return {
    error: `${asked} The test cannot answer it. Add the answer a host gives to "promptAnswers" in upgrade-test/config.json, for example {"name": "${question.name}", "renamedFrom": "<old name>"} or {"name": "${question.name}", "created": true}.`,
  }
}

/** Whether the output of `payload migrate` shows that it ran a migration. */
export const ranAMigration = (output) => /Migrating: /.test(output)

/** Whether the output of `payload migrate:create` says the schema needs no migration. */
export const foundNoSchemaChanges = (output) => /No schema changes detected/.test(output)

/**
 * What an upgrade steps `run` returned, as a list of `{ id, count }`. A plugin may return
 * that list, one number, or an object of counts by step id.
 */
export const normalizeStepResults = (value) => {
  if (typeof value === 'number') {
    return [{ id: 'steps', count: value }]
  }
  if (Array.isArray(value)) {
    return value.map(({ count, id }) => ({ id: String(id), count: Number(count) }))
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([id, count]) => ({ id, count: Number(count) }))
  }
  throw new Error('The "run" export of upgrade-test/steps.mjs must return the number of documents each step changed')
}

/** A connection string for another database on the same server. */
export const withDatabaseName = (uri, name) => {
  const url = new URL(uri)
  url.pathname = `/${name}`
  return url.toString()
}

const log = (line) => process.stdout.write(`${line}\n`)

/**
 * Runs a command and returns its exit code and what it printed, which is also passed on to
 * this process as it comes. A command that is still running after the time limit is stopped
 * and counts as failed.
 *
 * Standard input is closed: `payload migrate:create` asks a question when it finds nothing
 * to do, Drizzle asks one before a push that loses data, and a test must never wait for an
 * answer.
 *
 * With `answer`, standard input is a pipe instead, for the schema upgrade of a plugin that
 * renames something. When Drizzle asks whether a name is created or renamed, `answer` gets
 * the question (see `lastRenameQuestion`) and returns `{ index }` of the choice to select,
 * or `{ error }`. The choice is selected the way a person does it, with the down arrow key
 * and Enter. With an error, the command is stopped and `unanswered` holds the error. Any
 * other question closes standard input, which is the same as no answer.
 */
const execute = (command, args, { answer = null, cwd, env = {}, quiet = false, timeoutMs = 10 * 60 * 1000 }) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: [answer ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    let output = ''
    // For `answer`: the output without escape sequences, the questions answered so far, and
    // the error of a question that has no answer.
    let plain = ''
    const answered = new Set()
    let unanswered = null
    let settle = null
    const type = (keys) => {
      if (keys.length === 0 || child.stdin.destroyed) {
        return
      }
      child.stdin.write(keys[0])
      // One key per write: the keypress reader of Node.js parses an escape sequence that
      // comes in one piece, and a pause lets Drizzle draw the moved selection.
      setTimeout(() => type(keys.slice(1)), 100)
    }
    const respond = () => {
      const question = lastRenameQuestion(plain)
      if (question && !answered.has(question.key)) {
        answered.add(question.key)
        const choice = answer(question)
        if (choice.error) {
          unanswered = choice.error
          child.kill('SIGKILL')
          return
        }
        log(`\n[upgrade test] Answered: ${describeChoice(question.choices[choice.index])}`)
        type([...Array(choice.index).fill('\x1b[B'), '\r'])
        return
      }
      // A question of Payload itself (the `prompts` package marks it with "?"), such as
      // whether to write an empty migration or to accept a push that loses data.
      if (/^\? .+›/m.test(plain)) {
        child.stdin.end()
      }
    }
    const collect = (chunk) => {
      output += chunk
      if (!quiet) {
        process.stdout.write(chunk)
      }
      if (answer) {
        plain += stripAnsi(String(chunk))
        // A question and its choices can come in more than one chunk. Drizzle waits for
        // the answer, so the output is read once it has been quiet for a moment.
        clearTimeout(settle)
        settle = setTimeout(respond, 300)
      }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.stdin?.on('error', () => {})
    const timer = setTimeout(() => {
      output += `\nStopped after ${timeoutMs / 1000} seconds without finishing.\n`
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      clearTimeout(settle)
      resolve({ code: 1, output: `${output}\n${error.message}`, unanswered })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      clearTimeout(settle)
      resolve({ code: code ?? 1, output, unanswered })
    })
  })

/**
 * The error for a command that stopped at a question of Drizzle that nobody answered. Used
 * outside the schema upgrade, where the runner answers no question.
 */
const unansweredQuestionIn = (output) => {
  const question = lastRenameQuestion(stripAnsi(output))
  return question
    ? `Drizzle asked whether the ${question.entityType} ${question.name} is created or renamed, outside the schema upgrade, where the test answers no question`
    : null
}

/** Runs a command that has to succeed; its output is the error's detail when it does not. */
const mustRun = async (what, command, args, options) => {
  const { code, output, unanswered } = await execute(command, args, options)
  if (unanswered) {
    throw Object.assign(new Error(unanswered), { output })
  }
  if (code !== 0) {
    const error = new Error(`${what} failed (exit code ${code})`)
    error.output = output
    throw error
  }
  return output
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

// ---------------------------------------------------------------------------------------
// The files of the host application. They are written as they are into the host's folder.
// ---------------------------------------------------------------------------------------

// The Payload config of the host: a users collection, the database of this run, and whatever
// the plugin's upgrade-test/host-config.mjs returns for the version that is installed.
const HOST_PAYLOAD_CONFIG = `import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig } from 'payload'

import hostConfig from './upgrade-test/host-config.mjs'

const directory = path.dirname(fileURLToPath(import.meta.url))
const context = JSON.parse(readFileSync(path.join(directory, 'upgrade-test-context.json'), 'utf8'))

const database = async () => {
  // Schema push is how Payload works in development. It is on in push mode only, so that in
  // migrations mode nothing but the migration files changes the schema.
  const options = { migrationDir: path.join(directory, 'migrations'), push: context.mode === 'push' }
  if (context.adapter === 'postgres') {
    const { postgresAdapter } = await import('@payloadcms/db-postgres')
    return postgresAdapter({ ...options, pool: { connectionString: context.databaseUri } })
  }
  if (context.adapter === 'mongodb') {
    const { mongooseAdapter } = await import('@payloadcms/db-mongodb')
    // Payload then waits at the start until every index exists. Without it the indexes are
    // built in the background, a write right after the start collides with that work, and
    // an index that cannot be built on the old data is only logged.
    return mongooseAdapter({ ensureIndexes: true, url: context.databaseUri })
  }
  const { sqliteAdapter } = await import('@payloadcms/db-sqlite')
  return sqliteAdapter({ ...options, client: { url: context.databaseUri } })
}

/**
 * The host's config. \`variant\` is passed on to the plugin's host-config.mjs, for a check
 * that needs the plugin with other options than the rest of the run.
 */
export const makeConfig = async (variant) => {
  const { context: _context, ...shared } = context
  const fragment = (await hostConfig({ ...shared, variant })) ?? {}
  const collections = fragment.collections ?? []
  return buildConfig({
    admin: { user: 'users' },
    graphQL: { disable: true },
    secret: 'upgrade-test-secret-0123456789abcdef',
    telemetry: false,
    typescript: { autoGenerate: false },
    ...fragment,
    collections: collections.some((collection) => collection.slug === 'users')
      ? collections
      : [{ slug: 'users', auth: true, fields: [] }, ...collections],
    db: await database(),
  })
}

export default await makeConfig(undefined)
`

// Starts Payload in the host and calls one function of the plugin's upgrade-test scripts.
// What the function returns, the state the scripts share and a snapshot of the schema go
// back to the runner through upgrade-test-result.json.
const HOST_HOOK = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const directory = path.dirname(fileURLToPath(import.meta.url))
const context = JSON.parse(readFileSync(path.join(directory, 'upgrade-test-context.json'), 'utf8'))
const stateFile = path.join(directory, 'upgrade-test-state.json')
const [hook] = process.argv.slice(2)

const HOOKS = {
  assert: ['assert.mjs', 'default'],
  'before-steps': ['assert.mjs', 'beforeSteps'],
  drop: [null, null],
  seed: ['seed.mjs', 'default'],
  start: [null, null],
  'steps-migration': ['steps.mjs', 'migration'],
  'steps-pending': ['steps.mjs', 'pending'],
  'steps-run': ['steps.mjs', 'run'],
}

class SkipRequested extends Error {}

/**
 * The tables, columns and indexes of the database, to compare before and after the second
 * run of the upgrade. MongoDB has no schema to compare.
 */
const schemaOf = async (payload) => {
  const rows = async (raw) => (await payload.db.execute({ drizzle: payload.db.drizzle, raw })).rows
  if (context.adapter === 'sqlite') {
    return rows("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
  }
  if (context.adapter === 'postgres') {
    return {
      columns: await rows('SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name, column_name'),
      indexes: await rows('SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() ORDER BY tablename, indexname'),
    }
  }
  return null
}

const result = { exists: false, schema: null, skip: null, value: null }
const [file, exportName] = HOOKS[hook]
const started = []
try {
  const modulePath = file && path.join(directory, 'upgrade-test', file)
  const hookFunction = modulePath && existsSync(modulePath) ? (await import(pathToFileURL(modulePath).href))[exportName] : undefined
  result.exists = typeof hookFunction === 'function'
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}
  const hookContext = {
    ...context.context,
    skip: (reason) => {
      throw new SkipRequested(reason)
    },
    state,
  }

  // The file of a migration is asked for before the schema is migrated, so that hook runs
  // without Payload. Every other hook gets a started Payload.
  if (hook === 'steps-migration') {
    result.value = result.exists ? ((await hookFunction(hookContext)) ?? null) : null
  } else if (result.exists || file === null) {
    const { BasePayload } = await import('payload')
    const { default: config, makeConfig } = await import('./payload.config.js')
    // Not \`getPayload\`: it keeps one instance per process, and on older Payload versions
    // ignores the key that would make a second one.
    const start = async (startConfig) => {
      const instance = await new BasePayload().init({ config: startConfig })
      started.push(instance)
      return instance
    }
    const payload = await start(config)
    if (hook === 'drop') {
      await payload.db.connection.dropDatabase()
    } else if (hook === 'start') {
      result.schema = await schemaOf(payload)
    } else {
      result.value = (await hookFunction({ ...hookContext, payload, startPayload: async (variant) => start(await makeConfig(variant)) })) ?? null
      result.schema = await schemaOf(payload)
    }
  }
  writeFileSync(stateFile, JSON.stringify(state, null, 2))
} catch (error) {
  if (!(error instanceof SkipRequested)) {
    console.error(error)
    process.exit(1)
  }
  result.skip = error.message || 'no reason given'
}
writeFileSync(path.join(directory, 'upgrade-test-result.json'), JSON.stringify(result))
for (const instance of started) {
  await instance.db.destroy?.()
}
process.exit(0)
`

// Creates and drops the Postgres database of a run on the server of DATABASE_URI, with the
// Postgres client the adapter brings along.
const HOST_POSTGRES_ADMIN = `import { sql } from '@payloadcms/db-postgres'
import { drizzle } from '@payloadcms/db-postgres/drizzle/node-postgres'

const [action, uri, name] = process.argv.slice(2)
const server = drizzle({ connection: uri })
await server.execute(sql.raw(action === 'create' ? \`CREATE DATABASE "\${name}"\` : \`DROP DATABASE IF EXISTS "\${name}" WITH (FORCE)\`))
await server.$client.end()
`

// ---------------------------------------------------------------------------------------
// Database servers
// ---------------------------------------------------------------------------------------

/**
 * Starts a Postgres server in a Docker container for a run that was given no DATABASE_URI.
 * The container gets a free port of the host and is removed when the run ends.
 */
const startPostgresContainer = async () => {
  const name = `${process.env.UPGRADE_TEST_CONTAINER_PREFIX ?? 'upgrade-test-'}postgres-${process.pid}`
  const docker = (args, options = {}) => execute('docker', args, { cwd: process.cwd(), quiet: true, ...options })
  const started = await docker(['run', '-d', '--name', name, '-e', 'POSTGRES_PASSWORD=postgres', '-p', '127.0.0.1::5432', 'postgres:16'])
  if (started.code !== 0) {
    throw Object.assign(new Error('Could not start a Postgres container. Set DATABASE_URI to a Postgres server, or start Docker.'), { output: started.output })
  }
  const stop = async () => {
    await docker(['rm', '-f', '-v', name])
  }
  try {
    const port = (await docker(['port', name, '5432/tcp'])).output.trim().split('\n')[0].split(':').pop()
    for (let attempt = 0; attempt < 60; attempt += 1) {
      // Asked over TCP: the image starts a temporary server on the socket first, which
      // answers before the real one accepts connections.
      if ((await docker(['exec', name, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1', '-q'])).code === 0) {
        return { stop, uri: `postgres://postgres:postgres@127.0.0.1:${port}/postgres` }
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    throw new Error('The Postgres container did not accept connections within a minute')
  } catch (error) {
    await stop()
    throw error
  }
}

/**
 * The database of one upgrade: where it is, and how to remove it afterwards.
 *
 * MongoDB is always a replica set. Only on a replica set does Payload's MongoDB adapter use
 * transactions, which is how hosted MongoDB runs and where a plugin's writes behave
 * differently from a standalone server.
 */
const provisionDatabase = async ({ adapter, hostDirectory, servers }) => {
  const name = `upgrade_test_${process.pid}_${randomBytes(4).toString('hex')}`
  if (adapter === 'sqlite') {
    return { remove: async () => {}, uri: `file:${path.join(hostDirectory, 'upgrade-test.db')}` }
  }
  if (adapter === 'postgres') {
    if (!servers.postgres) {
      servers.postgres = process.env.DATABASE_URI ? { stop: async () => {}, uri: process.env.DATABASE_URI } : await startPostgresContainer()
    }
    const admin = (action) => mustRun(`${action} the Postgres database`, 'node', ['postgres-admin.mjs', action, servers.postgres.uri, name], { cwd: hostDirectory, quiet: true })
    await admin('create')
    return { remove: () => admin('drop'), uri: withDatabaseName(servers.postgres.uri, name) }
  }
  if (process.env.DATABASE_URI) {
    return { dropWithPayload: true, remove: async () => {}, uri: withDatabaseName(process.env.DATABASE_URI, name) }
  }
  if (!servers.mongodb) {
    const { MongoMemoryReplSet } = createRequire(path.join(hostDirectory, 'package.json'))('mongodb-memory-server')
    const replicaSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    servers.mongodb = { replicaSet, stop: () => replicaSet.stop() }
  }
  return { remove: async () => {}, uri: servers.mongodb.replicaSet.getUri(name) }
}

// ---------------------------------------------------------------------------------------
// One upgrade
// ---------------------------------------------------------------------------------------

/**
 * The version of a package on npm that a `from` entry stands for, and what to hand to
 * `npm pack` to get it. Returns null when the package has no published version.
 */
const resolveFrom = async ({ from, packageName, pluginDirectory }) => {
  if (from.version.startsWith('file:')) {
    return { packSpec: path.resolve(pluginDirectory, from.version.slice('file:'.length)) }
  }
  if (from.version !== 'latest') {
    return { packSpec: `${packageName}@${from.version}` }
  }
  const { code, output } = await execute('npm', ['view', packageName, 'dist-tags.latest'], { cwd: os.tmpdir(), quiet: true })
  if (code !== 0) {
    if (/E404/.test(output)) {
      return null
    }
    throw Object.assign(new Error(`Could not ask npm for the latest version of ${packageName}`), { output })
  }
  const version = output.trim()
  return version ? { packSpec: `${packageName}@${version}` } : null
}

/** The one tarball in a folder that a pack command wrote into. */
const tarballIn = (directory) => {
  const tarballs = readdirSync(directory).filter((file) => file.endsWith('.tgz'))
  if (tarballs.length !== 1) {
    throw new Error(`Expected one tarball in ${directory}, found ${tarballs.length}`)
  }
  return path.join(directory, tarballs[0])
}

/**
 * The Payload version of the host: the one asked for, or the one the plugin develops
 * against (the installed one when the checkout has its dependencies, else the exact version
 * in its devDependencies).
 */
const payloadVersionOf = ({ pluginDirectory, pluginPackage, requested }) => {
  if (requested) {
    return requested
  }
  const installed = path.join(pluginDirectory, 'node_modules', 'payload', 'package.json')
  if (existsSync(installed)) {
    return readJson(installed).version
  }
  const declared = pluginPackage.devDependencies?.payload
  if (declared && /^\d/.test(declared)) {
    return declared
  }
  throw new Error('Could not tell which Payload version to install: pass --payload <version>, or install the plugin\'s dependencies first')
}

/**
 * The dependencies of the host application, apart from the plugin: Payload, the database
 * adapter, the `@payloadcms/*` packages the plugin requires as peers (at the host's Payload
 * version, where a package manager would otherwise pick the newest that fits the range),
 * and what the plugin lists in `hostDependencies`. There the value "$payload" stands for
 * the host's Payload version.
 */
export const hostDependenciesOf = ({ adapter, config, payloadVersion, pluginPackage, withMemoryServer }) => {
  const dependencies = { [ADAPTER_PACKAGES[adapter]]: payloadVersion, payload: payloadVersion }
  for (const name of Object.keys(pluginPackage.peerDependencies ?? {})) {
    if (name.startsWith('@payloadcms/') && !pluginPackage.peerDependenciesMeta?.[name]?.optional) {
      dependencies[name] = payloadVersion
    }
  }
  for (const [name, version] of Object.entries(config.hostDependencies)) {
    dependencies[name] = version === '$payload' ? payloadVersion : version
  }
  if (withMemoryServer) {
    dependencies['mongodb-memory-server'] = MONGODB_MEMORY_SERVER_VERSION
  }
  return dependencies
}

/**
 * Upgrades one database from one version: every phase from installing the old version to
 * the second run. Returns "passed" (with a note in brackets when there is something to
 * know about the run), or "skipped: <reason>" when the plugin's seed said that
 * this version cannot be upgraded from.
 */
const upgradeFrom = async ({ adapter, buildTarball, config, from, hostDirectory, mode, oldTarball, payloadVersion, pluginDirectory, pluginPackage, servers, setPhase }) => {
  const packageName = pluginPackage.name
  const usesMigrations = mode === 'migrations'
  // A deployed host runs with NODE_ENV=production. Schema push only happens outside it.
  const environment = { NODE_ENV: mode === 'push' ? 'development' : 'production', PAYLOAD_CONFIG_PATH: path.join(hostDirectory, 'payload.config.js') }
  const withMemoryServer = adapter === 'mongodb' && !process.env.DATABASE_URI
  const dependencies = hostDependenciesOf({ adapter, config, payloadVersion, pluginPackage, withMemoryServer })

  /** Writes the host's package.json with one build of the plugin and installs it. */
  const install = async (tarball) => {
    writeFileSync(
      path.join(hostDirectory, 'package.json'),
      JSON.stringify({ name: 'upgrade-test-host', private: true, type: 'module', dependencies: { ...dependencies, [packageName]: `file:${tarball}` } }, null, 2),
    )
    // No lockfile is kept, which pnpm refuses on CI unless told otherwise. `--ignore-workspace`
    // keeps a workspace file further up the folder tree out of it. Install scripts are not
    // run: nothing a plugin does in a database needs one, and newer pnpm versions stop an
    // install to ask about them.
    await mustRun('pnpm install in the host application', 'pnpm', ['install', '--no-frozen-lockfile', '--ignore-workspace', '--ignore-scripts'], { cwd: hostDirectory, quiet: true })
    return readJson(path.join(hostDirectory, 'node_modules', ...packageName.split('/'), 'package.json')).version
  }

  setPhase('install-old')
  writeFileSync(path.join(hostDirectory, 'payload.config.js'), HOST_PAYLOAD_CONFIG)
  writeFileSync(path.join(hostDirectory, 'hook.mjs'), HOST_HOOK)
  writeFileSync(path.join(hostDirectory, 'postgres-admin.mjs'), HOST_POSTGRES_ADMIN)
  // The plugin's scripts run from inside the host, so that they import the plugin and
  // Payload from the host's node_modules and not from the checkout.
  cpSync(path.join(pluginDirectory, 'upgrade-test'), path.join(hostDirectory, 'upgrade-test'), { recursive: true })
  const oldVersion = await install(oldTarball)
  log(`Installed ${packageName} ${oldVersion} with Payload ${payloadVersion}`)

  const database = await provisionDatabase({ adapter, hostDirectory, servers })
  const shared = {
    adapter,
    build: { version: pluginPackage.version },
    from: { scenario: from.scenario, spec: from.version, version: oldVersion },
    mode,
    pluginDirectory,
  }
  // What a reader of the result should know about a run that passed.
  const notes = []
  let installed = { build: false, version: oldVersion }
  let run = 1
  // What the hooks are told besides the fields above: the migration the upgrade generated
  // and what running the upgrade steps printed and returned.
  const extra = { migration: null, steps: null }
  const writeContext = () => {
    const forHostConfig = { ...shared, installed, run }
    writeFileSync(
      path.join(hostDirectory, 'upgrade-test-context.json'),
      JSON.stringify({ ...forHostConfig, context: { ...forHostConfig, ...extra }, databaseUri: database.uri }),
    )
  }

  /**
   * Answers Drizzle's questions whether a name is created or renamed, from the plugin's
   * `promptAnswers`. Given to the commands of the schema upgrade only: the old version has
   * nothing to rename, and the second run must find nothing to ask about.
   */
  const answerFromConfig = (question) => chooseAnswer(question, config.promptAnswers)

  /** Calls one function of the plugin's scripts inside the host. */
  const hook = async (name, { answer = null } = {}) => {
    writeContext()
    const resultFile = path.join(hostDirectory, 'upgrade-test-result.json')
    rmSync(resultFile, { force: true })
    const what = name === 'start' ? 'Starting Payload' : `The plugin's ${name} script`
    const { code, output, unanswered } = await execute('node', ['hook.mjs', name], { answer, cwd: hostDirectory, env: environment })
    if (unanswered || code !== 0) {
      throw Object.assign(new Error(unanswered ?? unansweredQuestionIn(output) ?? `${what} failed (exit code ${code})`), { output })
    }
    // Payload ends the process with exit code 0 when a question it asks gets no answer,
    // which is what happens to a schema push that would lose data.
    if (!existsSync(resultFile)) {
      throw Object.assign(new Error(`${what} ended before it was done. Payload asks for confirmation before a schema push with warnings, and the test gives none.`), { output })
    }
    const result = readJson(resultFile)
    if (result.skip) {
      throw new Skip(result.skip)
    }
    return { ...result, output }
  }
  /** Runs a command of the Payload CLI in the host and returns its exit code and output. */
  const payloadCli = (args, { answer = null } = {}) => {
    writeContext()
    return execute('node', [path.join('node_modules', 'payload', 'bin.js'), ...args], { answer, cwd: hostDirectory, env: environment })
  }
  const mustMigrate = async (what) => {
    const { code, output } = await payloadCli(['migrate'])
    if (code !== 0) {
      throw Object.assign(new Error(`${what} failed (exit code ${code})`), { output })
    }
    return output
  }
  const migrationFile = (name) => {
    const directory = path.join(hostDirectory, 'migrations')
    const file = existsSync(directory) ? readdirSync(directory).find((candidate) => candidate.endsWith(`_${name}.ts`)) : undefined
    return file ? path.join(directory, file) : null
  }
  /**
   * Runs `payload migrate:create`. Returns the file it wrote, or null when it found no
   * schema changes (then it asks whether to write an empty file, gets no answer and exits).
   */
  const createMigration = async (name, extraArguments = [], { answer = null } = {}) => {
    const { code, output, unanswered } = await payloadCli(['migrate:create', name, ...extraArguments], { answer })
    if (unanswered) {
      throw Object.assign(new Error(unanswered), { output })
    }
    const file = migrationFile(name)
    if (file) {
      return file
    }
    if (foundNoSchemaChanges(output)) {
      return null
    }
    throw Object.assign(new Error(unansweredQuestionIn(output) ?? `payload migrate:create ${name} wrote no migration (exit code ${code})`), { output })
  }

  try {
    setPhase('schema-old')
    let initialUp = ''
    if (usesMigrations) {
      const initial = await createMigration('initial')
      if (!initial) {
        throw new Error('payload migrate:create found no schema to create with the old version')
      }
      initialUp = upOf(readFileSync(initial, 'utf8'))
      await mustMigrate('payload migrate with the old version')
    } else {
      // In push mode the first start of Payload creates the schema, and on MongoDB the
      // collections and their indexes.
      await hook('start')
    }

    setPhase('seed')
    const seeded = await hook('seed')
    if (!seeded.exists) {
      throw new Error('upgrade-test/seed.mjs is missing or has no default export')
    }

    setPhase('install-build')
    installed = { build: true, version: await install(buildTarball) }
    log(`Installed the build of ${packageName} (${installed.version})`)

    const hasSteps = existsSync(path.join(hostDirectory, 'upgrade-test', 'steps.mjs'))
    /** Asks the plugin which upgrade steps are pending. None may be once the steps ran. */
    const expectNoPendingSteps = async () => {
      const pending = await hook('steps-pending')
      if (!pending.exists) {
        throw new Error('upgrade-test/steps.mjs has no "pending" export')
      }
      const ids = Array.isArray(pending.value) ? pending.value : []
      if (ids.length > 0) {
        throw new Error(`Upgrade steps are still pending after they ran: ${ids.join(', ')}`)
      }
    }
    /** Runs the steps through the plugin's `run` export and returns what each one changed. */
    const runSteps = async () => {
      const ran = await hook('steps-run')
      if (!ran.exists) {
        throw new Error('upgrade-test/steps.mjs has no "run" export')
      }
      const results = normalizeStepResults(ran.value)
      extra.steps = { output: ran.output, results }
      log(`Upgrade steps: ${results.map(({ count, id }) => `${id} changed ${count}`).join(', ') || 'none'}`)
      return results
    }

    /**
     * The first start of Payload with the build, which pushes the schema in push mode.
     *
     * On SQLite one more start can be needed. For a new collection, Payload's schema push
     * first adds a column to a table that links to it, and at the next start rebuilds that
     * table to give the column its foreign key. That push creates the table's indexes
     * twice and fails on "index ... already exists", after the rebuild is done (seen with
     * Payload 3.96; it happens in any project that adds a collection, with or without a
     * plugin). The start after that finds the schema complete. So that one failure is
     * accepted here, and said in the result; any other failure is not.
     */
    const startWithTheBuild = async () => {
      await hook('start', { answer: answerFromConfig })
      if (adapter !== 'sqlite') {
        return
      }
      try {
        await hook('start')
      } catch (error) {
        if (!/index \S+ already exists/.test(error.output ?? '')) {
          throw error
        }
        notes.push('the second start of Payload failed once on "index already exists" while it pushed the schema (a fault of the schema push on SQLite, not of the plugin)')
        log(`\nNOTE: ${notes.at(-1)}. Starting again.`)
        await hook('start')
      }
    }

    // ----- The upgrade -----
    setPhase('upgrade-schema')
    let stepsRanWithSchema = false
    let stepsMigration = null
    if (usesMigrations) {
      const upgrade = await createMigration('upgrade', [], { answer: answerFromConfig })
      if (upgrade) {
        const source = readFileSync(upgrade, 'utf8')
        extra.migration = { down: source.slice(source.indexOf('export async function down')), name: path.basename(upgrade), up: upOf(source) }
        const problems = upgradeMigrationProblems({ forbidTableRebuild: config.forbidTableRebuild, initialUp, upgradeUp: extra.migration.up })
        if (problems.length > 0) {
          throw Object.assign(new Error(`The migration that payload migrate:create generated for the upgrade is not usable: ${problems.join('; ')}`), { output: extra.migration.up })
        }
      } else {
        log('The build needs no schema migration from this version')
      }
      if (hasSteps) {
        stepsMigration = (await hook('steps-migration')).value
      }
      if (stepsMigration?.runWithSchemaMigration) {
        // Migration files are ordered by the second they were created in, and the one with
        // the steps has to come after the one with the schema.
        await new Promise((resolve) => setTimeout(resolve, 1100))
      } else {
        await mustMigrate('payload migrate with the build')
      }
    } else {
      await startWithTheBuild()
    }

    /** Creates the migration file the plugin documents for its steps and runs it. */
    const runStepsMigration = async () => {
      const file = await createMigration(stepsMigration.name, ['--force-accept-warning'])
      if (!file) {
        throw new Error(`payload migrate:create ${stepsMigration.name} --force-accept-warning wrote no file`)
      }
      writeFileSync(file, stepsMigration.source)
      const output = await mustMigrate('payload migrate with the migration that runs the upgrade steps')
      extra.steps = { output, results: null }
    }
    if (stepsMigration?.runWithSchemaMigration) {
      setPhase('upgrade-steps')
      await runStepsMigration()
      stepsRanWithSchema = true
    }

    const upgradeData = async ({ second }) => {
      const phase = (name) => setPhase(second ? `second-run-${name === 'assert' ? 'assert' : 'steps'}` : name)
      if (!stepsRanWithSchema || second) {
        phase('before-steps')
        await hook('before-steps')
      }
      if (hasSteps) {
        phase('upgrade-steps')
        if (second) {
          const changed = (await runSteps()).filter(({ count }) => count !== 0)
          if (changed.length > 0) {
            throw new Error(`The second run of the upgrade steps changed data: ${changed.map(({ count, id }) => `${id} changed ${count}`).join(', ')}`)
          }
        } else if (!stepsRanWithSchema) {
          await (stepsMigration ? runStepsMigration() : runSteps())
        }
        await expectNoPendingSteps()
      }
      phase('assert')
      const asserted = await hook('assert')
      if (!asserted.exists) {
        throw new Error('upgrade-test/assert.mjs is missing or has no default export')
      }
      return asserted.schema
    }
    const schemaAfterUpgrade = await upgradeData({ second: false })

    // ----- The same again, which must find nothing to do -----
    run = 2
    setPhase('second-run-schema')
    if (usesMigrations) {
      const second = await createMigration('second')
      if (second) {
        throw Object.assign(new Error('A second payload migrate:create found schema changes left over after the upgrade'), { output: readFileSync(second, 'utf8') })
      }
      const output = await mustMigrate('The second payload migrate')
      if (ranAMigration(output)) {
        throw Object.assign(new Error('The second payload migrate ran a migration'), { output })
      }
    }
    const schemaAfterSecondRun = await upgradeData({ second: true })
    if (JSON.stringify(schemaAfterSecondRun) !== JSON.stringify(schemaAfterUpgrade)) {
      setPhase('second-run-schema')
      throw Object.assign(new Error('The schema of the database changed during the second run'), {
        output: `after the upgrade:\n${JSON.stringify(schemaAfterUpgrade, null, 1)}\nafter the second run:\n${JSON.stringify(schemaAfterSecondRun, null, 1)}`,
      })
    }
    return notes.length > 0 ? `passed (${notes.join('; ')})` : 'passed'
  } catch (error) {
    if (error instanceof Skip) {
      return `skipped: ${error.message}`
    }
    throw error
  } finally {
    if (database.dropWithPayload) {
      await execute('node', ['hook.mjs', 'drop'], { cwd: hostDirectory, env: environment, quiet: true })
    }
    await database.remove().catch(() => {})
  }
}

/** Adds a section to the summary page of a GitHub Actions job. Does nothing elsewhere. */
const summarize = (markdown) => {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
  }
}

const main = async () => {
  const options = parseArguments(process.argv.slice(2), process.env)
  const pluginDirectory = path.resolve(options.plugin)
  const configFile = path.join(pluginDirectory, 'upgrade-test', 'config.json')
  if (!existsSync(configFile)) {
    throw new Error(`${configFile} does not exist. See upgrade-test/README.md in xtr-dev/.github for what a plugin supplies.`)
  }
  const config = normalizeConfig(readJson(configFile))
  if (options.command === 'matrix') {
    log(JSON.stringify(matrixOf(config)))
    return 0
  }

  const { adapter } = options
  if (!MODES[adapter]) {
    throw new Error(`Unknown adapter "${adapter}" (expected ${Object.keys(MODES).sort().join(', ')})`)
  }
  if (!config.adapters.includes(adapter)) {
    log(`SKIPPED: upgrade-test/config.json does not list the adapter ${adapter}`)
    return 0
  }
  const modes = options.mode ? [options.mode] : MODES[adapter]
  if (modes.some((mode) => !MODES[adapter].includes(mode))) {
    throw new Error(`The adapter ${adapter} has no mode "${options.mode}" (expected ${MODES[adapter].join(' or ')})`)
  }
  const fromEntries = options.from ? config.from.filter((from) => from.version === options.from || from.scenario === options.from) : config.from
  if (fromEntries.length === 0) {
    throw new Error(`upgrade-test/config.json has no "from" entry with the version or scenario "${options.from}"`)
  }

  const pluginPackage = readJson(path.join(pluginDirectory, 'package.json'))
  const workDirectory = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'upgrade-test-'))
  const servers = {}
  const outcomes = []
  let phase = 'prepare'
  let current = null
  const setPhase = (name) => {
    if (name !== phase) {
      log(`\n== [${name}] ${PHASES[name]}`)
    }
    phase = name
  }
  const title = `Upgrade test of ${pluginPackage.name} on ${adapter}`

  try {
    setPhase('prepare')
    const payloadVersion = payloadVersionOf({ pluginDirectory, pluginPackage, requested: options.payload })
    let buildTarball = options.tarball && path.resolve(options.tarball)
    if (!buildTarball) {
      // `pnpm pack` and not `npm pack`: it applies `publishConfig`, which is where the
      // plugins point their exports at dist/ instead of src/.
      mkdirSync(path.join(workDirectory, 'build'))
      await mustRun('pnpm pack of the build', 'pnpm', ['pack', '--pack-destination', path.join(workDirectory, 'build')], { cwd: pluginDirectory, quiet: true })
      buildTarball = tarballIn(path.join(workDirectory, 'build'))
    }

    let count = 0
    for (const from of fromEntries) {
      setPhase('prepare')
      current = { from, mode: null }
      const resolved = await resolveFrom({ from, packageName: pluginPackage.name, pluginDirectory })
      if (!resolved) {
        const reason = `${pluginPackage.name} has no published version to upgrade from (first release)`
        log(`SKIPPED: ${reason}`)
        outcomes.push({ from, mode: modes.join(', '), outcome: `skipped: ${reason}` })
        continue
      }
      count += 1
      const oldDirectory = path.join(workDirectory, `old-${count}`)
      mkdirSync(oldDirectory)
      await mustRun(`npm pack ${resolved.packSpec}`, 'npm', ['pack', resolved.packSpec, '--pack-destination', oldDirectory], { cwd: oldDirectory, quiet: true })
      const oldTarball = tarballIn(oldDirectory)

      for (const mode of modes) {
        current = { from, mode }
        log(`\n==== ${pluginPackage.name}: upgrade from ${describeFrom(from)} to the build, ${adapter}, ${mode} mode`)
        const hostDirectory = path.join(workDirectory, `host-${count}-${mode}`)
        mkdirSync(hostDirectory)
        const outcome = await upgradeFrom({ adapter, buildTarball, config, from, hostDirectory, mode, oldTarball, payloadVersion, pluginDirectory, pluginPackage, servers, setPhase })
        log(outcome.startsWith('passed') ? `\nPASSED: upgrade from ${describeFrom(from)}, ${adapter}, ${mode} mode` : `\nSKIPPED: ${outcome.slice('skipped: '.length)}`)
        outcomes.push({ from, mode, outcome })
        if (!options.keep) {
          rmSync(hostDirectory, { force: true, recursive: true })
        }
      }
    }
    summarize([`### ${title}`, '', '| From | Mode | Result |', '|---|---|---|', ...outcomes.map(({ from, mode, outcome }) => `| ${describeFrom(from)} | ${mode} | ${outcome} |`)].join('\n'))
    log(`\n${title}: ${outcomes.map(({ from, mode, outcome }) => `${describeFrom(from)} ${mode} ${outcome}`).join('; ')}`)
    return 0
  } catch (error) {
    const where = current ? `from ${describeFrom(current.from)}${current.mode ? `, ${current.mode} mode` : ''}` : 'before the first upgrade'
    const output = (error.output ?? '').trim()
    const tail = output.split('\n').slice(-60).join('\n')
    process.stderr.write(
      [
        '',
        `UPGRADE TEST FAILED in phase "${phase}" (${PHASES[phase]})`,
        `  plugin:  ${pluginPackage.name}`,
        `  upgrade: ${where}, ${adapter}`,
        `  reason:  ${error.message}`,
        ...(tail ? ['  output of the failed command (last lines):', tail] : []),
        '',
      ].join('\n'),
    )
    // A programming error (a TypeError, say) has no message that explains itself.
    if (error.constructor !== Error) {
      process.stderr.write(`${error.stack}\n`)
    }
    if (process.env.GITHUB_ACTIONS) {
      log(`::error title=Upgrade test failed in phase ${phase}::${where}, ${adapter}: ${error.message}`)
    }
    summarize(
      [
        `### ${title}: failed in phase \`${phase}\``,
        '',
        `Phase \`${phase}\`: ${PHASES[phase]}.`,
        '',
        `Upgrade ${where}. ${error.message}`,
        ...(tail ? ['', '```', tail.split('\n').slice(-30).join('\n'), '```'] : []),
      ].join('\n'),
    )
    return 1
  } finally {
    for (const server of Object.values(servers)) {
      await server.stop().catch(() => {})
    }
    if (options.keep) {
      log(`Kept ${workDirectory}`)
    } else {
      rmSync(workDirectory, { force: true, recursive: true })
    }
  }
}

// Only when this file is the program that was started, so that the tests can import it.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`UPGRADE TEST FAILED before it started: ${error.message}\n`)
      process.exit(1)
    },
  )
}
