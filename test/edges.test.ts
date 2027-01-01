/**
 * Edge cases across modules: paged and odd storage listings, every credential source, SQLite
 * restore and drill corners, schedule switches, and the commands' less common outcomes.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { filesystem } from '@strutvane/framework'
import type { FileListPage, StorageDisk, StoredFile } from '@strutvane/framework/contracts'
import { describe, expect, it } from 'vitest'
import { backupCommands } from '../src/commands.ts'
import type { DatabaseEngineDriver } from '../src/database/engine.ts'
import { sqliteEngine } from '../src/database/sqlite.ts'
import { describeTarget, resolveTarget } from '../src/database/target.ts'
import { BackupManager } from '../src/manager.ts'
import { listArchives, parseArchiveId, storageEntries } from '../src/storage.ts'
import { backupApp, optionsOf, seedSqlite, tempDir, withEngines } from './helpers/app.ts'

function file(key: string, size = 1): StoredFile {
  return {
    disk: 'fake',
    key,
    size,
    contentType: 'text/plain',
    sha256: '0'.repeat(64),
    visibility: 'private',
    createdAt: '2026-12-13T00:00:00.000Z',
  }
}

/** A disk that lists in pages of `page` items and serves every key's name as its content. */
function pagedDisk(keys: readonly string[], page = 2): StorageDisk {
  const sorted = [...keys].sort()
  return {
    name: 'fake',
    async list(prefix, options = {}): Promise<FileListPage> {
      const matching = sorted.filter((k) => k.startsWith(prefix))
      const start = options.cursor === undefined ? 0 : matching.indexOf(options.cursor) + 1
      const items = matching.slice(start, start + page).map((k) => file(k))
      const last = items.at(-1)
      return { items, ...(start + page < matching.length && last ? { nextCursor: last.key } : {}) }
    },
    async get(key) {
      return new Response(key).body as ReadableStream<Uint8Array>
    },
    put: async () => file('x'),
    exists: async () => true,
    stat: async () => undefined,
    delete: async () => undefined,
    url: async () => '',
    temporaryUrl: async () => '',
  }
}

async function collect(
  iterable: AsyncIterable<{ path: string; body: AsyncIterable<Uint8Array> }>,
): Promise<string[]> {
  const paths: string[] = []
  for await (const entry of iterable) {
    for await (const _ of entry.body) {
      // drain
    }
    paths.push(entry.path)
  }
  return paths
}

