// Runs with the build installed, after the schema was upgraded.
import assert from 'node:assert/strict'

const seededNotes = async (payload, titles) => {
  const { docs } = await payload.find({ collection: 'notes', limit: 100, where: { title: { in: titles } } })
  assert.deepEqual(docs.map((note) => note.title).sort(), [...titles].sort(), 'the upgrade lost or changed notes of version 1')
  return docs
}

/** Before the upgrade steps: the notes of version 1 are readable and wait for their slug. */
export const beforeSteps = async ({ payload, run, state }) => {
  const notes = await seededNotes(payload, state.titles)
  if (run === 1) {
    assert.ok(notes.every((note) => note.slug == null), 'a note of version 1 has a slug before the upgrade step ran')
  }
}

/** After the upgrade steps. Runs twice; the second time nothing may have changed. */
export default async ({ adapter, migration, mode, payload, run, state, steps }) => {
  assert.notEqual(process.env.FIXTURE_BREAK, 'assert', 'broken on purpose by the self-test (FIXTURE_BREAK=assert)')

  const notes = await seededNotes(payload, state.titles)
  assert.deepEqual(notes.map((note) => note.slug).sort(), ['a-third-with-punctuation', 'first-note', 'second-note'])
  assert.ok(notes.every((note) => note.body.startsWith('Body of ')))
  assert.ok(notes.every((note) => note.priority === 'high'), 'the upgrade lost the priority of a note (on Postgres: the enum was dropped and created instead of renamed)')

  if (run === 1) {
    if (mode === 'migrations') {
      // The generated migration holds the changes of this version and nothing else.
      assert.match(migration.up, /note_tags/)
      assert.match(migration.up, /slug/)
      assert.doesNotMatch(migration.up, /CREATE TABLE[^;]*users/)
      if (adapter === 'postgres') {
        // The answer in config.json, and its reverse for the down function.
        assert.match(migration.up, /ALTER TYPE "public"."enum_notes_priority" RENAME TO "enum_notes_note_priority"/)
        assert.match(migration.down, /ALTER TYPE "public"."enum_notes_note_priority" RENAME TO "enum_notes_priority"/)
      }
      assert.match(steps.output, /Gave 3 note\(s\) a slug/)
    } else {
      assert.deepEqual(steps.results, [{ id: 'backfill-slugs', count: 3 }])
    }
    // The new table and columns take values.
    const tag = await payload.create({ collection: 'note-tags', data: { label: 'Kept' } })
    const note = await payload.create({ collection: 'notes', data: { tags: [tag.id], title: `Written after the upgrade on ${adapter}` } })
    assert.equal(note.slug, `written-after-the-upgrade-on-${adapter}`)
    assert.equal(note.pinned, false)
    state.noteAfterUpgrade = note.id
  } else {
    assert.deepEqual(steps.results, [{ id: 'backfill-slugs', count: 0 }])
    const note = await payload.findByID({ id: state.noteAfterUpgrade, collection: 'notes', depth: 0 })
    assert.equal(note.tags.length, 1)
  }
}
