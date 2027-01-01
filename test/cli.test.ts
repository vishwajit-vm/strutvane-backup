/**
 * The `strutvane.commands` module (acceptance A-14): the CLI must find every command the README,
 * the installer and the schedule name. These tests read those texts, so a command documented or
 * scheduled later without being exported fails here instead of answering "Unknown command".
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Application } from '@strutvane/framework'
import {
  type AnyCommand,
  BUILTIN_COMMANDS,
  commandProblems,
  runCli,
} from '@strutvane/framework/console'
import { describe, expect, it } from 'vitest'
import cliDefault, { BACKUP_EXIT, bootedCommands, cliCommands } from '../src/cli.ts'
import { BackupError, type BackupErrorCode, HINTS } from '../src/errors.ts'
import { backupApp } from './helpers/app.ts'

const ROOT = join(import.meta.dirname, '..')
const PREFIX = 'backup:'

function read(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8')
}

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => read(join(dir, file)))
}

/** Every `node strut backup:…` the docs and the code tell people to run. */
function documented(): Set<string> {
  const names = new Set<string>()
  for (const text of [read('README.md'), ...sources('src')])
    for (const match of text.matchAll(/node strut (backup:[a-z][a-z0-9:-]*[a-z0-9])/g))
      names.add(String(match[1]))
  return names
}

