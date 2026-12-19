// Version 1.1 of the fixture plugin, the "checkout" of the runner's self-test. Against
// version 1 (../v1) it has what an upgrade test has to cover: new columns in an existing
// table, a new table, a renamed enum on Postgres, and an upgrade step for the documents the
// old version stored.

const slugOf = (title) =>
  String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

/**
 * The upgrade step of this version: notes that version 1 stored have no slug. `check`
 * returns how many notes still need one and `run` how many it gave one.
 */
export const backfillSlugs = {
  check: async (payload) => (await payload.count({ collection: 'notes', where: { slug: { exists: false } } })).totalDocs,
  run: async (payload) => {
    const { docs } = await payload.find({ collection: 'notes', limit: 1000, where: { slug: { exists: false } } })
    for (const note of docs) {
      await payload.update({ id: note.id, collection: 'notes', data: { slug: slugOf(note.title) } })
    }
    return docs.length
  },
}

export const notesPlugin = () => (config) => ({
  ...config,
  collections: [
    ...(config.collections ?? []),
    {
      slug: 'notes',
      fields: [
        // FIXTURE_BREAK=schema is set by the self-test of the runner only: a unique index
        // that the notes of version 1 do not allow, to see a failed migration reported.
        { name: 'title', type: 'text', required: true, unique: process.env.FIXTURE_BREAK === 'schema' },
        { name: 'body', type: 'textarea' },
        // Its Postgres enum is enum_notes_priority in version 1. The new name is a rename,
        // which Drizzle asks about; upgrade-test/config.json gives the answer.
        { name: 'priority', type: 'select', enumName: 'enum_notes_note_priority', options: ['low', 'high'] },
        { name: 'slug', type: 'text', index: true },
        { name: 'pinned', type: 'checkbox', defaultValue: false },
        { name: 'tags', type: 'relationship', hasMany: true, relationTo: 'note-tags' },
      ],
      hooks: {
        beforeChange: [({ data, operation }) => (operation === 'create' && !data.slug ? { ...data, slug: slugOf(data.title) } : data)],
      },
    },
    { slug: 'note-tags', fields: [{ name: 'label', type: 'text', required: true }] },
  ],
})
