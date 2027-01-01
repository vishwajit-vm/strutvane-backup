#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/check-changeset.mjs). Do not edit in
// package repos.
//
// "Any change to a published package adds a changeset" (ECOSYSTEM.md §6; docs/19 R5). Without
// this check the rule depended on memory: a change merged without a changeset never appears in
// the CHANGELOG or the GitHub Release, so nobody can tell in which version it shipped.
//
// It fails when the change (a pull request, or the commits of a push) touches what users get
//   - `src/`, `tsdown.config.*`, or anything shipped through package.json `files` other than the
//     README, CHANGELOG, LICENSE and `docs/*.md`;
//   - a package.json field consumers see (exports, bin, dependencies, peers, engines, files,
//     the `strutvane` block, …)
// and adds no `.changeset/*.md`. Tests, docs, CI and dev-only changes pass without one. So does a
// release commit (`npx changeset version` changed `version`), which consumes the changesets.
// Every changeset in the change must name only this package, and `major` is refused before 1.0
// (decision #128: a breaking change rides a minor bump).
//
// A private package (nothing on npm) is skipped, unless `--paths a/,b.json` says which paths reach
// users: the app template (strutvane-skeleton) is copied into every new app by create-strutvane,
// so `template/`, `skeleton.json` and `src/` changes need a changeset there too.
//
// Which commits count:
//   - pull_request: the PR's changes (merge-base of the base commit and HEAD);
//   - push: the pushed commits (`github.event.before`); a new branch or the first push of a
//     repo (before = 0000…) checks the last commit only, and a repo's very first commit passes;
//   - workflow_dispatch / schedule: skipped, there is no change to judge;
//   - locally: `node .github/scripts/check-changeset.mjs --base origin/main`.
// CI checks out the full history (fetch-depth: 0). If the base commit is still missing (a shallow
// clone, or history rewritten by a force-push), the check fails and says how to fix it, instead
// of passing a change it could not see.
//
// No release needed (a refactor, a test-only helper in src/)? Add an empty changeset:
// `npx changeset --empty`. It records the decision in the PR and releases nothing.
//
// Node built-ins only: it runs before `npm ci`.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * package.json fields that change what a consumer installs or how it resolves. `version` is not
 * here: a version change is a release commit (handled separately). Dev-only fields (scripts,
 * devDependencies, devEngines, allowScripts) and npm page text (description, keywords) are not
 * here either: changing them ships nothing that runs.
 */
export const CONSUMER_FIELDS = /** @type {const} */ ([
  'name',
  'type',
  'main',
  'module',
  'types',
  'typings',
  'exports',
  'imports',
  'bin',
  'files',
  'sideEffects',
  'engines',
  'os',
  'cpu',
  'dependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
  'bundleDependencies',
  'bundledDependencies',
  'strutvane',
])

/** A changeset file (not the README Changesets writes into `.changeset/`). */
export const CHANGESET_FILE = /^\.changeset\/(?!README\.md$)[^/]+\.md$/

/**
 * Run git in `cwd`; trimmed stdout, or `undefined` when git fails.
 * @param {string[]} args
 * @param {string} cwd
 */
function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return r.status === 0 ? (r.stdout ?? '').trim() : undefined
}

/**
 * The commit to compare HEAD with, or a reason to skip. Pure.
 * - `--base <ref>` (local runs) wins;
 * - workflow_dispatch / schedule: skip, there is no change to judge;
 * - an empty or all-zero base (a new branch, a repo's first push): the parent commit
 *   (`base: undefined`).
 * @param {{ event: string, base: string, argBase: string | undefined }} input
 * @returns {{ skip: string } | { base: string | undefined }}
 */
export function chooseBase({ event, base, argBase }) {
  if (argBase) return { base: argBase }
  if (event === 'workflow_dispatch' || event === 'schedule') {
    return { skip: `a ${event} run has no change to check` }
  }
  if (base === '' || /^0+$/.test(base)) return { base: undefined }
  return { base }
}

/**
 * Resolve the commit a change is measured from: the merge-base of the chosen base and HEAD.
 * A base missing from a shallow clone is fetched once; if it is still missing this throws with
 * the fix (fetch-depth: 0), so a change that can't be seen never passes.
 * @param {string} cwd
 * @param {{ event: string, base: string, argBase: string | undefined }} choiceInput
 * @returns {{ skip: string } | { first: true } | { mergeBase: string, note?: string }}
 */
function changeBase(cwd, choiceInput) {
  const choice = chooseBase(choiceInput)
  if ('skip' in choice) return choice
  let base = choice.base
  let note
  if (base === undefined) {
    const parent = git(['rev-parse', '--verify', '--quiet', 'HEAD^'], cwd)
    if (!parent) return { first: true }
    note = 'no base commit given (new branch); checking the last commit'
    base = parent
  }
  if (git(['cat-file', '-e', `${base}^{commit}`], cwd) === undefined) {
    // A shallow checkout may simply not have it yet; fetch it once (public repos need no token).
    git(['fetch', '--no-tags', '--quiet', 'origin', base], cwd)
  }
  if (git(['cat-file', '-e', `${base}^{commit}`], cwd) === undefined) {
    const shallow = git(['rev-parse', '--is-shallow-repository'], cwd) === 'true'
    throw new Error(
      `base commit ${base} is not in this checkout${shallow ? ' (shallow clone)' : ''}. ` +
        'Check out the full history (actions/checkout with fetch-depth: 0), or pass --base <ref>.',
    )
  }
  const mergeBase = git(['merge-base', base, 'HEAD'], cwd)
  if (!mergeBase) throw new Error(`${base} and HEAD share no history; cannot tell what changed`)
  return note ? { mergeBase, note } : { mergeBase }
}

