/**
 * The provider (commands, schedule, boot checks), `backup:clean`, `backup:monitor`, status and
 * events, and the installer through the framework's real installer kit.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import { CONFIG_PATH, CONFIG_SOURCE } from '../src/install/stubs.ts'
import installerDefault, { installer, PREREQUISITES } from '../src/installer.ts'
import { VERSION } from '../src/manager.ts'
import providerDefault, { BackupManagerToken, BackupServiceProvider } from '../src/provider.ts'
import { backupApp, tempDir } from './helpers/app.ts'

const COMMANDS = [
  'backup:run',
  'backup:list',
  'backup:verify',
  'backup:clean',
  'backup:drill',
  'backup:restore',
  'backup:extract',
  'backup:monitor',
]

describe('provider', () => {
  it('registers the commands, the schedule and the manager', async () => {
    const fx = await backupApp()
    expect(fx.app.commands.map((c) => c.name).filter((n) => n.startsWith('backup:'))).toEqual(
      COMMANDS,
    )
    expect(fx.app.commands.find((c) => c.name === 'backup:restore')?.destructive).toBe(true)
    expect(fx.app.schedules.length).toBeGreaterThanOrEqual(1)
    expect(fx.app.make(BackupManagerToken).folder).toBe('backups/shop/testing')
    expect(providerDefault).toBe(BackupServiceProvider)
  })

  it('does nothing when disabled', async () => {
    const fx = await backupApp({ settings: { enabled: false } })
    expect(fx.app.commands.some((c) => c.name.startsWith('backup:'))).toBe(false)
    expect(fx.app.container.has(BackupManagerToken)).toBe(false)
  })

  it('works with no config/backup.ts at all (defaults: the local disk)', async () => {
    const fx = await backupApp({ settings: null })
    expect(fx.app.make(BackupManagerToken).settings.disk).toBe('local')
  })

  it('refuses a public, unknown or invalid backup disk at boot', async () => {
    const causeOf = async (options: Parameters<typeof backupApp>[0]): Promise<unknown> => {
      const error = await backupApp(options).catch((e: unknown) => e)
      return (error as { cause?: unknown }).cause
    }
    expect(await causeOf({ settings: { disk: 'public' } })).toMatchObject({
      code: 'backup_invalid_config',
      message: expect.stringContaining('is public'),
    })
    expect(await causeOf({ settings: { disk: 'nowhere' } })).toMatchObject({
      code: 'backup_invalid_config',
      message: expect.stringContaining('nowhere'),
    })
    expect(await causeOf({ settings: { storage: { nowhere: [''] } } })).toMatchObject({
      code: 'backup_invalid_config',
    })
    expect(await causeOf({ settings: { retention: { daily: -1 } } })).toMatchObject({
      code: 'backup_invalid_config',
    })
  })

  it('boots without a BACKUP_KEY (commands refuse instead)', async () => {
    const fx = await backupApp({ env: { BACKUP_KEY: undefined } })
    await expect(fx.command('backup:run')).rejects.toMatchObject({ code: 'backup_key_missing' })
    await expect(fx.command('backup:list')).rejects.toMatchObject({ code: 'backup_key_missing' })
  })

  it('reads the tenancy settings for the drill checks and the manifest', async () => {
    const fx = await backupApp({ tenancy: { enabled: true, column: 'team_id' } })
    const run = await fx.manager.run()
    expect(run.manifest.tenancy).toEqual({ enabled: true, column: 'team_id' })
  })

  it('keeps VERSION in step with package.json', () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as {
      version: string
    }
    // 0.0.0 until the first changeset is versioned; then they must agree.
    expect(pkg.version === '0.0.0' || pkg.version === VERSION).toBe(true)
  })
})

describe('backup:clean', () => {
  it('deletes what retention no longer keeps, never foreign files, and emits an event', async () => {
    const fx = await backupApp({ settings: { retention: { daily: 2, weekly: 0, monthly: 0 } } })
    const ids: string[] = []
    for (let day = 0; day < 4; day += 1) {
      fx.clock.set(Date.UTC(2026, 11, 10 + day, 1, 30))
      ids.push((await fx.manager.run()).archive.id)
    }
    await fx.disk().put('backups/shop/testing/keep-me.txt', 'not an archive')
    // // The CLI passes --dry-run only to commands that declare it (framework 0.6.2+).
    expect(fx.app.commands.find((c) => c.name === 'backup:clean')?.supportsDryRun).toBe(true)
    const dry = await fx.command('backup:clean', { globals: { dryRun: true } })
    expect(dry.outcome.data).toMatchObject({ deleted: [ids[1], ids[0]], kept: 2, dryRun: true })
    expect(await fx.manager.list()).toHaveLength(4)
    const real = await fx.command('backup:clean')
    expect(real.outcome.data).toMatchObject({ deleted: [ids[1], ids[0]], kept: 2 })
    expect((await fx.manager.list()).map((a) => a.id)).toEqual([ids[3], ids[2]])
    expect(await fx.disk().exists('backups/shop/testing/keep-me.txt')).toBe(true)
    expect(fx.events.at(-1)).toMatchObject({ type: 'backup.cleaned', payload: { kept: 2 } })
    expect((await fx.command('backup:clean')).lines).toContain('info: Nothing to delete.')
  })
})

describe('backup:monitor', () => {
  it('is unhealthy without backups and drills, healthy after both, and again when they age', async () => {
    const fx = await backupApp()
    const empty = await fx.command('backup:monitor')
    expect(empty.outcome.exitCode).toBe(3)
    expect(empty.outcome.data).toMatchObject({
      ok: false,
      problems: ['there is no backup', 'no restore drill has run'],
    })
    await fx.manager.run()
    await fx.manager.drill()
    const healthy = await fx.command('backup:monitor')
    expect(healthy.outcome.exitCode).toBeUndefined()
    expect(healthy.lines.join('\n')).toContain('Backups are healthy')
    fx.clock.advance(27 * 3_600_000)
    const old = await fx.manager.health()
    expect(old.problems).toEqual(['the newest backup is older than 26 hours'])
    fx.clock.advance(8 * 86_400_000)
    expect((await fx.manager.health()).problems).toContain(
      'the last restore drill is older than 8 days',
    )
  })

  it('reports a failed last run and a failed drill', async () => {
    const fx = await backupApp({ settings: { monitor: { maxDrillAgeDays: 0 } } })
    await fx.manager.run()
    const broken = await backupApp({ basePath: fx.basePath, env: { BACKUP_KEY: undefined } })
    await expect(broken.manager.run()).rejects.toBeDefined()
    expect((await fx.manager.health()).problems).toEqual([
      'the last run failed (backup_key_missing)',
    ])
    await expect(broken.manager.drill()).rejects.toBeDefined()
    const status = await fx.manager.status()
    expect(status.lastDrill).toMatchObject({ ok: false, code: 'backup_key_missing' })
  })

  it('ignores a damaged or oversized status file', async () => {
    const fx = await backupApp()
    await fx.disk().put('backups/shop/testing/status.json', '{not json')
    expect(await fx.manager.status()).toEqual({})
    await fx.disk().put('backups/shop/testing/status.json', 'x'.repeat(70_000))
    expect(await fx.manager.status()).toEqual({})
    await fx.disk().put('backups/shop/testing/status.json', '7')
    expect(await fx.manager.status()).toEqual({})
  })
})

describe('events', () => {
  it('a failing event listener never fails a backup', async () => {
    const fx = await backupApp()
    const bus = fx.app.container.make(
      (await import('@strutvane/framework/core')).EventBusToken,
    ) as unknown as { on(type: string, listener: () => void): void }
    bus.on('backup.succeeded', () => {
      throw new Error('listener bug')
    })
    await expect(fx.manager.run()).resolves.toBeDefined()
  })
})

const PROVIDERS = `import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'

export default { app } satisfies ConfigFiles
`

function skeleton(): string {
  const root = tempDir('backup-install-')
  for (const dir of ['bootstrap', 'config']) mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  writeFileSync(join(root, '.env'), 'APP_NAME=Shop\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "shop", "private": true }\n')
  return root
}

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')

describe('installer', () => {
  it('writes the config, a generated key (only in .env), the env keys and the provider', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, CONFIG_PATH)).toBe(CONFIG_SOURCE)
    const env = read(root, '.env')
    const key = /^BACKUP_KEY="?([^"\s]+)"?$/m.exec(env)?.[1]
    expect(key).toMatch(/^base64:[A-Za-z0-9+/]{43}=$/)
    expect(env).toMatch(/^BACKUP_DISK=local$/m)
    expect(env).toMatch(/^BACKUP_ALLOW_RESTORE=false$/m)
    const example = read(root, '.env.example')
    expect(example).toMatch(/^BACKUP_KEY=$/m)
    expect(example).not.toContain((key as string).slice(7))
    expect(read(root, 'bootstrap/providers.ts')).toContain('BackupServiceProvider')
    expect(read(root, 'config/index.ts')).toContain("from './backup.ts'")
    expect(installerDefault).toBe(installer)
  })

  it('prints the prerequisites of the first backup: client tools and their version, the BYPASSRLS role, the lock table (#26)', async () => {
    const result = await runInstaller(installer, { projectRoot: skeleton() })
    const printed = result.messages.map((message) => message.message).join('\n')
    for (const line of PREREQUISITES) expect(printed).toContain(line)
    expect(printed).toMatch(/pg_dump 18/)
    expect(printed).toMatch(/app container/)
    expect(printed).toMatch(/BYPASSRLS/)
    expect(printed).toMatch(/node strut schedule:table/)
    // The README documents the same three steps.
    const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8')
    expect(readme).toContain('### Prerequisites')
    for (const step of ['pg_dump --version', 'BYPASSRLS', 'node strut schedule:table'])
      expect(readme).toContain(step)
  })

  it('is idempotent and never replaces an existing key', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    const first = read(root, '.env')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, '.env')).toBe(first)
    expect(await checkIdempotent(installer, { projectRoot: skeleton() })).toEqual([])
  })

  it('keeps an existing config file', async () => {
    const root = skeleton()
    writeFileSync(join(root, CONFIG_PATH), 'export default { mine: true }\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, CONFIG_PATH)).toBe('export default { mine: true }\n')
  })

  it('uninstalls the provider and plain keys, keeping the keys and the config', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).not.toContain('BackupServiceProvider')
    expect(read(root, 'config/index.ts')).not.toContain('backup.ts')
    const env = read(root, '.env')
    expect(env).toMatch(/^BACKUP_KEY="?base64:/m)
    expect(env).not.toContain('BACKUP_DISK')
    expect(read(root, CONFIG_PATH)).toBe(CONFIG_SOURCE)
  })

  it('writes a config file that resolves to valid settings', async () => {
    const { resolveSettings } = await import('../src/settings.ts')
    // The stub's object, evaluated with a stand-in for defineConfig's env helper.
    const body = CONFIG_SOURCE.slice(
      CONFIG_SOURCE.indexOf('defineConfig((env) => (') + 'defineConfig((env) => ('.length,
      CONFIG_SOURCE.lastIndexOf('))'),
    )
    const env = {
      string: (_k: string, d: string) => d,
      integer: (_k: string, d: number) => d,
      boolean: (_k: string, d: boolean) => d,
    }
    const settings = resolveSettings(new Function('env', `return (${body})`)(env))
    expect(settings).toMatchObject({ disk: 'local', name: 'strutvane', retention: { daily: 7 } })
  })
})
