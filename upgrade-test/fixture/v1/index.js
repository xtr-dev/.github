// Version 1 of the fixture plugin: one collection of notes with a title, a body and a priority.
// Version 2, in ../plugin, changes this schema; the upgrade test runner is tested by
// upgrading a database that this version filled.

export const notesPlugin = () => (config) => ({
  ...config,
  collections: [
    ...(config.collections ?? []),
    {
      slug: 'notes',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'body', type: 'textarea' },
        { name: 'priority', type: 'select', options: ['low', 'high'] },
      ],
    },
  ],
})