/** @typedef {'major' | 'minor' | 'patch'} Bump */

/**
 * Parse a changeset file: its front matter (package → bump) and summary. Pure.
 * @param {string} text
 * @returns {{ releases: Record<string, Bump>, summary: string } | { error: string }}
 */
export function parseChangeset(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n?---\r?\n?([\s\S]*)$/.exec(text.replace(/^\uFEFF/, ''))
  if (!m) return { error: 'no front matter (it must start with a --- block)' }
  /** @type {Record<string, Bump>} */
  const releases = {}
  for (const raw of (m[1] ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const entry = /^(?:"([^"]+)"|'([^']+)'|([^\s:'"]+)):\s*(major|minor|patch)\s*$/.exec(line)
    if (!entry) return { error: `front matter line is not "<package>": <bump>: ${line}` }
    const name = entry[1] ?? entry[2] ?? entry[3] ?? ''
    releases[name] = /** @type {Bump} */ (entry[4])
  }
  return { releases, summary: (m[2] ?? '').trim() }
}

/**
 * The major version of a semver string, or `undefined` when it is not one. Pure.
 * @param {string} version
 */
function majorOf(version) {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+].*)?$/.exec(version)
  return m ? Number(m[1]) : undefined
}

/**
 * JSON with object keys sorted, so a reordered package.json is not a change.
 * @param {unknown} value
 * @returns {string}
 */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    const rec = /** @type {Record<string, unknown>} */ (value)
    return `{${Object.keys(rec)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(rec[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}

/**
 * The consumer-facing package.json fields that differ between base and head. Pure.
 * @param {Record<string, unknown>} base
 * @param {Record<string, unknown>} head
 * @returns {string[]}
 */
export function changedConsumerFields(base, head) {
  return CONSUMER_FIELDS.filter((f) => stable(base[f]) !== stable(head[f]))
}

/**
 * Does `path` equal a listed entry or sit inside a listed folder? Whole path segments only;
 * globs and empty entries are ignored.
 * @param {string} path
 * @param {readonly unknown[]} entries
 */
function underAny(path, entries) {
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    const e = entry.replace(/^\.\//, '').replace(/\/+$/, '')
    if (e === '' || e.includes('*')) continue
    if (path === e || path.startsWith(`${e}/`)) return true
  }
  return false
}

/**
 * Is `path` part of what users install? Pure.
 * @param {string} path `/`-separated, relative to the repo root
 * @param {readonly unknown[]} files package.json `files` (base and head entries)
 */
export function isPublishedPath(path, files) {
  // Docs that ship in the tarball but change no behaviour.
  if (/^(?:readme|changelog|licen[cs]e)(?:\.[^/]*)?$/i.test(path)) return false
  if (/^docs\/.*\.md$/i.test(path)) return false
  if (path.startsWith('src/')) return true
  if (/^tsdown\.config\.[cm]?[jt]s$/.test(path)) return true
  return underAny(path, files)
}

/**
 * Parse `--paths a/,b.json` into path entries, or `undefined` when the flag is absent. Pure.
 * @param {readonly string[]} argv
 * @returns {string[] | undefined}
 */
export function parsePathsArg(argv) {
  const at = argv.indexOf('--paths')
  if (at === -1) return undefined
  const value = argv[at + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error('--paths needs a comma-separated list, for example --paths template/,src/')
  }
  const paths = value
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  if (paths.length === 0) throw new Error('--paths is empty')
  return paths
}

/** @typedef {{ status: string, path: string }} Change */

/**
 * Decide whether the change needs (and has) a valid changeset. Pure.
 * @param {{
 *   changes: readonly Change[],
 *   basePkg: Record<string, unknown>,
 *   headPkg: Record<string, unknown>,
 *   changesets: ReadonlyMap<string, string>,
 *   paths?: readonly string[],
 * }} input `changesets`: path → text of every changeset file added or changed by the change;
 *   `paths`: when given, exactly these paths count as shipped (package.json fields do not)
 * @returns {{ problems: string[], notes: string[] }}
 */
export function evaluate({ changes, basePkg, headPkg, changesets, paths }) {
  /** @type {string[]} */
  const problems = []
  /** @type {string[]} */
  const notes = []
  const name = String(headPkg['name'] ?? '')
  const major = majorOf(String(headPkg['version'] ?? ''))

  for (const [path, text] of changesets) {
    const parsed = parseChangeset(text)
    if ('error' in parsed) {
      problems.push(`${path}: ${parsed.error}. Recreate it with \`npx changeset\`.`)
      continue
    }
    for (const [pkg, bump] of Object.entries(parsed.releases)) {
      if (pkg !== name) {
        problems.push(
          `${path} releases "${pkg}", but this repo's package is "${name}". Name this package (one package per repo).`,
        )
      }
      if (bump === 'major' && major === 0) {
        problems.push(
          `${path} is a major bump. Before 1.0 a breaking change is a minor bump (decision #128): change "major" to "minor".`,
        )
      }
    }
    if (Object.keys(parsed.releases).length > 0 && parsed.summary === '') {
      problems.push(
        `${path} has no summary. Say what changed for users; it becomes the CHANGELOG entry.`,
      )
    }
  }

  if (basePkg['version'] && String(basePkg['version']) !== String(headPkg['version'] ?? '')) {
    notes.push(
      `release commit: version ${String(basePkg['version'])} → ${String(headPkg['version'])} (changesets consumed)`,
    )
    return { problems, notes }
  }

  const files = [
    ...(Array.isArray(basePkg['files']) ? basePkg['files'] : []),
    ...(Array.isArray(headPkg['files']) ? headPkg['files'] : []),
  ]
  const shipped = changes
    .filter((c) =>
      paths ? underAny(c.path, paths) : c.path !== 'package.json' && isPublishedPath(c.path, files),
    )
    .map((c) => c.path)
  const fields =
    !paths && changes.some((c) => c.path === 'package.json')
      ? changedConsumerFields(basePkg, headPkg)
      : []
  if (shipped.length === 0 && fields.length === 0) {
    notes.push('nothing that users get changed; no changeset needed')
    return { problems, notes }
  }
  if (changesets.size === 0) {
    const what = [
      ...shipped.slice(0, 5),
      ...(shipped.length > 5 ? [`… and ${shipped.length - 5} more`] : []),
      ...fields.map((f) => `package.json "${f}"`),
    ]
    problems.push(
      `this change touches what users get (${what.join(', ')}) but adds no changeset. ` +
        'Run `npx changeset`, pick the bump (patch: fix; minor: feature or, before 1.0, a breaking change), ' +
        'describe the change for users and commit the new .changeset/*.md. ' +
        'If it really needs no release, commit `npx changeset --empty`.',
    )
  } else {
    notes.push(`changeset(s): ${[...changesets.keys()].join(', ')}`)
  }
  return { problems, notes }
}

