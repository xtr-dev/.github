// The upgrade steps of the fixture, in the three forms the runner knows.
import { backfillSlugs } from '@xtr-dev/upgrade-test-fixture'

// FIXTURE_BREAK is set by the self-test of the runner only, to see a failure being reported.
const broken = (what) => process.env.FIXTURE_BREAK === what

/** The ids of the steps that still have work. */
export const pending = async ({ payload }) => ((await backfillSlugs.check(payload)) > 0 ? ['backfill-slugs'] : [])

/** Runs the steps from a script: push mode, MongoDB, and every second run. */
export const run = async ({ payload }) => [{ id: 'backfill-slugs', count: broken('steps') ? 0 : await backfillSlugs.run(payload) }]

/** The migration file a host with migrations writes to run the steps. */
export const migration = ({ adapter }) =>
  broken('steps')
    ? null
    : {
        name: 'backfill_note_slugs',
        source: `import type { MigrateDownArgs, MigrateUpArgs } from '@payloadcms/db-${adapter}'

import { backfillSlugs } from '@xtr-dev/upgrade-test-fixture'

export async function up({ payload }: MigrateUpArgs): Promise<void> {
  payload.logger.info(\`Gave \${await backfillSlugs.run(payload)} note(s) a slug\`)
}

export async function down(_args: MigrateDownArgs): Promise<void> {}
`,
      }
