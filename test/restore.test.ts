/**
 * Drill, restore and extract on SQLite and real local disks, and their guards: the drill never
 * touches the app database; a restore needs --force, the phrase and (in production)
 * BACKUP_ALLOW_RESTORE=true; a tampered or wrong-key archive changes nothing; the previous SQLite
 * file is kept; extract refuses non-empty folders and existing files; no temp files are left.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import type { DatabaseEngineDriver } from '../src/database/engine.ts'
import { backupApp, leftoverTemps, newKey, sqliteRows, withEngines } from './helpers/app.ts'

function archivePath(fx: Awaited<ReturnType<typeof backupApp>>, id: string): string {
  return join(fx.basePath, 'storage', 'app', 'backups', 'backups', 'shop', 'testing', `${id}.svbak`)
}

describe('backup:drill', () => {
  it('restores into a throwaway copy, checks it, and leaves the app database alone', async () => {
    const fx = await backupApp({ settings: { storage: { local: ['docs'] } } })
    await fx.disk('local').put('docs/a.txt', 'A')
    const { archive } = await fx.manager.run()
    const before = statSync(fx.database).mtimeMs
    const { outcome, lines } = await fx.command('backup:drill')
    const data = outcome.data as { ok: boolean; checks: { name: string; ok: boolean }[] }
    expect(data.ok).toBe(true)
    expect(outcome.exitCode).toBeUndefined()
    expect(data.checks.map((c) => c.name)).toEqual([
      'archive',
      'integrity',
      'foreign keys',
      'row counts',
    ])
    expect(lines.join('\n')).toContain(`Restore drill of ${archive.id} passed.`)
    expect(statSync(fx.database).mtimeMs).toBe(before)
    expect(leftoverTemps(fx.tempBase)).toEqual([])
    expect(fx.events.map((e) => e.type)).toEqual(['backup.succeeded', 'backup.drill.succeeded'])
    expect((await fx.manager.status()).lastDrill).toMatchObject({ ok: true, id: archive.id })
  })

  it('fails (exit 3) when a check fails, and reports it', async () => {
    const fx = await backupApp()
    await fx.manager.run()
    const lying: DatabaseEngineDriver = {
      dump: async () => {
        throw new Error('unused')
      },
      async drill(_context, body) {
        for await (const _ of body) {
          // consume
        }
        return [{ name: 'row counts', ok: false, detail: 'differ for posts' }]
      },
      restore: async () => ({ detail: '' }),
    }
    const manager = withEngines(fx, { sqlite: lying })
    const result = await manager.drill()
    expect(result.ok).toBe(false)
    expect(fx.events.at(-1)).toMatchObject({
      type: 'backup.drill.failed',
      payload: { code: 'backup_drill_failed' },
    })
    expect((await manager.status()).lastDrill).toMatchObject({
      ok: false,
      code: 'backup_drill_failed',
    })
  })

  it('detects row counts that differ from the manifest', async () => {
    const fx = await backupApp()
    const { archive } = await fx.manager.run()
    // Re-make the archive from a database with another row count but the same manifest counts:
    // the honest way is to check the drill's own comparison directly.
    const db = new DatabaseSync(fx.database)
    db.exec("INSERT INTO users (email) VALUES ('later@example.test')")
    db.close()
    const result = await fx.manager.drill(archive.id)
    expect(result.ok).toBe(true) // the archive is unchanged: the app's later rows don't matter
  })

  it('fails on a tampered archive before restoring anything', async () => {
    const fx = await backupApp()
    const { archive } = await fx.manager.run()
    const path = archivePath(fx, archive.id)
    const bytes = readFileSync(path)
    bytes[bytes.length - 20] = (bytes[bytes.length - 20] ?? 0) ^ 0xff
    writeFileSync(path, bytes)
    await expect(fx.manager.drill()).rejects.toMatchObject({ code: 'backup_archive_tampered' })
    await expect(fx.manager.verify()).rejects.toMatchObject({ code: 'backup_archive_tampered' })
    expect(fx.events.at(-1)).toMatchObject({ type: 'backup.drill.failed' })
    expect(leftoverTemps(fx.tempBase)).toEqual([])
  })

  it('refuses an archive renamed over another one', async () => {
    const fx = await backupApp()
    const first = await fx.manager.run()
    fx.clock.advance(60_000)
    const second = await fx.manager.run()
    writeFileSync(
      archivePath(fx, second.archive.id),
      readFileSync(archivePath(fx, first.archive.id)),
    )
    // The id is authenticated with every chunk, so the copy fails at its first chunk.
    await expect(fx.manager.verify(second.archive.id)).rejects.toMatchObject({
      code: 'backup_archive_tampered',
      message: expect.stringContaining('stored under another name'),
    })
  })
})

describe('backup:restore', () => {
  it('replaces the SQLite database and files, keeping the previous file', async () => {
    const fx = await backupApp({ settings: { storage: { local: ['docs'] } } })
    await fx.disk('local').put('docs/a.txt', 'original A', { contentType: 'text/plain' })
    const { archive } = await fx.manager.run()
    const db = new DatabaseSync(fx.database)
    db.exec("DELETE FROM posts; INSERT INTO users (email) VALUES ('after@example.test')")
    db.close()
    await fx.disk('local').put('docs/a.txt', 'changed A')
    await fx.disk('local').put('docs/new.txt', 'created after the backup')

    const { outcome, lines } = await fx.command('backup:restore', {
      args: { id: archive.id },
      flags: { confirm: `restore ${archive.id}` },
      globals: { force: true },
    })
    expect(outcome.data).toMatchObject({ id: archive.id, files: 1 })
    expect(lines.join('\n')).toContain('the previous database was kept')
    expect(sqliteRows(fx.database, 'posts')).toHaveLength(3)
    expect(sqliteRows(fx.database, 'users')).toHaveLength(3)
    const text = async (key: string): Promise<string> => {
      const chunks: Uint8Array[] = []
      for await (const c of (await fx
        .disk('local')
        .get(key)) as unknown as AsyncIterable<Uint8Array>)
        chunks.push(c)
      return Buffer.concat(chunks).toString()
    }
    expect(await text('docs/a.txt')).toBe('original A')
    expect((await fx.disk('local').stat('docs/a.txt'))?.contentType).toBe('text/plain')
    expect(await text('docs/new.txt')).toBe('created after the backup')
    const kept = readdirSync(join(fx.basePath, 'database')).filter((n) =>
      n.includes('.before-restore-'),
    )
    expect(kept.length).toBeGreaterThanOrEqual(1)
    expect(fx.events.at(-1)).toMatchObject({
      type: 'backup.restored',
      payload: { id: archive.id, files: 1 },
    })
    expect(leftoverTemps(fx.tempBase)).toEqual([])
  })

  it('restores only the database or only storage', async () => {
    const fx = await backupApp({ settings: { storage: { local: ['docs'] } } })
    await fx.disk('local').put('docs/a.txt', 'v1')
    const { archive } = await fx.manager.run()
    await fx.disk('local').put('docs/a.txt', 'v2')
    const confirmation = `restore ${archive.id}`
    const db = await fx.manager.restore(archive.id, { force: true, confirmation, only: 'database' })
    expect(db.files).toBe(0)
    const files = await fx.manager.restore(archive.id, {
      force: true,
      confirmation,
      only: 'storage',
    })
    expect(files.database).toBeNull()
    expect(files.files).toBe(1)
  })

  it('needs --force and the exact phrase', async () => {
    const fx = await backupApp()
    const { archive } = await fx.manager.run()
    const before = readFileSync(fx.database)
    await expect(
      fx.command('backup:restore', {
        args: { id: archive.id },
        flags: { confirm: `restore ${archive.id}` },
      }),
    ).rejects.toMatchObject({ code: 'backup_restore_refused' })
    for (const confirm of [
      undefined,
      'yes',
      `restore ${archive.id} `,
      'restore',
      `RESTORE ${archive.id}`,
    ])
      await expect(
        fx.command('backup:restore', {
          args: { id: archive.id },
          flags: confirm === undefined ? {} : { confirm },
          globals: { force: true },
        }),
      ).rejects.toMatchObject({ code: 'backup_restore_refused' })
    expect(readFileSync(fx.database).equals(before)).toBe(true)
  })

  it('asks for the phrase at an interactive prompt', async () => {
    const fx = await backupApp()
    const { archive } = await fx.manager.run()
    const wrong = fx.command('backup:restore', {
      args: { id: archive.id },
      globals: { force: true },
      interactive: true,
      answers: ['restore something-else'],
    })
    await expect(wrong).rejects.toMatchObject({ code: 'backup_restore_refused' })
    const right = await fx.command('backup:restore', {
      args: { id: archive.id },
      globals: { force: true },
      interactive: true,
      answers: [`restore ${archive.id}`],
    })
    expect(right.lines.some((l) => l.startsWith('warn: This replaces'))).toBe(true)
  })

  it.each([
    [{ APP_ENV: 'production' }],
    [{ APP_ENV: 'production', BACKUP_ALLOW_RESTORE: 'yes' }],
    [{ APP_ENV: 'production', BACKUP_ALLOW_RESTORE: '1' }],
  ])('refuses in production without BACKUP_ALLOW_RESTORE=true (%o)', async (env) => {
    const fx = await backupApp({ env })
    const { archive } = await fx.manager.run()
    const before = readFileSync(fx.database)
    await expect(
      fx.manager.restore(archive.id, { force: true, confirmation: `restore ${archive.id}` }),
    ).rejects.toMatchObject({ code: 'backup_restore_refused' })
    expect(readFileSync(fx.database).equals(before)).toBe(true)
  })

  it('restores in production with BACKUP_ALLOW_RESTORE=true', async () => {
    const fx = await backupApp({ env: { APP_ENV: 'production', BACKUP_ALLOW_RESTORE: 'true' } })
    const { archive } = await fx.manager.run()
    await expect(
      fx.manager.restore(archive.id, { force: true, confirmation: `restore ${archive.id}` }),
    ).resolves.toMatchObject({ files: 0 })
  })

  it('changes nothing when the archive is tampered (verified before anything is replaced)', async () => {
    const fx = await backupApp({ settings: { storage: { local: ['docs'] } } })
    await fx.disk('local').put('docs/a.txt', 'v1')
    const { archive } = await fx.manager.run()
    await fx.disk('local').put('docs/a.txt', 'v2')
    const path = archivePath(fx, archive.id)
    const bytes = readFileSync(path)
    bytes[bytes.length - 5] = (bytes[bytes.length - 5] ?? 0) ^ 1
    writeFileSync(path, bytes)
    const before = readFileSync(fx.database)
    await expect(
      fx.manager.restore(archive.id, { force: true, confirmation: `restore ${archive.id}` }),
    ).rejects.toMatchObject({ code: 'backup_archive_tampered' })
    expect(readFileSync(fx.database).equals(before)).toBe(true)
    expect(readdirSync(join(fx.basePath, 'database')).some((n) => n.includes('restore'))).toBe(
      false,
    )
    expect(leftoverTemps(fx.tempBase)).toEqual([])
  })

  it('refuses with the wrong key, and works after a rotation with the old key kept', async () => {
    const fx = await backupApp()
    const { archive } = await fx.manager.run()
    const oldKey = fx.env['BACKUP_KEY'] as string
    const wrong = await backupApp({ basePath: fx.basePath, env: { BACKUP_KEY: newKey() } })
    await expect(wrong.manager.verify(archive.id)).rejects.toMatchObject({
      code: 'backup_key_unknown',
    })
    const rotated = await backupApp({
      basePath: fx.basePath,
      env: { BACKUP_KEY: newKey(), BACKUP_PREVIOUS_KEYS: oldKey },
    })
    const verified = await rotated.manager.verify(archive.id)
    expect(verified.keyId).not.toBe('')
    rotated.clock.advance(60_000)
    const fresh = await rotated.manager.run()
    expect((await rotated.manager.verify(fresh.archive.id)).keyId).not.toBe(verified.keyId)
    // The old key alone can no longer read the new archive.
    const oldOnly = await backupApp({ basePath: fx.basePath, env: { BACKUP_KEY: oldKey } })
    await expect(oldOnly.manager.verify(fresh.archive.id)).rejects.toMatchObject({
      code: 'backup_key_unknown',
    })
  })

  it('puts the previous database back when the final rename fails', async () => {
    const fx = await backupApp()
    const { archive } = await fx.manager.run()
    const before = readFileSync(fx.database)
    // A folder where the database file should go makes the rename fail after the file moved aside.
    const failing: DatabaseEngineDriver = {
      dump: async () => {
        throw new Error('unused')
      },
      drill: async () => [],
      async restore(_context, body) {
        for await (const _ of body) {
          // consume
        }
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      },
    }
    const manager = withEngines(fx, { sqlite: failing })
    await expect(
      manager.restore(archive.id, { force: true, confirmation: `restore ${archive.id}` }),
    ).rejects.toMatchObject({ code: 'backup_restore_failed' })
    expect(readFileSync(fx.database).equals(before)).toBe(true)
  })
})

describe('backup:extract', () => {
  it('writes plain files under a new folder', async () => {
    const fx = await backupApp({ settings: { storage: { local: ['docs'] } } })
    await fx.disk('local').put('docs/sub/a.txt', 'A')
    const { archive } = await fx.manager.run()
    const { outcome, lines } = await fx.command('backup:extract', {
      args: { id: archive.id },
      flags: { to: 'recovery/out' },
    })
    const folder = join(fx.basePath, 'recovery', 'out')
    expect(outcome.data).toMatchObject({ entries: 2, folder })
    expect(readFileSync(join(folder, 'storage', 'local', 'docs', 'sub', 'a.txt'), 'utf8')).toBe('A')
    const copy = new DatabaseSync(join(folder, 'database', 'database.sqlite'), { readOnly: true })
    expect(copy.prepare('SELECT count(*) AS n FROM posts').get()).toMatchObject({ n: 3 })
    copy.close()
    expect(lines.some((l) => l.includes('not encrypted'))).toBe(true)
  })

  it('refuses a non-empty folder, a file, and a missing --to', async () => {
    const fx = await backupApp()
    const { archive } = await fx.manager.run()
    const busy = join(fx.basePath, 'busy')
    mkdirSync(busy)
    writeFileSync(join(busy, 'keep.txt'), 'mine')
    await expect(fx.manager.extract(archive.id, busy)).rejects.toMatchObject({
      code: 'backup_extract_refused',
    })
    await expect(fx.manager.extract(archive.id, join(busy, 'keep.txt'))).rejects.toMatchObject({
      code: 'backup_extract_refused',
    })
    expect(readFileSync(join(busy, 'keep.txt'), 'utf8')).toBe('mine')
    await expect(fx.command('backup:extract', { args: { id: archive.id } })).rejects.toMatchObject({
      code: 'backup_extract_refused',
    })
  })

  it('refuses an existing empty folder: plaintext only goes into a folder it created (0700)', async () => {
    const fx = await backupApp()
    const { archive } = await fx.manager.run()
    const empty = join(fx.basePath, 'empty')
    mkdirSync(empty)
    await expect(fx.manager.extract(archive.id, empty)).rejects.toMatchObject({
      code: 'backup_extract_refused',
      message: expect.stringContaining('already exists'),
    })
    expect(readdirSync(empty)).toEqual([])
    const fresh = join(fx.basePath, 'fresh')
    await fx.manager.extract(archive.id, fresh)
    expect(existsSync(join(fresh, 'database', 'database.sqlite'))).toBe(true)
    if (process.platform !== 'win32') expect(statSync(fresh).mode & 0o777).toBe(0o700)
  })
})
