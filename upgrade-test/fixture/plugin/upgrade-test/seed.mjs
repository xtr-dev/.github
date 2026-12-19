// Runs with version 1 installed: stores notes the way only that version does, without a slug.
import assert from 'node:assert/strict'

export default async ({ payload, skip, state }) => {
  // FIXTURE_BREAK is set by the self-test of the runner only.
  if (process.env.FIXTURE_BREAK === 'skip') {
    skip('the self-test asked the seed to skip')
  }
  const titles = ['First note', 'Second note', 'A third: with punctuation!']
  if (process.env.FIXTURE_BREAK === 'schema') {
    // Two notes with one title, which the unique index of the broken build cannot hold.
    await payload.create({ collection: 'notes', data: { title: titles[0] } })
  }
  for (const title of titles) {
    const note = await payload.create({ collection: 'notes', data: { body: `Body of ${title}`, priority: 'high', title } })
    assert.equal(note.slug, undefined, 'version 1 stored a slug, so the seed is not data of the old version')
  }
  state.titles = titles
}
