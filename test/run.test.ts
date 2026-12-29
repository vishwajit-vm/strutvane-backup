/**
 * `backup:run`, `backup:list` and `backup:verify` end to end on a real app: a real SQLite file,
 * real local disks, real encryption. Plus the run's failure paths: no key, nothing to back up,
 * a failing or interrupted dump (no partial archive, no temp files), a storage failure, and that
 * nothing secret is ever logged or stored in plaintext.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import type { DatabaseEngineDriver } from '../src/database/engine.ts'
import { BackupManager, VERSION } from '../src/manager.ts'
import { listArchives } from '../src/storage.ts'
import { backupApp, leftoverTemps, newKey, optionsOf, withEngines } from './helpers/app.ts'

function filesUnder(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name)
      if (entry.isDirectory()) walk(path)
      else out.push(path)
    }
  }
  walk(dir)
  return out
}

describe('backup:run', () => {
  it('backs up the database and storage into one encrypted archive that verifies', async () => {
    const fx = await backupApp({ settings: { storage: { local: ['invoices'] } } })
    await fx.disk('local').put('invoices/1.pdf', 'PDF-ONE', { contentType: 'application/pdf' })
    await fx.disk('local').put('invoices/2024/2.txt', 'two')
    await fx.disk('local').put('avatars/7.png', 'not included')
    const { outcome, lines } = await fx.command('backup:run')
    const data = outcome.data as { id: string; key: string; entries: number }
    expect(data.entries).toBe(3)
    expect(data.key).toBe(`backups/shop/testing/${data.id}.svbak`)
    expect(data.id).toMatch(/^2026-12-13-013000-[0-9a-f]{16}-[0-9a-f]{16}$/)
    expect(lines.join('\n')).toContain(`Backup ${data.id} stored`)

    const verified = await fx.manager.verify(data.id)
    expect(verified.manifest.entries.map((e) => e.path).sort()).toEqual([
      'database/database.sqlite',
      'storage/local/invoices/1.pdf',
      'storage/local/invoices/2024/2.txt',
    ])
    expect(verified.manifest.database).toMatchObject({
      engine: 'sqlite',
      tables: { migrations: 1, posts: 3, users: 3 },
    })
    expect(verified.manifest.entries.find((e) => e.key === 'invoices/1.pdf')?.contentType).toBe(
      'application/pdf',
    )
    expect(verified.manifest.versions).toMatchObject({ backup: VERSION })
    expect(fx.events.map((e) => e.type)).toEqual(['backup.succeeded'])
    expect(leftoverTemps(fx.tempBase)).toEqual([])
  })

  it('stores nothing readable: no table name, row text or file content in the archive bytes', async () => {
    const fx = await backupApp({ settings: { storage: { local: [''] } } })
    await fx.disk('local').put('secret/plan.txt', 'TOP-SECRET-PLAN-CONTENT')
    const run = await fx.manager.run()
    const files = filesUnder(join(fx.basePath, 'storage', 'app', 'backups'))
    const archive = files.find((f) => f.endsWith('.svbak'))
    expect(archive).toBeDefined()
    const bytes = readFileSync(archive as string)
    expect(bytes.subarray(0, 8).toString('ascii')).toBe('SVBACKUP')
    for (const needle of [
      'TOP-SECRET',
      'user0@example.test',
      'CREATE TABLE',
      'posts',
      'SQLite format',
    ])
      expect(bytes.includes(Buffer.from(needle))).toBe(false)
    expect(run.archive.size).toBe(statSync(archive as string).size)
  })

  it('never logs or emits the keys, and keeps them out of the config tree', async () => {
    const fx = await backupApp()
    await fx.manager.run()
    const key = fx.env['BACKUP_KEY'] as string
    const appKey = fx.env['APP_KEY'] as string
    for (const secret of [key, appKey, key.slice(7)]) {
      expect(fx.logger.text()).not.toContain(secret)
      expect(JSON.stringify(fx.events)).not.toContain(secret)
    }
    expect(JSON.stringify(fx.app.config('backup'))).not.toContain(key.slice(7))
  })

  it('lists archives newest first and finds the newest by default', async () => {
    const fx = await backupApp()
    const first = await fx.manager.run()
    fx.clock.advance(3_600_000)
    const second = await fx.manager.run()
    // A foreign file in the folder is ignored.
    await fx.disk().put('backups/shop/testing/notes.txt', 'mine')
    await fx
      .disk()
      .put(
        'backups/shop/testing/2026-13-45-999999-0123456789abcdef-0123456789abcdef.svbak',
        'bad date',
      )
    const { outcome, lines } = await fx.command('backup:list')
    expect((outcome.data as { id: string }[]).map((a) => a.id)).toEqual([
      second.archive.id,
      first.archive.id,
    ])
    expect(lines.join('\n')).toContain(second.archive.id)
    expect((await fx.manager.verify()).archive.id).toBe(second.archive.id)
    const verified = await fx.command('backup:verify', { args: { id: first.archive.id } })
    expect((verified.outcome.data as { id: string; keyId: string }).keyId).toMatch(/^[0-9a-f]{16}$/)
  })

  it('says so when there is no backup yet', async () => {
    const fx = await backupApp()
    const { lines } = await fx.command('backup:list')
    expect(lines).toContain('info: There is no backup yet.')
    await expect(fx.manager.verify()).rejects.toMatchObject({ code: 'backup_not_found' })
    await expect(fx.manager.verify('../../etc/passwd')).rejects.toMatchObject({
      code: 'backup_not_found',
    })
  })

  it('backs up only the database or only storage', async () => {
    const fx = await backupApp({ settings: { storage: { local: ['invoices'] } } })
    await fx.disk('local').put('invoices/1.pdf', 'x')
    const db = await fx.manager.run({ only: 'database' })
    expect(db.manifest.entries.map((e) => e.kind)).toEqual(['database'])
    const files = await fx.manager.run({ only: 'storage' })
    expect(files.manifest.database).toBeNull()
    expect(files.manifest.entries.map((e) => e.kind)).toEqual(['file'])
    await expect(fx.command('backup:run', { flags: { only: 'everything' } })).rejects.toMatchObject(
      {
        code: 'backup_invalid_config',
      },
    )
  })

  it('refuses when there is nothing to back up', async () => {
    const fx = await backupApp({ settings: { database: false } })
    await expect(fx.manager.run()).rejects.toMatchObject({ code: 'backup_nothing_to_back_up' })
  })

  it('never backs up its own folder, even when the whole disk is included', async () => {
    const fx = await backupApp({ settings: { disk: 'local', storage: { local: [''] } } })
    await fx.disk('local').put('a.txt', 'a')
    const first = await fx.manager.run()
    fx.clock.advance(1000)
    const second = await fx.manager.run()
    expect(second.manifest.entries.map((e) => e.path)).toEqual([
      'database/database.sqlite',
      'storage/local/a.txt',
    ])
    expect(first.manifest.entries).toHaveLength(2)
  })

  it.each([
    [{ BACKUP_KEY: undefined }, 'backup_key_missing'],
    [{ BACKUP_KEY: 'short' }, 'backup_key_invalid'],
    [{ BACKUP_KEY: 'base64:c2hvcnQ=' }, 'backup_key_invalid'],
    [{ BACKUP_KEY: 'base64:!!!notbase64!!!' }, 'backup_key_invalid'],
    [{ BACKUP_PREVIOUS_KEYS: 'base64:abc' }, 'backup_key_invalid'],
  ] as const)('fails closed without a usable key (%o → %s)', async (env, code) => {
    const fx = await backupApp({ env })
    await expect(fx.manager.run()).rejects.toMatchObject({ code })
    expect(fx.events.map((e) => e.type)).toEqual(['backup.failed'])
    expect(fx.events[0]?.payload).toMatchObject({ code })
    expect(await listArchives(fx.disk(), fx.manager.folder)).toEqual([])
    expect(leftoverTemps(fx.tempBase)).toEqual([])
  })

  it('refuses a BACKUP_KEY equal to APP_KEY (or a previous APP_KEY)', async () => {
    const shared = newKey()
    const same = await backupApp({ env: { APP_KEY: shared, BACKUP_KEY: shared } })
    await expect(same.manager.run()).rejects.toMatchObject({ code: 'backup_key_reuses_app_key' })
    const old = newKey()
    const previous = await backupApp({
      env: { APP_PREVIOUS_KEYS: `${newKey()},${old}`, BACKUP_KEY: old },
    })
    await expect(previous.manager.run()).rejects.toMatchObject({
      code: 'backup_key_reuses_app_key',
    })
  })

  it('deletes the partial archive and its temp files when the dump fails midway', async () => {
    const fx = await backupApp()
    const failing: DatabaseEngineDriver = {
      async dump() {
        async function* body(): AsyncGenerator<Uint8Array> {
          yield Buffer.alloc(200_000, 7)
          throw new Error('disk on fire')
        }
        return { body: body(), tool: 'fake', tables: () => null, done: async () => undefined }
      },
      drill: async () => [],
      restore: async () => ({ detail: '' }),
    }
    const manager = withEngines(fx, { sqlite: failing })
    await expect(manager.run()).rejects.toMatchObject({ code: 'backup_storage_failed' })
    expect(await manager.list()).toEqual([])
    expect(
      filesUnder(join(fx.basePath, 'storage', 'app', 'backups')).filter((f) =>
        f.endsWith('.svbak'),
      ),
    ).toEqual([])
    expect(leftoverTemps(fx.tempBase)).toEqual([])
    const status = await manager.status()
    expect(status.lastRun).toMatchObject({ ok: false, code: 'backup_storage_failed' })
  })

  it('stops on Ctrl+C: aborted, nothing kept, no temp files', async () => {
    const fx = await backupApp({ settings: { storage: { local: [''] } } })
    for (let i = 0; i < 20; i += 1)
      await fx.disk('local').put(`f/${i}.bin`, Buffer.alloc(10_000, i))
    const controller = new AbortController()
    const slow: DatabaseEngineDriver = {
      async dump() {
        async function* body(): AsyncGenerator<Uint8Array> {
          yield Buffer.alloc(1000)
          controller.abort()
          yield Buffer.alloc(1000)
        }
        return { body: body(), tool: 'fake', tables: () => null, done: async () => undefined }
      },
      drill: async () => [],
      restore: async () => ({ detail: '' }),
    }
    const manager = withEngines(fx, { sqlite: slow })
    await expect(manager.run({ signal: controller.signal })).rejects.toMatchObject({
      code: 'backup_aborted',
    })
    expect(await manager.list()).toEqual([])
    expect(leftoverTemps(fx.tempBase)).toEqual([])
  })

  it('reports a storage failure and removes its temp files', async () => {
    const fx = await backupApp()
    const disk = fx.disk()
    const broken = {
      names: () => ['backups'],
      defaultDisk: 'backups',
      disk: () => ({
        ...disk,
        name: 'backups',
        put: async () => {
          throw Object.assign(new Error('EACCES: permission denied, open /secret/path'), {
            code: 'EACCES',
          })
        },
        list: disk.list.bind(disk),
        delete: disk.delete.bind(disk),
        exists: disk.exists.bind(disk),
        get: disk.get.bind(disk),
      }),
      forTenant: () => disk,
      extend: () => undefined,
    }
    const manager = new BackupManager({ ...optionsOf(fx), storage: () => broken as never })
    const error = await manager.run().catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'backup_storage_failed', message: 'Error (EACCES)' })
    expect(leftoverTemps(fx.tempBase)).toEqual([])
  })

  it('takes a consistent SQLite snapshot while another connection holds a write transaction', async () => {
    const fx = await backupApp()
    const writer = new DatabaseSync(fx.database)
    writer.exec("BEGIN IMMEDIATE; INSERT INTO users (email) VALUES ('uncommitted@example.test');")
    try {
      const run = await fx.manager.run()
      expect(run.manifest.database?.tables).toMatchObject({ users: 3 })
    } finally {
      writer.exec('ROLLBACK')
      writer.close()
    }
  })

  it('refuses an in-memory or missing SQLite database', async () => {
    const memory = await backupApp({ env: { DB_DATABASE: ':memory:' }, seed: false })
    await expect(memory.manager.run()).rejects.toMatchObject({
      code: 'backup_database_unsupported',
    })
    const missing = await backupApp({ seed: false })
    await expect(missing.manager.run()).rejects.toMatchObject({
      code: 'backup_database_unsupported',
    })
  })

  it('reports a damaged SQLite file instead of archiving it', async () => {
    const fx = await backupApp({ seed: false })
    writeFileSync(fx.database, Buffer.alloc(4096, 0x41))
    await expect(fx.manager.run()).rejects.toMatchObject({ code: 'backup_tool_failed' })
    expect(leftoverTemps(fx.tempBase)).toEqual([])
  })
})