/**
 * Read a JSON object file, with the file path in any error.
 * @param {string} file
 * @returns {Record<string, unknown>}
 */
function readJsonObject(file) {
  let value
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file}: must contain a JSON object`)
  }
  return value
}

function main() {
  const cwd = process.cwd()
  const paths = parsePathsArg(process.argv)
  const headPkg = readJsonObject(join(cwd, 'package.json'))
  if (headPkg['private'] && !paths) {
    process.stdout.write(`${String(headPkg['name'])} is private, nothing is published; skipped.\n`)
    return
  }
  const argAt = process.argv.indexOf('--base')
  const range = changeBase(cwd, {
    event: process.env['CHANGE_EVENT'] ?? '',
    base: (process.env['CHANGE_BASE'] ?? '').trim(),
    argBase: argAt === -1 ? undefined : process.argv[argAt + 1],
  })
  if ('skip' in range) {
    process.stdout.write(`Changeset check skipped: ${range.skip}.\n`)
    return
  }
  if ('first' in range) {
    process.stdout.write("Changeset check: this is the repo's first commit; nothing to compare.\n")
    return
  }
  const { mergeBase } = range
  if (range.note) process.stdout.write(`Changeset check: ${range.note}.\n`)
  const diff = git(['diff', '--name-status', '--no-renames', mergeBase, 'HEAD'], cwd)
  if (diff === undefined) throw new Error(`git diff ${mergeBase} HEAD failed`)
  /** @type {Change[]} */
  const changes = diff
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status = '', ...rest] = line.split('\t')
      return { status, path: rest.join('\t') }
    })
  const baseText = git(['show', `${mergeBase}:package.json`], cwd)
  /** @type {Record<string, unknown>} */
  let basePkg = {}
  try {
    basePkg = baseText ? JSON.parse(baseText) : {}
  } catch {
    basePkg = {}
  }
  /** @type {Map<string, string>} */
  const changesets = new Map()
  for (const c of changes) {
    if (c.status === 'D' || !CHANGESET_FILE.test(c.path)) continue
    const file = join(cwd, c.path)
    if (existsSync(file)) changesets.set(c.path, readFileSync(file, 'utf8'))
  }
  const { problems, notes } = evaluate({ changes, basePkg, headPkg, changesets, paths })
  for (const n of notes) process.stdout.write(`${n}\n`)
  if (problems.length > 0) {
    process.stderr.write(
      `Changeset check (ECOSYSTEM.md §6, docs/19 R5):\n${problems.map((p) => `  - ${p}`).join('\n')}\n`,
    )
    process.exitCode = 1
    return
  }
  process.stdout.write(
    `Changeset check OK (${changes.length} changed file(s) since ${mergeBase.slice(0, 12)}).\n`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    process.stderr.write(
      `check-changeset failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  }
}
