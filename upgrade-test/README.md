# Upgrade test

One test that every xtr-dev Payload plugin runs: a database that a published version of the plugin filled is upgraded with the build of the checkout, the way a host application does it.

The tests of a plugin start on empty databases. They cannot show a migration that fails on existing rows, or code that fails on documents an earlier version stored. This test can.

## What a run does

A run covers one plugin, one database adapter and one mode.

| Mode | Adapters | How the schema changes |
|---|---|---|
| `migrations` | SQLite, Postgres | `payload migrate:create` and `payload migrate`, with `NODE_ENV=production` |
| `push` | SQLite, Postgres | Payload pushes the schema when it starts, with `NODE_ENV=development` |
| `start` | MongoDB | There is no schema to change. Payload starts on the old data. |

For each version to upgrade from, the run goes through these phases. A failure names the phase it happened in.

| Phase | What happens |
|---|---|
| `prepare` | The checkout is packed with `pnpm pack`. The old version is fetched with `npm pack`. |
| `install-old` | A host application is created in a temporary folder: Payload, the database adapter and the old version of the plugin. |
| `schema-old` | The old version creates the schema: `migrate:create` and `migrate`, or a first start. |
| `seed` | The seed of the plugin runs with the old version. |
| `install-build` | The build replaces the old version in the host application. |
| `upgrade-schema` | `migrate:create` and `migrate`, or a start. The generated migration is checked. |
| `before-steps` | The `beforeSteps` checks of the plugin run, if it has any. |
| `upgrade-steps` | The upgrade steps of the plugin run, if it has any. None may be pending afterwards. |
| `assert` | The assertions of the plugin run. |
| `second-run-schema` | `migrate:create` must find no schema change and `migrate` must run nothing. |
| `second-run-steps` | The upgrade steps run again and must change nothing. |
| `second-run-assert` | The assertions run again. The schema must be the same as after the first run. |

The migration that `migrate:create` generates for the upgrade must hold the changes of the plugin only. A migration that creates a table the old version already had fails the run.

MongoDB is always a replica set, because only then does the MongoDB adapter of Payload use transactions.

## What a plugin supplies

A folder `upgrade-test/` in the plugin repository. The runner copies it into the host application, so the scripts import the plugin by its package name and get the version that is installed at that moment.

| File | Purpose |
|---|---|
| `config.json` | Adapters, versions to upgrade from, extra dependencies of the host. |
| `host-config.mjs` | How a host adds the plugin to its Payload config. |
| `seed.mjs` | Stores data with the old version. |
| `assert.mjs` | Checks the data with the build. |
| `steps.mjs` | Optional. The upgrade steps of the plugin. |
| `run.mjs` | Copied from `callers/upgrade-test/run.mjs`. Downloads the runner and starts it. |

### `config.json`

```json
{
  "adapters": ["sqlite", "postgres", "mongodb"],
  "from": ["latest", { "version": "0.16.0", "scenario": "one-call" }],
  "hostDependencies": { "@payloadcms/richtext-lexical": "$payload" },
  "forbidTableRebuild": true,
  "promptAnswers": [{ "name": "enum_products_product_status", "renamedFrom": "enum_products_status" }]
}
```

