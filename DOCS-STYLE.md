# Documentation style for the xtr-dev plugins

This rule applies to the README, the pages in `docs/`, `CONTRIBUTING.md`, code comments and doc comments of every xtr-dev Payload plugin. The README and the pages in `docs/` also appear on npmjs.com and on plugins.xtr.dev.

Follow it when you write a page and when you review one. The checklist at the end is the review.

## Standing rules

Write without contractions. Write "do not", "it is" and "cannot", not "don't", "it's" and "can't".

Keep paragraphs short: one topic each, three or four sentences at most. A paragraph of one sentence is fine.

Write in the present tense, active voice, and address the reader as "you". Use sentence case for headings. Put identifiers, commands, paths and values in code font.

Use one term for one thing. If the code calls it a `plan`, the docs do not also call it a tier or a product. A reader takes a new word to mean a new thing.

## Writing patterns to avoid

Most of these patterns are signs of a sentence with no specific fact in it. Deleting the flagged word does not fix that. Ask what fact the sentence carries, and state it. If it carries none, delete the sentence.

When you remove a pattern, rewrite the sentence. Do not swap in the nearest substitute, such as a semicolon for an em dash.

| Avoid | Write instead |
|---|---|
| Tagline headings, such as "Bookings and memberships, paid" or "Access control, done right" | A heading that names what the section covers: "Paying for a booking" |
| Seamless, robust, powerful, comprehensive, flexible, lightweight | The behaviour or the number behind the word: "retries a failed webhook three times" |
| "Ensures", as in "the hook ensures consistency" | What the code does: "the hook refuses an update that would leave a negative stock" |
| A trailing "-ing" clause that claims a benefit: "…, making it easy to extend" | Stop the sentence after the fact. Give the benefit its own sentence only if you can show it. |
| A list of three by habit: "fast, simple and reliable" | The items that exist, whether that is one, two or five |
| Clauses joined by em dashes, or a dash that withholds the point: "There is one catch — it needs Postgres" | Separate sentences, with the point first: "It needs Postgres." |
| Simply, just, easy, easily, obviously, of course | Nothing. Delete the word. |
| Contrast with a claim nobody made: "It is not just a hook, it is a framework" | The positive claim alone |
| "Now", "previously", "new", "no longer", "we changed" in docs and comments | The behaviour as it is. History goes in the commit message and in `CHANGELOG.md`. |
| Openers and closers: "Welcome to…", "In this guide we will…", "That's it!", "Happy coding" | Start with what the page is for. Stop after the last fact. |
| Serves as, acts as, provides, offers, features | Is, has, or the real verb: "the cache stores" |
| Bold labels on every bullet, a heading on every paragraph, emoji | Plain paragraphs. Use bold only for labels in the admin panel. |
| Vague authority: "best practice is…", "many developers find…" | A named source, or the claim as your own |

One occurrence of a word on this list is not a problem. "Robust" is the right word for a statistical estimator. A cluster of them is the problem.

Check: could this sentence appear unchanged in the docs of another plugin? If yes, it says nothing about this one.

## README

The README answers, in this order:

1. What the plugin is and who it is for, in one or two concrete sentences. A reader should be able to rule the plugin in or out from them.
2. The smallest working example: the plugin added to a Payload config, and what the reader sees as a result.
3. Install: the exact command, the supported Payload versions and any peer dependency.
4. Pointers: the manual pages, upgrading notes, contributing, the licence.

Add a section on limits and non-goals: what the plugin does not do, which databases or Payload features it does not support, and when another tool is the better choice. This makes the rest of the page believable.

Leave out sections with nothing specific to say. That means no "Features" list of adjectives, no badge wall and no vague roadmap.

The README is also the page on npmjs.com, so links to files in the repository use absolute URLs.

## Manual pages

Give each page in `docs/` one purpose. A page that teaches, gives steps and lists every option at once serves nobody. Link to the other material instead.

A task page has a title that names the goal in the reader's words, such as "Refund a payment". Put prerequisites first. Then give numbered steps with one action each, starting with a verb. State the result of a step in the same step. Put a warning before the step it applies to. Stop when the goal is reached.

A reference page is complete: every option, field, endpoint or export, each with its type, default, limits and errors. Lay out every entry the same way, so readers can scan the page.

A page that explains a design answers a "why" question and contains no steps. `docs/DESIGN.md` is for maintainers, not for users.

Every code example runs. Where the repository can test documentation blocks, add the block to those tests. Where it cannot, run the example by hand before you merge. Paste real output, never output you expect. Mark a fragment as a fragment, and leave out code with a comment such as `// ...`, not a bare `...`.

Start with the smallest example that works, then add one thing at a time. Use realistic names such as `orders` and `invoice`, not `foo` and `bar`.

## Comments and doc comments

A comment explains what the code cannot: why it is written this way, a constraint, a bug it avoids, units, what an empty value means, or an order that later code depends on.

A comment stands alone. A reader a year from now, without the pull request or the conversation, must understand it. "More selective filtering" fails that test. "Skips orders without a date, because the importer treats a missing date as today" passes.

A comment holds no history. Do not write "now uses a map", "fixed", "added for Kiln" or "changed per review". Describe the code as it is.

Do not restate the code. Delete `// increment the counter` and `/** Returns the name. */` on `getName()`. If the code needs a comment only because it is confusing, rename or restructure it first.

Give every public export a doc comment. The first sentence says what the item does and must make sense alone, because editors show it alone. After it, add what the caller depends on: edge cases, errors thrown, side effects. Describe behaviour, not implementation.

When you change code, read the comments in and above the function you changed. Fix or delete the ones that are no longer true.

## Checklist

Run this before you merge any change to documentation, and over the README and `docs/` before every release.

1. No contractions anywhere in the changed text.
2. No paragraph longer than four sentences.
3. Nothing from the table of patterns, except where the word is the exact one.
4. Headings describe their content in sentence case.
5. No "now", "previously", "new" or "no longer" that describes a change instead of the product.
6. The README opens with what the plugin is and for whom, then the smallest example, then install, then pointers, and has a section on limits.
7. Each page in `docs/` has one purpose. Task pages use numbered steps. Reference pages list every option.
8. Every example runs, and its output is real.
9. Every claim matches the code: names, options, defaults, error messages.
10. Links resolve, including the absolute links in the README.
11. Changed code has no comment that restates the code or narrates the change.
