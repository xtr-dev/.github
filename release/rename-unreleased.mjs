#!/usr/bin/env node
// Renames the first section-level "Unreleased" heading in an UPGRADING.md to the
// version being released, so upgrade notes ship under their version number.
//
// Usage: node rename-unreleased.mjs <file> <version> [--dry-run]
//
// The new heading copies the style of the file's released sections: "## To X.Y.Z"
// when an existing level-2 heading reads "To <version>", otherwise "## X.Y.Z".
// A missing file or a file without an "Unreleased" heading is left untouched.
// Headings inside fenced code blocks are ignored. Prints what it changed (or,
// with --dry-run, what it would change) and exits 0 in every non-error case.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

// Matches "## Unreleased", "## [Unreleased]" and "## To Unreleased". A heading with
// more text after the word, such as "## Unreleased (next minor)", is not renamed.
const UNRELEASED = /^##[ \t]+(?:To[ \t]+)?\[?Unreleased\]?[ \t]*$/i
const TO_STYLE = /^##[ \t]+To[ \t]+v?\d+\.\d+/
const FENCE = /^[ \t]{0,3}(```|~~~)/

export function renameUnreleased(text, version) {
  const lines = text.split('\n')
  let inFence = false
  let target = -1
  let toStyle = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (FENCE.test(line)) inFence = !inFence
    if (inFence) continue
    if (target === -1 && UNRELEASED.test(line)) target = i
    else if (TO_STYLE.test(line)) toStyle = true
  }
  if (target === -1) return null
  const cr = lines[target].endsWith('\r') ? '\r' : ''
  const before = lines[target].replace(/\r$/, '')
  const after = `## ${toStyle ? 'To ' : ''}${version}`
  lines[target] = after + cr
  return { text: lines.join('\n'), line: target + 1, before, after }
}

const isMain = import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  const [file, version, ...rest] = process.argv.slice(2)
  const dryRun = rest.includes('--dry-run')
  if (!file || !version) {
    console.error('usage: rename-unreleased.mjs <file> <version> [--dry-run]')
    process.exit(2)
  }
  if (!existsSync(file)) {
    console.log(`${file}: not found, nothing to rename`)
    process.exit(0)
  }
  const result = renameUnreleased(readFileSync(file, 'utf8'), version)
  if (!result) {
    console.log(`${file}: no "Unreleased" heading, nothing to rename`)
    process.exit(0)
  }
  const verb = dryRun ? 'would rename' : 'renamed'
  console.log(`${file}:${result.line}: ${verb} "${result.before}" to "${result.after}"`)
  if (!dryRun) writeFileSync(file, result.text)
}