describe('storage listings', () => {
  it('pages through every file, once, under each prefix, skipping the backup folder', async () => {
    const disk = pagedDisk([
      'docs/a.txt',
      'docs/b.txt',
      'docs/sub/c.txt',
      'docs2/not-included.txt',
      'docs',
      'backups/shop/x.svbak',
      'other/z.txt',
    ])
    const paths = await collect(
      storageEntries(
        () => disk,
        { fake: ['docs', 'docs/sub', 'backups'], 'bad disk': [''] },
        { disk: 'fake', prefix: 'backups' },
        100,
      ),
    )
    expect(paths).toEqual([
      'storage/fake/docs',
      'storage/fake/docs/a.txt',
      'storage/fake/docs/b.txt',
      'storage/fake/docs/sub/c.txt',
    ])
  })

  it('refuses keys it could not restore, and more files than maxEntries', async () => {
    await expect(
      collect(
        storageEntries(
          () => pagedDisk(['Docs/A.TXT']),
          { fake: [''] },
          { disk: 'x', prefix: 'b' },
          100,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'backup_storage_failed',
    })
    await expect(
      collect(
        storageEntries(
          () => pagedDisk(['a', 'b', 'c', 'd']),
          { fake: [''] },
          { disk: 'x', prefix: 'b' },
          3,
        ),
      ),
    ).rejects.toMatchObject({ code: 'backup_archive_too_large' })
  })

  it('lists archives across pages and ignores everything else', async () => {
    const k = '00112233445566ff'
    const disk = pagedDisk([
      `backups/shop/production/2026-12-13-013000-${k}-0123456789abcdef.svbak`,
      `backups/shop/production/2026-12-12-013000-${k}-0123456789abcdef.svbak`,
      `backups/shop/production/2026-12-11-013000-${k}-0123456789abcdef.svbak`,
      `backups/shop/production/sub/2026-12-10-013000-${k}-0123456789abcdef.svbak`,
      'backups/shop/production/2026-12-10-013000-0123456789abcdef.svbak',
      'backups/shop/production/status.json',
      `backups/shop/productionx/2026-12-09-013000-${k}-0123456789abcdef.svbak`,
    ])
    const archives = await listArchives(disk, 'backups/shop/production')
    expect(archives.map((a) => a.id)).toEqual([
      `2026-12-13-013000-${k}-0123456789abcdef`,
      `2026-12-12-013000-${k}-0123456789abcdef`,
      `2026-12-11-013000-${k}-0123456789abcdef`,
    ])
    expect(archives.every((a) => a.keyId === k)).toBe(true)
  })
})

describe('resolveTarget sources', () => {
  const base = { basePath: process.cwd(), config: () => undefined }
  const env = (values: Record<string, string>) => (name: string) => values[name]

  it('reads DB_URL, DB_MIGRATION_URL, the CA path and a socket', () => {
    const root = tempDir()
    mkdirSync(join(root, 'certs'))
    writeFileSync(join(root, 'certs', 'ca.pem'), 'not a real certificate')
    const runtime = resolveTarget({
      ...base,
      basePath: root,
      env: env({
        APP_ENV: 'local',
        DB_CONNECTION: 'mysql',
        DB_URL: 'mysql://app:pw@db.local/shop', // trufflehog:ignore
        DB_SSL_CA: 'certs/ca.pem',
      }),
    })
    expect(runtime).toMatchObject({
      engine: 'mysql',
      host: 'db.local',
      port: 3306,
      database: 'shop',
      username: 'app',
      password: 'pw',
    })
    expect(runtime.sslCaPath).toBe(join(root, 'certs', 'ca.pem'))
    const owner = resolveTarget({
      ...base,
      env: env({
        APP_ENV: 'local',
        DB_CONNECTION: 'pgsql',
        DB_HOST: '127.0.0.1',
        DB_DATABASE: 'shop',
        DB_MIGRATION_URL: 'postgres://owner:o@127.0.0.1:5433/shop', // trufflehog:ignore
      }),
    })
    expect(owner).toMatchObject({ username: 'owner', password: 'o', port: 5433 })
    const socket = resolveTarget({
      ...base,
      env: env({
        APP_ENV: 'local',
        DB_CONNECTION: 'pgsql',
        DB_SOCKET: '/run/postgresql',
        DB_DATABASE: 'shop',
        DB_SSL_CA: join(root, 'certs', 'ca.pem'),
      }),
    })
    expect(socket.sslCaPath).toBe(join(root, 'certs', 'ca.pem'))
    expect(describeTarget(socket)).toBe('pgsql shop on /run/postgresql as postgres')
    expect(describeTarget({ engine: 'sqlite', filename: '/x' })).toBe('sqlite file')
    expect(describeTarget({ engine: 'mysql' })).toBe('mysql  on localhost: as (default)')
  })

  it('takes a URL without a password, port or user', () => {
    const target = resolveTarget({
      ...base,
      env: env({
        APP_ENV: 'local',
        DB_CONNECTION: 'pgsql',
        DB_HOST: '127.0.0.1',
        DB_DATABASE: 'shop',
        DB_USERNAME: 'app',
        BACKUP_DB_URL: 'postgres://127.0.0.2',
      }),
    })
    expect(target).toMatchObject({
      host: '127.0.0.2',
      port: 5432,
      database: 'shop',
      username: 'app',
    })
  })
})

describe('SQLite corners', () => {
  const context = (dir: string, filename?: string) => ({
    target: { engine: 'sqlite' as const, filename },
    tools: {},
    signal: new AbortController().signal,
    tempDir: dir,
    tenancy: { enabled: false, column: 'tenant_id' },
    parentEnv: process.env,
  })

  it('reports foreign-key violations in a drill', async () => {
    const dir = tempDir()
    const path = join(dir, 'fk.sqlite')
    seedSqlite(path, 1)
    const db = new DatabaseSync(path)
    db.exec(
      "PRAGMA foreign_keys = OFF; INSERT INTO posts (tenant_id, user_id, title) VALUES (NULL, 999, 'orphan')",
    )
    db.close()
    const body = async function* () {
      yield (await import('node:fs')).readFileSync(path)
    }
    const checks = await sqliteEngine.drill(context(dir), body(), {
      format: 'strutvane-backup',
      version: 1,
      id: 'x',
      createdAt: '',
      app: 'a',
      environment: 't',
      versions: {},
      database: null,
      tenancy: { enabled: false, column: 'tenant_id' },
      entries: [],
    })
    expect(checks.find((c) => c.name === 'foreign keys')).toEqual({
      name: 'foreign keys',
      ok: false,
      detail: '1 violation(s)',
    })
    expect(checks.find((c) => c.name === 'row counts')?.ok).toBe(false)
  })

  it('restores where no database exists yet, and refuses a damaged copy without touching the file', async () => {
    const dir = tempDir()
    const source = join(dir, 'source.sqlite')
    seedSqlite(source)
    const bytes = (await import('node:fs')).readFileSync(source)
    const fresh = join(dir, 'fresh.sqlite')
    const result = await sqliteEngine.restore(
      context(dir, fresh),
      (async function* () {
        yield bytes
      })(),
    )
    expect(result.detail).toBe('there was no previous database')
    const damaged = Buffer.from(bytes)
    damaged.fill(0x41, 100, 4096)
    writeFileSync(join(dir, 'keep.sqlite'), bytes)
    await expect(
      sqliteEngine.restore(
        context(dir, join(dir, 'keep.sqlite')),
        (async function* () {
          yield damaged
        })(),
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/backup_restore_failed/) })
    expect((await import('node:fs')).readFileSync(join(dir, 'keep.sqlite')).equals(bytes)).toBe(
      true,
    )
    await expect(
      sqliteEngine.restore(context(dir), (async function* () {})()),
    ).rejects.toMatchObject({
      code: 'backup_database_unsupported',
    })
  })
})

