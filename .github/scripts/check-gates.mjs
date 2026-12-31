#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/check-gates.mjs). Do not edit in package repos.
//
// The one required check: `ci passed`. It runs last in ci.yml (`needs:` every gate, `if: always()`)
// and passes only when every gate it needs succeeded. Why one aggregator instead of requiring each
// job by name in the "Protect main" ruleset:
//   - the ruleset names checks; an aggregator lets ci.yml add, rename or split a gate without a
//     ruleset change in ~40 repos (and without PRs stuck on a check name that no longer exists);
//   - it lets the macOS leg be required where it matters (release, nightly, manual runs) and
//     skipped on pull requests, where GitHub's free plan (five macOS jobs at a time across the
//     org) kept PRs waiting for hours (hub docs/research/2026-12-29-macos-ci-runners.md).
//
// Inputs (environment, set by ci.yml):
//   NEEDS      `${{ toJSON(needs) }}`: { "<job id>": { "result": "success" | "failure" |
//              "cancelled" | "skipped", "outputs": {...} }, ... }
//   SKIPPABLE  comma-separated job ids that may be `skipped` in this run (empty: none). Every other
//              job must be `success`. ci.yml leaves it empty whenever macOS must run.
// Fails closed: an empty or unreadable NEEDS, an unknown result, or a SKIPPABLE id that is not a
// needed job (a typo would otherwise silently allow nothing or the wrong thing) fails the check.
// Dependency-free, so it runs on the runner's own Node without `npm ci`.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const RESULTS = new Set(['success', 'failure', 'cancelled', 'skipped'])

/**
 * @typedef {{ job: string, result: string, ok: boolean, note: string }} GateLine
 * @typedef {{ ok: boolean, lines: GateLine[], problems: string[] }} GateReport
 */

/**
 * Parse a comma-separated job list (`"a, b,,c"` → `["a", "b", "c"]`). Exported for tests.
 * @param {string | undefined} value
 * @returns {string[]}
 */
export function parseJobList(value) {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

/**
 * Decide whether every gate passed. Pure. Exported for tests.
 * @param {unknown} needs the parsed `toJSON(needs)` object
 * @param {readonly string[]} skippable job ids allowed to be `skipped` in this run
 * @returns {GateReport}
 */
export function evaluateGates(needs, skippable) {
  /** @type {string[]} */
  const problems = []
  if (needs === null || typeof needs !== 'object' || Array.isArray(needs)) {
    return { ok: false, lines: [], problems: ['NEEDS is not an object of job results'] }
  }
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (needs)).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  if (entries.length === 0) problems.push('NEEDS is empty: the aggregator must need every gate')
  for (const id of skippable) {
    if (!Object.hasOwn(needs, id))
      problems.push(`SKIPPABLE names "${id}", which is not a needed job`)
  }
  const mayskip = new Set(skippable)
  /** @type {GateLine[]} */
  const lines = []
  for (const [job, value] of entries) {
    const result =
      value !== null && typeof value === 'object' && 'result' in value
        ? String(/** @type {{ result: unknown }} */ (value).result)
        : 'unknown'
    if (!RESULTS.has(result)) {
      lines.push({ job, result, ok: false, note: 'unknown result: failing closed' })
      continue
    }
    if (result === 'success') {
      lines.push({ job, result, ok: true, note: '' })
    } else if (result === 'skipped' && mayskip.has(job)) {
      lines.push({ job, result, ok: true, note: 'allowed to skip in this run' })
    } else if (result === 'skipped') {
      lines.push({ job, result, ok: false, note: 'skipped, but this run requires it' })
    } else if (result === 'cancelled') {
      lines.push({
        job,
        result,
        ok: false,
        note:
          'cancelled: superseded, timed out, or no runner picked it up (macOS capacity). ' +
          'Re-run it: gh run rerun <run id> --failed',
      })
    } else {
      lines.push({ job, result, ok: false, note: 'open the job log for the failing step' })
    }
  }
  return { ok: problems.length === 0 && lines.every((l) => l.ok), lines, problems }
}

/**
 * Render a report as plain text, one gate per line. Exported for tests.
 * @param {GateReport} report
 * @returns {string}
 */
export function formatReport(report) {
  const rows = report.lines.map(
    (l) => `  ${l.ok ? 'ok  ' : 'FAIL'} ${l.job}: ${l.result}${l.note ? ` (${l.note})` : ''}`,
  )
  const problems = report.problems.map((p) => `  FAIL ${p}`)
  const verdict = report.ok ? 'Every gate passed.' : 'Not every gate passed.'
  return [...rows, ...problems, verdict].join('\n')
}

function main() {
  /** @type {unknown} */
  let needs
  try {
    needs = JSON.parse(process.env['NEEDS'] ?? '')
  } catch {
    needs = undefined // reported below as "not an object" (fails closed)
  }
  const report = evaluateGates(needs, parseJobList(process.env['SKIPPABLE']))
  const text = `${formatReport(report)}\n`
  if (report.ok) process.stdout.write(text)
  else {
    process.stderr.write(text)
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    process.stderr.write(
      `check-gates failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  }
}