/** Every `schedule.command('backup:…')` in the provider. */
function scheduled(): Set<string> {
  const names = new Set<string>()
  for (const match of read('src/provider.ts').matchAll(/schedule\.command\('([^']+)'/g))
    names.add(String(match[1]))
  return names
}

function ctx(root: string): Parameters<AnyCommand['run']>[0] {
  const out = {
    json: false,
    style: {},
    warnings: [],
    line: () => undefined,
    success: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    raw: () => undefined,
    table: () => undefined,
  }
  return {
    command: 'test',
    args: {},
    flags: {},
    extraFlags: {},
    globals: { dryRun: false, force: false, yes: false, json: false },
    out,
    prompt: { interactive: false },
    services: { signal: new AbortController().signal },
    requireProject: () => ({ root, packageJson: {} }),
  } as unknown as Parameters<AnyCommand['run']>[0]
}

/** An app stand-in that records what the wrapper does with it. */
function fakeApp(options: { readonly bootFails?: boolean; readonly bound?: boolean } = {}): {
  readonly app: Application
  readonly calls: string[]
} {
  const calls: string[] = []
  let state = 'created'
  const app = {
    get state() {
      return state
    },
    async boot() {
      calls.push('boot')
      state = options.bootFails === true ? 'failed' : 'booted'
      if (options.bootFails === true) throw new Error('boot failed')
    },
    async shutdown() {
      calls.push('shutdown')
      state = 'shutdown'
    },
    container: { has: () => options.bound ?? true },
    make: () => ({}),
    run: async <T>(work: () => Promise<T>) => work(),
  }
  return { app: app as unknown as Application, calls }
}

describe('strutvane.commands', () => {
  it('is declared in package.json and built by tsdown', () => {
    const pkg = JSON.parse(read('package.json')) as { strutvane: Record<string, unknown> }
    expect(pkg.strutvane['commands']).toBe('./dist/commands.mjs')
    expect(read('tsdown.config.ts')).toMatch(/\bcommands: 'src\/cli\.ts'/)
  })

  it('exports valid commands, and every documented and scheduled backup command', () => {
    const names = cliDefault.map((c) => c.name)
    for (const command of cliDefault) expect(commandProblems(command)).toEqual([])
    const wanted = new Set([...documented(), ...scheduled()].filter((n) => n.startsWith(PREFIX)))
    expect(wanted.size).toBeGreaterThan(0)
    for (const name of wanted) expect(names, `${name} is documented or scheduled`).toContain(name)
    expect(scheduled()).toEqual(new Set(['backup:run', 'backup:clean', 'backup:drill']))
  })

  it('matches what the provider registers in the app', async () => {
    const fx = await backupApp()
    const inApp = fx.app.commands.map((c) => c.name).filter((n) => n.startsWith(PREFIX))
    expect(cliDefault.map((c) => c.name)).toEqual(inApp)
    expect(cliDefault.find((c) => c.name === 'backup:restore')?.destructive).toBe(true)
  })

  it('boots the app at the project root, runs the command in it and shuts it down', async () => {
    const fx = fakeApp()
    const roots: string[] = []
    const [command] = bootedCommands(
      (app) => [
        {
          name: 'backup:probe',
          description: 'probe',
          run: async () => {
            fx.calls.push(`run:${app().state}`)
            return { data: 'ok' }
          },
        },
      ],
      {
        load: async (root) => {
          roots.push(root)
          return fx.app
        },
      },
    )
    expect(await command?.run(ctx('/srv/shop'))).toEqual({ data: 'ok' })
    expect(roots).toEqual(['/srv/shop'])
    expect(fx.calls).toEqual(['boot', 'run:booted', 'shutdown'])
  })

  it('shuts the app down when the boot or the command fails', async () => {
    const failing = fakeApp({ bootFails: true })
    const [command] = bootedCommands(
      () => [{ name: 'backup:probe', description: 'probe', run: async () => undefined }],
      { load: async () => failing.app },
    )
    await expect(command?.run(ctx('/srv/shop'))).rejects.toThrow('boot failed')
    expect(failing.calls).toEqual(['boot', 'shutdown'])

    const throwing = fakeApp()
    const [broken] = bootedCommands(
      () => [
        {
          name: 'backup:probe',
          description: 'probe',
          run: async () => {
            throw new Error('nope')
          },
        },
      ],
      { load: async () => throwing.app },
    )
    await expect(broken?.run(ctx('/srv/shop'))).rejects.toThrow('nope')
    expect(throwing.calls).toEqual(['boot', 'shutdown'])
  })

  it('refuses the app accessor outside a running command', () => {
    let accessor: (() => Application) | undefined
    bootedCommands((app) => {
      accessor = app
      return []
    })
    expect(() => accessor?.()).toThrow('only available while a backup command runs')
  })

  it('says how to switch backups on when they are off', async () => {
    const off = fakeApp({ bound: false })
    const list = cliCommands({ load: async () => off.app }).find((c) => c.name === 'backup:list')
    await expect(list?.run(ctx('/srv/shop'))).rejects.toMatchObject({
      code: 'backup_disabled',
      params: { detail: expect.stringContaining('enabled: true in config/backup.ts') },
    })
    expect(off.calls).toEqual(['boot', 'shutdown'])
  })
})

describe('failures through node strut (#26)', () => {
  it('prints every BackupError with its hint and the exit code of its kind, never "report the bug"', async () => {
    const root = mkdtempSync(join(tmpdir(), 'backup-cli-'))
    try {
      writeFileSync(join(root, 'strutvane.config.ts'), 'export default {}\n')
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'shop', private: true }))
      for (const code of Object.keys(HINTS) as BackupErrorCode[]) {
        const app = fakeApp()
        const commands = bootedCommands(
          () => [
            {
              name: 'backup:probe',
              description: 'probe',
              run: async () => {
                throw new BackupError(code, `probe says ${code}.`)
              },
            },
          ],
          { load: async () => app.app },
        )
        let err = ''
        const exit = await runCli({
          argv: ['backup:probe'],
          cwd: root,
          builtins: [...BUILTIN_COMMANDS, ...commands],
          streams: { stdout: () => undefined, stderr: (text) => (err += text) },
        })
        expect({ code, exit }).toEqual({ code, exit: BACKUP_EXIT[code] })
        expect(err).toContain(`probe says ${code}.`)
        expect(err).toContain(HINTS[code])
        expect(err).not.toMatch(/Unexpected error|report the bug/)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('treats a missing or too-old client tool as a setup problem (exit 3)', () => {
    expect(BACKUP_EXIT.backup_tool_missing).toBe(3)
    expect(HINTS.backup_tool_missing).toContain("the database server's major version or newer")
  })
})