describe('provider options', () => {
  it('schedules only what is switched on, and defaults the tenant column', async () => {
    const off = await backupApp({ settings: { schedule: false } })
    expect(off.app.schedules.length).toBe(0)
    const some = await backupApp({
      settings: { schedule: { run: '0 3 * * *', clean: false, drill: false } },
    })
    expect(some.app.schedules.length).toBe(1)
    const tenancy = await backupApp({ tenancy: { enabled: true, column: '' } })
    expect((await tenancy.manager.run()).manifest.tenancy).toEqual({
      enabled: true,
      column: 'tenant_id',
    })
  })
})

describe('command outcomes', () => {
  it('prints a failed drill and exits 3, formats sizes, and parses --only', async () => {
    const fx = await backupApp({ settings: { storage: { local: [''] } } })
    await fx.disk('local').put('big.bin', randomBytes(3 * 1024 * 1024))
    const run = await fx.command('backup:run')
    expect(run.lines.join('\n')).toMatch(/MB, 2 entries/)
    const listed = await fx.command('backup:list')
    expect(listed.lines.join('\n')).toMatch(/\d+\.\d (KB|MB)/)
    const failing: DatabaseEngineDriver = {
      dump: async () => {
        throw new Error('unused')
      },
      async drill(_context, body) {
        for await (const _ of body) {
          // consume
        }
        return [{ name: 'integrity', ok: false, detail: 'broken' }]
      },
      restore: async () => ({ detail: 'restored' }),
    }
    const manager = withEngines(fx, { sqlite: failing })
    const commands = backupCommands({ manager: () => manager, run: (work) => work() })
    const drill = commands.find((c) => c.name === 'backup:drill')
    const lines: string[] = []
    const out = {
      line: (t: string) => lines.push(t),
      success: (t: string) => lines.push(t),
      info: (t: string) => lines.push(t),
      warn: (t: string) => lines.push(`warn: ${t}`),
      table: (_h: unknown, rows: string[][]) => lines.push(...rows.map((r) => r.join(' '))),
    }
    const outcome = await drill?.run({
      args: {},
      flags: {},
      globals: {},
      out,
      services: {},
    } as never)
    expect(outcome).toMatchObject({ exitCode: 3, data: { ok: false } })
    expect(lines.some((l) => l.startsWith('warn: Restore drill') && l.includes('FAILED'))).toBe(
      true,
    )
    const restore = commands.find((c) => c.name === 'backup:restore')
    const id = (await manager.list())[0]?.id as string
    await expect(
      restore?.run({
        args: { id },
        flags: { only: 'files', confirm: `restore ${id}` },
        globals: { force: true },
        out,
        prompt: { interactive: false },
        services: {},
      } as never),
    ).rejects.toMatchObject({ code: 'backup_invalid_config' })
    const done = await restore?.run({
      args: { id },
      flags: { only: 'database', confirm: `restore ${id}` },
      globals: { force: true },
      out,
      prompt: { interactive: false },
      services: {},
    } as never)
    expect(done).toMatchObject({ data: { database: 'restored', files: 0 } })
  })
})