- `adapters`: the adapters the plugin supports. Default `["sqlite"]`.
- `from`: the versions to upgrade from. Default `["latest"]`, the `latest` dist-tag on npm. Add a version number when a seed needs data that only that version could write. An entry can be an object with a `scenario`, a label the scripts read, to upgrade from one version in two ways.
- `hostDependencies`: packages the host needs besides Payload, the adapter and the plugin. `"$payload"` stands for the Payload version of the host. The `@payloadcms/*` packages that the plugin requires as peers are added at that version without being listed.
- `promptAnswers`: the answers to the question of Drizzle whether a name is created or renamed. See [Renames on Postgres](#renames-on-postgres).
- `forbidTableRebuild`: fail when the upgrade migration rebuilds a table on SQLite (`__new_<table>`). A rebuild fails when the same release also adds columns to that table.

### `host-config.mjs`

The default export returns a part of a Payload config. The runner adds a `users` collection, the database and a secret.

```js
import { myPlugin } from '@xtr-dev/payload-my-plugin'

export default ({ installed }) => ({
  plugins: [myPlugin(installed.build ? { newOption: true } : {})],
})
```

It receives `adapter`, `mode`, `from` (`{ spec, version, scenario }`), `build` (`{ version }`), `installed` (`{ version, build }`, where `build` says whether the build is installed), `run` (1 or 2) and `variant` (see `startPayload` below).

### `seed.mjs`

The default export runs with the old version installed.

```js
export default async ({ payload, from, state, skip }) => {
  const note = await payload.create({ collection: 'notes', data: { title: 'From the old version' } })
  state.noteId = note.id
}
```

`state` is an object that is saved as JSON and handed to every later script. Call `skip('reason')` when the old version cannot be upgraded from, for example because it does not have the collection the test is about. The run then ends as skipped, which is not a failure.

### `assert.mjs`

The default export runs with the build installed, after the upgrade steps. The optional export `beforeSteps` runs after the schema upgrade and before the upgrade steps.

Both run twice. `run` is 1 for the upgrade and 2 for the second run, when nothing may be left to do. Keep checks that write data to the first run.

Besides what the seed receives, they get:

- `migration`: `{ name, up, down }` of the migration that `migrate:create` generated for the upgrade, or `null` when there was none.
- `steps`: `{ output, results }` of the upgrade steps. `results` is what `run` returned, or `null` when a migration file ran the steps. `output` is what the command printed.
- `startPayload(variant)`: starts a second Payload on the same database. `variant` is passed to `host-config.mjs`, for a check that needs the plugin with other options.
- `pluginDirectory`: the checkout of the plugin, to read a file such as `UPGRADING.md`.

### `steps.mjs`

For a plugin with upgrade steps: one-off changes to stored data that a release asks hosts to run.

```js
import { getUpgradeStatus, runUpgradeSteps } from '@xtr-dev/payload-my-plugin'

// The ids of the steps that still have work. Must be empty after the steps ran.
export const pending = async ({ payload }) => (await getUpgradeStatus(payload)).pendingSteps

// Runs the steps and returns how many documents each one changed.
export const run = async ({ payload }) => runUpgradeSteps(payload, { trigger: 'script' })

// Optional: the migration file a host with migrations writes to run the steps.
export const migration = ({ adapter }) => ({ name: 'run_upgrade_steps', source: '...' })
```

`run` returns a list of `{ id, count }`, an object of counts by id, or one number. In `push` and `start` mode the runner calls it for the upgrade. In every mode it calls it for the second run, where every count must be 0.

With a `migration` export, `migrations` mode runs the steps the way a host with migrations does: the runner creates an empty migration with that `name`, writes `source` into it and runs `payload migrate`. Return `runWithSchemaMigration: true` to run it in the same `payload migrate` as the schema migration, as on a deploy. `beforeSteps` is not called then. `migration` is called without `payload`.

The runner knows nothing about how a plugin tracks its steps. These three functions are the whole interface.

## Running it

Add the script to the plugin's `package.json`:

```json
"test:upgrade": "pnpm build && node upgrade-test/run.mjs"
```

```bash
pnpm test:upgrade                                # SQLite, both modes
pnpm test:upgrade --mode push                    # one mode
pnpm test:upgrade --from 0.16.0                  # one version or scenario from config.json
DATABASE_ADAPTER=mongodb pnpm test:upgrade       # starts an in-memory replica set
DATABASE_ADAPTER=postgres pnpm test:upgrade      # starts a Postgres container with Docker
DATABASE_ADAPTER=postgres DATABASE_URI=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test:upgrade
```

Other options: `--adapter` (instead of `DATABASE_ADAPTER`), `--payload <version>` (or `PAYLOAD_VERSION`) for the Payload version of the host, `--tarball <file>` to test a tarball instead of packing the checkout, and `--keep` to keep the host application for a look afterwards.

The run needs Node.js, npm, pnpm and the npm registry. On Linux and macOS.

With `DATABASE_URI`, the run creates a database of its own on that server and drops it afterwards. The Postgres user must be allowed to create databases. A MongoDB URL must name a replica set.

The Payload version of the host is the one installed in the checkout, so run `pnpm install` first.

The host application is installed without install scripts (`pnpm install --ignore-scripts`). A package that only works after its install script ran, such as `sharp`, cannot be used in the scripts of the test.

### In CI

Copy `callers/upgrade-test.yml` into the plugin's `.github/workflows/`. It calls `plugin-upgrade-test.yml`, which reads `config.json` and starts one job per adapter and mode, with a Postgres service or a MongoDB replica set where needed. A failed job names the phase in its summary.

Inputs: `working-directory`, `node-version`, `pnpm-version`, `payload-version`, `install`, `build` and `runner-ref`.

## Renames on Postgres

When a release gives an enum, a table or a column a new name, Drizzle cannot tell a rename from a new name. On Postgres, `payload migrate:create` and the schema push at the start of Payload then ask, for example:

```
Is enum_products_product_status enum created or renamed from another enum?
❯ + enum_products_product_status                        create enum
  ~ enum_products_status › enum_products_product_status rename enum
```

A host answers it in a terminal. The test has no terminal, so the plugin lists the answer that its `UPGRADING.md` tells hosts to give:

```json
"promptAnswers": [
  { "name": "enum_products_product_status", "renamedFrom": "enum_products_status" }
]
```

- `name` is the name in the question. `renamedFrom` selects the rename from that name. `"created": true` selects the first choice, a new name.
- `table` is optional. It limits an answer for a column to the column of that table.
- An answer with `renamedFrom` also answers the reverse question. `migrate:create` asks it while it writes the `down` function of the migration: whether `enum_products_status` is created or renamed from `enum_products_product_status`.

The runner answers in the phase `upgrade-schema` only. It reads the question from the output of the command and selects the choice with the arrow keys and Enter, as a person does. The output shows each answer as `[upgrade test] Answered: ...`. A question without an answer, or with an answer that is not one of the choices, fails the run with the question and the choices. A question in any other phase fails the run as well, because the second run must find nothing to rename.

Check the result in `assert.mjs`. `migration.up` holds the rename, for example `ALTER TYPE "public"."enum_products_status" RENAME TO "enum_products_product_status"`, and the data in the renamed enum is still there.

The answer goes to the question and not to the database. A SQL statement that renames the enum before `migrate:create` would not avoid the question: `migrate:create` compares the schema with the snapshot of the last migration file, not with the database.

## When there is nothing to upgrade from

- The plugin has no published version (`latest` does not exist on npm): the run prints `SKIPPED` and ends with exit code 0.
- The seed calls `skip('reason')`: the same.

A version number in `from` that does not exist on npm is a failure in the phase `prepare`.

## A fault in the schema push of Payload on SQLite

When a version adds a collection, the second start of Payload in development fails once on `index ... already exists`, with or without a plugin (seen with Payload 3.96). The first start adds a column to `payload_locked_documents_rels`, the second rebuilds that table to add the foreign key and creates its indexes twice. The third start is fine.

The runner accepts this one failure in `push` mode on SQLite, starts Payload again and says so in the result. Any other failure of a start fails the run.

## Working on the runner

`runner.mjs` is one file without dependencies, so that a plugin can download it and CI can check out that file alone.

```bash
node --test upgrade-test/runner.test.mjs         # unit tests
cd upgrade-test/fixture/plugin && node ../../runner.mjs --adapter sqlite
node upgrade-test/self-test-outcomes.mjs         # the failure and skip messages
```

`fixture/` holds a small plugin in two versions: `v1` is the old version and `plugin` the checkout. The workflow `upgrade-test-self-test.yml` runs the reusable workflow on it, on every adapter and mode.
