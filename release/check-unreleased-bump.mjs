#!/usr/bin/env node
// Refuses a patch release while UPGRADING.md has upgrade steps under its
// "Unreleased" heading. Those steps are work a host must do when it upgrades,
// and hosts take patch releases without reading upgrade notes.
//
// Usage: node check-unreleased-bump.mjs <file> <previous-version> <next-version> [<release-as>]
//
// A non-empty <release-as> skips the check: the owner picked that version by hand.
//
// A release is a patch when the next version has the same major and minor as the
// previous one. Pre-release suffixes are ignored, so 1.2.4-beta.0 after 1.2.3 is a
// patch. Continuing a pre-release of a minor, such as 1.3.0-beta.1 after
// 1.3.0-beta.0, is not a patch. An "Unreleased" section counts as having steps when
// any non-blank line sits between its heading and the next level-1 or level-2
// heading. Exits 1 with an explanation when the release must not go ahead, and 0
// otherwise, including when the file does not exist.
import { existsSync, readFileSync } from 'node:fs'

// The same heading forms that rename-unreleased.mjs renames.
const UNRELEASED = /^##[ \t]+(?:To[ \t]+)?\[?Unreleased\]?[ \t]*$/i
const SECTION_END = /^#{1,2}[ \t]/
const FENCE = /^[ \t]{0,3}(```|~~~)/
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/

export function hasUnreleasedSteps(text) {
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''))
  let inFence = false
  let inSection = false
  for (const line of lines) {
    const fence = FENCE.test(line)
    if (!inFence && !fence) {
      if (inSection && SECTION_END.test(line)) return false
      if (!inSection && UNRELEASED.test(line)) {
        inSection = true
        continue
      }
    }
    if (fence) inFence = !inFence
    if (inSection && line.trim() !== '') return true
  }
  return false
}

function parse(version) {
  const m = VERSION.exec(version)
  if (!m) throw new Error(`not a version: ${version}`)
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? '' }
}

/** Returns the error message when the bump is not allowed, or null when it is. */
export function checkBump(upgradingText, previous, next) {
  if (!hasUnreleasedSteps(upgradingText)) return null
  const p = parse(previous)
  const n = parse(next)
  if (n.major !== p.major || n.minor !== p.minor) return null
  // A pre-release of X.Y.0 already counts as the minor release in progress.
  if (p.pre && p.patch === 0 && n.patch === 0) return null
  const nextMinor = `${p.major}.${p.minor + 1}.0`
  return 'UPGRADING.md has upgrade steps under "## Unreleased", which hosts must act on, ' +
    `so this cannot be a patch release. Rerun with release-as set to the next minor (${nextMinor}), ` +
    'or mark the change breaking with `fix!:`.'
}

const isMain = import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  const [file, previous, next, releaseAs] = process.argv.slice(2)
  if (!file || !previous || !next) {
    console.error('usage: check-unreleased-bump.mjs <file> <previous-version> <next-version> [<release-as>]')
    process.exit(2)
  }
  if (releaseAs) {
    console.log(`${file}: release-as ${releaseAs} was given, not checking the bump`)
    process.exit(0)
  }
  if (!existsSync(file)) {
    console.log(`${file}: not found, nothing to check`)
    process.exit(0)
  }
  const error = checkBump(readFileSync(file, 'utf8'), previous, next)
  if (error) {
    console.error(error)
    process.exit(1)
  }
  console.log(`${file}: ${previous} to ${next} is allowed`)
}