describe('status file failures', () => {
  it('keeps a good backup when status.json cannot be written', async () => {
    const fx = await backupApp()
    const real = fx.disk()
    const disk = {
      ...real,
      name: 'backups',
      list: real.list.bind(real),
      get: real.get.bind(real),
      exists: real.exists.bind(real),
      delete: real.delete.bind(real),
      stat: real.stat.bind(real),
      put: async (
        key: string,
        body: Parameters<StorageDisk['put']>[1],
        options?: Parameters<StorageDisk['put']>[2],
      ) => {
        if (key.endsWith('status.json')) throw new Error('read-only')
        return real.put(key, body, options)
      },
    }
    const manager = new BackupManager({
      ...optionsOf(fx),
      storage: () => ({
        ...optionsOf(fx).storage(),
        names: () => ['backups', 'local'],
        defaultDisk: 'local',
        disk: (name?: string) => filesystem(name === 'backups' ? disk : fx.disk('local')),
        forTenant: () => filesystem(disk),
        extend: () => undefined,
      }),
    })
    const run = await manager.run()
    expect((await manager.list()).map((a) => a.id)).toEqual([run.archive.id])
    expect(fx.logger.entries.some((e) => e.message === 'backup: could not write status.json')).toBe(
      true,
    )
  })
})

describe('command help', () => {
  // The help text is the first thing an operator copies; an example id the id pattern refuses
  // would fail with backup_not_found and teach the wrong shape.
  it('uses only archive ids in its examples that the id pattern accepts', () => {
    const commands = backupCommands({
      manager: () => {
        throw new Error('not called')
      },
      run: (work) => work(),
    })
    const ids = commands.flatMap((c) =>
      (c.examples ?? []).flatMap(
        (example) => example.match(/\b\d{4}-\d{2}-\d{2}-[0-9a-f-]+/g) ?? [],
      ),
    )
    expect(ids.length).toBeGreaterThan(0)
    for (const id of ids) expect(parseArchiveId(id), id).toBeDefined()
  })

  it('tells the truth about where archives go and what --to accepts', () => {
    const commands = backupCommands({
      manager: () => {
        throw new Error('not called')
      },
      run: (work) => work(),
    })
    const details = (name: string): string => commands.find((c) => c.name === name)?.details ?? ''
    expect(details('backup:run')).toContain('<path>/<name>/<environment>/<id>.svbak')
    expect(details('backup:run')).toContain('APP_ENV')
    expect(details('backup:extract')).not.toMatch(/or be empty/)
  })
})
