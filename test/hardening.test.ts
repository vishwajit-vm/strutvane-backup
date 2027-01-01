/**
 * Regression tests for the security review of 0.1 (one block per class of problem): an archive
 * swapped between the verifying and the restoring pass, apps sharing a bucket, planted or
 * future-dated names, restores outside the configured storage paths, TLS for the package's own
 * connection URLs, untrusted `status.json`, stderr scrubbing, the production guard, the SQLite
 * swap and disk names.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { filesystem } from '@strutvane/framework'
import type { StorageDisk } from '@strutvane/framework/contracts'
import { describe, expect, it } from 'vitest'
import { readArchive } from '../src/archive.ts'
import { sqliteEngine } from '../src/database/sqlite.ts'
import { resolveDrillTarget, resolveTarget } from '../src/database/target.ts'
import { BackupManager, isProduction } from '../src/manager.ts'
import { isDiskName, type Manifest } from '../src/manifest.ts'
import { STDERR_TAIL_BYTES, stderrTail } from '../src/process.ts'
import { listArchives, newArchiveId } from '../src/storage.ts'
import { backupApp, newKey, optionsOf, tempDir } from './helpers/app.ts'
import { craft, honestManifest, innerBytes, pieces, testKeyring } from './helpers/craft.ts'

type Fx = Awaited<ReturnType<typeof backupApp>>

async function text(disk: StorageDisk, key: string): Promise<string> {
  return new Response(await disk.get(key)).text()
}

async function bytesOf(disk: StorageDisk, key: string): Promise<Buffer> {
  return Buffer.from(await new Response(await disk.get(key)).arrayBuffer())
}

/** `disk` with some methods replaced. */
function wrap(disk: StorageDisk, overrides: Partial<StorageDisk>): StorageDisk {
  return new Proxy(disk, {
    get(target, prop) {
      if (Object.hasOwn(overrides, prop)) return Reflect.get(overrides, prop)
      const value: unknown = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** A manager over `fx` whose disks come from `disk(name)`. */
function managerWithDisks(fx: Fx, disk: (name: string) => StorageDisk): BackupManager {
  const options = optionsOf(fx)
  return new BackupManager({
    ...options,
    storage: () => ({
      ...options.storage(),
      disk: (name?: string) => filesystem(disk(name ?? 'local')),
    }),
  })
}

function keyIdOf(id: string): string {
  return id.split('-')[4] ?? ''
}

describe('an archive swapped between passes', () => {
  it('restores, drills and extracts nothing when the archive is replaced after it was verified', async () => {
    const fx = await backupApp({ settings: { storage: { local: ['docs'] } } })
    await fx.disk('local').put('docs/a.txt', 'v1')
    const older = await fx.manager.run()
    fx.clock.advance(60_000)
    await fx.disk('local').put('docs/a.txt', 'v2')
    const newer = await fx.manager.run()
    await fx.disk('local').put('docs/a.txt', 'live')
    const before = readFileSync(fx.database)
    let reads = 0
    const backups = wrap(fx.disk(), {
      get: async (key: string) => {
        if (key !== newer.archive.key) return fx.disk().get(key)
        reads += 1
        // The first (verifying) pass sees the real archive; every later pass an older one.
        return fx.disk().get(reads === 1 ? key : older.archive.key)
      },
    })
    const manager = managerWithDisks(fx, (name) => (name === 'backups' ? backups : fx.disk(name)))
    const id = newer.archive.id
    await expect(
      manager.restore(id, { force: true, confirmation: `restore ${id}` }),
    ).rejects.toMatchObject({
      code: 'backup_archive_mismatch',
      message: expect.stringContaining('replaced on the disk after it was verified'),
    })
    expect(readFileSync(fx.database).equals(before)).toBe(true)
    expect(await text(fx.disk('local'), 'docs/a.txt')).toBe('live')
    reads = 0
    await expect(manager.drill(id)).rejects.toMatchObject({ code: 'backup_archive_mismatch' })
    reads = 0
    const to = join(tempDir(), 'out')
    await expect(manager.extract(id, to)).rejects.toMatchObject({
      code: 'backup_archive_mismatch',
    })
    expect(existsSync(to)).toBe(false)
  })

  it('removes the extract folder when the extraction fails after files were written', async () => {
    const fx = await backupApp({ settings: { storage: { local: ['docs'] } } })
    // Incompressible, so the archive spans several chunks and the first files are written
    // before the cut below.
    await fx.disk('local').put('docs/big.bin', randomBytes(400_000))
    const { archive } = await fx.manager.run()
    let reads = 0
    let wrote = false
    const backups = wrap(fx.disk(), {
      get: async (key: string) => {
        const stream = await fx.disk().get(key)
        if (key !== archive.key) return stream
        reads += 1
        if (reads === 1) return stream
        // The extracting pass breaks off half way.
        const all = Buffer.from(await new Response(stream).arrayBuffer())
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(all.subarray(0, all.length >> 1))
          },
          async pull(controller) {
            // Let the first half reach the folder, then fail the download.
            for (let i = 0; i < 100 && !wrote; i += 1) {
              await new Promise((done) => setTimeout(done, 20))
              wrote = existsSync(to) && readdirSync(to, { recursive: true }).length > 0
            }
            controller.error(new Error('connection reset'))
          },
        })
      },
    })
    const manager = managerWithDisks(fx, (name) => (name === 'backups' ? backups : fx.disk(name)))
    const to = join(tempDir(), 'out')
    await expect(manager.extract(archive.id, to)).rejects.toBeDefined()
    expect(wrote).toBe(true)
    expect(existsSync(to)).toBe(false)
  })

  it('fails an entry that differs from the verified manifest before its sink is ended', async () => {
    const { keyring } = testKeyring()
    const id = newArchiveId(new Date('2026-12-13T01:30:00Z'), keyring.current.id.toString('hex'))
    const entries = [{ path: 'database/database.sqlite', data: Buffer.from('SQLite format 3') }]
    const bytes = await craft(keyring, innerBytes(entries, honestManifest(id, entries)), id)
    const verified = honestManifest(id, [
      { path: 'database/database.sqlite', data: Buffer.from('another') },
    ])
    const ended: string[] = []
    await expect(
      readArchive(pieces(bytes), {
        keyring,
        id,
        maxBytes: 1e9,
        maxEntries: 10,
        expect: verified as Manifest,
        onEntry: (entry) => ({ write: () => undefined, end: () => void ended.push(entry.path) }),
      }),
    ).rejects.toMatchObject({ code: 'backup_archive_mismatch', message: /changed since/ })
    expect(ended).toEqual([])
  })

  it('refuses an archive whose name names another key than its header', async () => {
    const previous = newKey()
    const fx = await backupApp({ env: { BACKUP_PREVIOUS_KEYS: previous } })
    const { archive } = await fx.manager.run()
    const previousId = (await import('../src/keys.ts'))
      .parseBackupKey(previous, 'BACKUP_PREVIOUS_KEYS')
      .id.toString('hex')
    const renamed = archive.id.replace(keyIdOf(archive.id), previousId)
    await fx
      .disk()
      .put(`${fx.manager.folder}/${renamed}.svbak`, await bytesOf(fx.disk(), archive.key))
    await expect(fx.manager.verify(renamed)).rejects.toMatchObject({
      code: 'backup_archive_mismatch',
      message: expect.stringContaining('names key'),
    })
  })
})

describe('apps and environments sharing a bucket', () => {
  it('never lists, cleans or monitors archives made with another key', async () => {
    const fx = await backupApp({ settings: { retention: { daily: 1, weekly: 0, monthly: 0 } } })
    const theirs: string[] = []
    for (let day = 0; day < 3; day += 1) {
      fx.clock.set(Date.UTC(2026, 11, 10 + day, 1, 30))
      theirs.push((await fx.manager.run()).archive.id)
    }
    const options = optionsOf(fx)
    const otherKey = newKey()
    const other = new BackupManager({
      ...options,
      env: (name) => (name === 'BACKUP_KEY' ? otherKey : options.env(name)),
    })
    fx.clock.set(Date.UTC(2026, 11, 13, 1, 30))
    const mine = (await other.run()).archive.id
    expect((await other.clean()).deleted).toEqual([])
    expect((await other.list()).map((a) => a.id)).toEqual([mine])
    expect((await other.health()).archives).toBe(1)
    const all = (await listArchives(fx.disk(), fx.manager.folder)).map((a) => a.id)
    expect(all).toEqual(expect.arrayContaining([...theirs, mine]))
    expect(fx.logger.entries.map((e) => e.message)).toContain(
      'backup: ignored archives this app did not make',
    )
    const cleaned = await fx.manager.clean()
    expect(cleaned.deleted.map((a) => a.id).sort()).toEqual([theirs[0], theirs[1]])
    expect(await fx.disk().exists(`${fx.manager.folder}/${mine}.svbak`)).toBe(true)
  })

  it('keeps each environment in its own folder', async () => {
    const fx = await backupApp()
    await fx.manager.run()
    const staging = new BackupManager({ ...optionsOf(fx), environment: 'staging' })
    expect(staging.folder).toBe('backups/shop/staging')
    expect(await staging.list()).toEqual([])
    expect(await fx.manager.list()).toHaveLength(1)
  })
})

describe('planted and future-dated names', () => {
  it('ignores future-dated names: they never fill retention slots or keep the monitor green', async () => {
    const fx = await backupApp({
      settings: {
        retention: { daily: 2, weekly: 0, monthly: 0 },
        monitor: { maxAgeHours: 26, maxDrillAgeDays: 0 },
      },
    })
    const ids: string[] = []
    for (let day = 0; day < 3; day += 1) {
      fx.clock.set(Date.UTC(2026, 11, 10 + day, 1, 30))
      ids.push((await fx.manager.run()).archive.id)
    }
    const keyId = keyIdOf(ids[0] ?? '')
    for (let i = 1; i <= 7; i += 1)
      await fx
        .disk()
        .put(`${fx.manager.folder}/2099-01-0${i}-000000-${keyId}-${'0'.repeat(15)}${i}.svbak`, 'x')
    expect((await fx.manager.list()).map((a) => a.id)).toEqual([ids[2], ids[1], ids[0]])
    expect((await fx.manager.clean()).deleted.map((a) => a.id)).toEqual([ids[0]])
    fx.clock.set(Date.UTC(2026, 11, 20, 0, 0))
    const health = await fx.manager.health()
    expect(health.newest?.id).toBe(ids[2])
    expect(health.ok).toBe(false)
    expect(health.problems).toContain('the newest backup is older than 26 hours')
  })

  it('ignores a planted newest archive instead of keeping it or stalling retention', async () => {
    const fx = await backupApp({ settings: { retention: { daily: 1, weekly: 0, monthly: 0 } } })
    const ids: string[] = []
    for (let day = 0; day < 2; day += 1) {
      fx.clock.set(Date.UTC(2026, 11, 10 + day, 1, 30))
      ids.push((await fx.manager.run()).archive.id)
    }
    const keyId = keyIdOf(ids[0] ?? '')
    const junk = `2026-12-12-013000-${keyId}-${'f'.repeat(16)}`
    await fx.disk().put(`${fx.manager.folder}/${junk}.svbak`, 'SVBACKUP but junk')
    fx.clock.set(Date.UTC(2026, 11, 12, 2, 0))
    // Retention runs over the real archives only: the newest real one is kept, the junk is
    // neither kept (it takes no slot) nor deleted.
    const preview = await fx.manager.clean({ dryRun: true })
    expect(preview.ignored.map((a) => a.id)).toEqual([junk])
    expect(preview.deleted.map((a) => a.id)).toEqual([ids[0]])
    const first = await fx.manager.clean()
    expect(first.ignored.map((a) => a.id)).toEqual([junk])
    expect(first.kept.map((a) => a.id)).toEqual([ids[1]])
    expect(first.deleted.map((a) => a.id)).toEqual([ids[0]])
    expect((await fx.manager.list()).map((a) => a.id)).toEqual([junk, ids[1]])
    // A real archive made with another key, renamed to look like ours, is ignored too, and the
    // last real archive stays.
    const options = optionsOf(fx)
    const otherKey = newKey()
    const other = new BackupManager({
      ...options,
      env: (name) => (name === 'BACKUP_KEY' ? otherKey : options.env(name)),
    })
    const foreign = await other.run()
    await fx
      .disk()
      .put(`${fx.manager.folder}/${junk}.svbak`, await bytesOf(fx.disk(), foreign.archive.key))
    const second = await fx.manager.clean()
    expect(second.ignored.map((a) => a.id)).toEqual([junk])
    expect(second.deleted).toEqual([])
    expect((await fx.manager.list()).map((a) => a.id)).toEqual([junk, ids[1]])
  })

  it('deletes nothing when an archive it would keep cannot be read', async () => {
    const fx = await backupApp({ settings: { retention: { daily: 1, weekly: 0, monthly: 0 } } })
    for (let day = 0; day < 2; day += 1) {
      fx.clock.set(Date.UTC(2026, 11, 10 + day, 1, 30))
      await fx.manager.run()
    }
    const newest = (await fx.manager.list())[0]
    const backups = wrap(fx.disk(), {
      get: async (key: string) => {
        if (key === newest?.key) throw new Error('503 slow down')
        return fx.disk().get(key)
      },
    })
    const manager = managerWithDisks(fx, (name) => (name === 'backups' ? backups : fx.disk(name)))
    await expect(manager.clean()).rejects.toMatchObject({
      code: 'backup_storage_failed',
      message: expect.stringContaining('Nothing was deleted'),
    })
    expect(await fx.manager.list()).toHaveLength(2)
  })

  it('never deletes a real archive because of renamed copies of real archives', async () => {
    // Write access to the bucket, no key: copy real archives under later names in the same
    // folder (with our key id), hoping retention keeps the copies and deletes the originals.
    const fx = await backupApp({ settings: { retention: { daily: 2, weekly: 0, monthly: 0 } } })
    const ids: string[] = []
    for (let day = 0; day < 3; day += 1) {
      fx.clock.set(Date.UTC(2026, 11, 10 + day, 1, 30))
      ids.push((await fx.manager.run()).archive.id)
    }
    const newest = (await fx.manager.list())[0]
    if (newest === undefined) throw new Error('no archive')
    const bytes = await bytesOf(fx.disk(), newest.key)
    for (const hour of ['20', '21', '22'])
      await fx
        .disk()
        .put(
          `${fx.manager.folder}/2026-12-12-${hour}0000-${newest.keyId}-${'c'.repeat(15)}${hour.at(-1)}.svbak`,
          bytes,
        )
    fx.clock.set(Date.UTC(2026, 11, 12, 23, 0))
    // Exactly what retention deletes without the copies: the two newest real archives stay.
    const result = await fx.manager.clean()
    expect(result.ignored).toHaveLength(3)
    expect(result.kept.map((a) => a.id)).toEqual([ids[2], ids[1]])
    expect(result.deleted.map((a) => a.id)).toEqual([ids[0]])
    const left = (await fx.manager.list()).map((a) => a.id)
    expect(left).toContain(ids[2])
    expect(left).toContain(ids[1])
    // Health does not call a renamed copy a fresh backup.
    const health = await fx.manager.health()
    expect(health.ok).toBe(false)
    expect(health.problems.join('\n')).toMatch(/is not a readable archive of this app/)
  })
})

describe('restoring files', () => {
  async function craftedApp(storage: Record<string, string[]>) {
    const { keyring, value } = testKeyring()
    const fx = await backupApp({ env: { BACKUP_KEY: value }, settings: { storage } })
    const put = async (files: { path: string; data: Buffer; visibility?: 'public' }[]) => {
      const id = newArchiveId(new Date(fx.clock.now()), keyring.current.id.toString('hex'))
      const entries = [
        { path: 'database/database.sqlite', data: readFileSync(fx.database) },
        ...files,
      ]
      const manifest = honestManifest(id, entries)
      const withVisibility = {
        ...manifest,
        entries: manifest.entries.map((entry) => {
          const file = files.find((f) => f.path === entry.path)
          return file?.visibility === undefined
            ? entry
            : { ...entry, visibility: file.visibility, contentType: 'text/html' }
        }),
      }
      await fx
        .disk()
        .put(
          `${fx.manager.folder}/${id}.svbak`,
          await craft(keyring, innerBytes(entries, withVisibility), id),
        )
      return id
    }
    return { fx, put }
  }

  it('refuses files outside the configured storage paths, or in the backup folder, before restoring anything', async () => {
    const { fx, put } = await craftedApp({ local: ['docs'], backups: [''] })
    const before = readFileSync(fx.database)
    for (const path of [
      'storage/local/elsewhere/x.txt',
      'storage/public/x.html',
      `storage/backups/${fx.manager.folder}/status.json`,
    ]) {
      const id = await put([{ path, data: Buffer.from('<script>alert(1)</script>') }])
      await expect(
        fx.manager.restore(id, { force: true, confirmation: `restore ${id}` }),
      ).rejects.toMatchObject({ code: 'backup_restore_refused' })
      fx.clock.advance(1_000)
    }
    expect(readFileSync(fx.database).equals(before)).toBe(true)
    expect(await fx.disk('local').exists('elsewhere/x.txt')).toBe(false)
    expect(await fx.disk('public').exists('x.html')).toBe(false)
  })

  it('restores a file as public only onto a disk that is public', async () => {
    const { fx, put } = await craftedApp({ local: ['docs'], public: ['img'] })
    const id = await put([
      { path: 'storage/local/docs/a.html', data: Buffer.from('a'), visibility: 'public' },
      { path: 'storage/public/img/b.html', data: Buffer.from('b'), visibility: 'public' },
    ])
    const seen: Record<string, unknown> = {}
    const spy = (name: string): StorageDisk =>
      wrap(fx.disk(name), {
        put: async (key: string, body: never, options?: { visibility?: string }) => {
          seen[`${name}:${key}`] = options?.visibility
          return fx.disk(name).put(key, body, options as never)
        },
      })
    const manager = managerWithDisks(fx, spy)
    await manager.restore(id, { force: true, confirmation: `restore ${id}`, only: 'storage' })
    expect(seen).toEqual({ 'local:docs/a.html': 'private', 'public:img/b.html': 'public' })
  })
})

describe('TLS and names for the backup and drill connections', () => {
  const base = {
    APP_ENV: 'production',
    DB_CONNECTION: 'pgsql',
    DB_HOST: '127.0.0.1',
    DB_DATABASE: 'shop',
    DB_USERNAME: 'app',
    DB_PASSWORD: 'p',
  }
  const source = (values: Record<string, string>) => ({
    basePath: process.cwd(),
    env: (name: string) => ({ ...base, ...values })[name as keyof typeof base],
    config: () => undefined,
  })

  it('gives BACKUP_DB_URL the framework rules for its own host', () => {
    const remote = 'postgres://backup:x@db.internal:5432/shop' // trufflehog:ignore
    expect(resolveTarget(source({ BACKUP_DB_URL: remote })).sslMode).toBe('verify-full')
    expect(() => resolveTarget(source({ BACKUP_DB_URL: `${remote}?sslmode=disable` }))).toThrow(
      /BACKUP_DB_SSLMODE/,
    )
    expect(
      resolveTarget(
        source({ BACKUP_DB_URL: `${remote}?sslmode=disable`, BACKUP_DB_UNSAFE_NO_TLS: 'true' }),
      ).sslMode,
    ).toBe('disable')
    expect(
      resolveTarget(source({ BACKUP_DB_URL: remote, BACKUP_DB_SSLMODE: 'require' })).sslMode,
    ).toBe('require')
    const local = resolveTarget(source({ BACKUP_DB_URL: 'postgres://backup:x@localhost/shop' })) // trufflehog:ignore
    expect(local).toMatchObject({ host: 'localhost', username: 'backup', sslMode: undefined })
    expect(
      () => resolveTarget(source({ BACKUP_DB_URL: 'postgres://backup:x@:5432/shop' })), // trufflehog:ignore
    ).toThrow(/must name the server's host|not a valid URL/)
  })

  it('gives BACKUP_DRILL_DB_URL its own connection, checked the same way', () => {
    const app = resolveTarget(source({}))
    const drill = resolveDrillTarget(
      source({ BACKUP_DRILL_DB_URL: 'postgres://drill:d@drill.internal/postgres' }), // trufflehog:ignore
      app,
    )
    expect(drill).toMatchObject({
      host: 'drill.internal',
      username: 'drill',
      password: 'd',
      database: 'postgres',
      sslMode: 'verify-full',
    })
    expect(() =>
      resolveDrillTarget(
        source({
          BACKUP_DRILL_DB_URL: 'postgres://drill:d@drill.internal/postgres?sslmode=prefer', // trufflehog:ignore
        }),
        app,
      ),
    ).toThrow(/BACKUP_DRILL_DB_SSLMODE/)
    expect(resolveDrillTarget(source({ BACKUP_DRILL_DB_URL: ' ' }), app)).toBeUndefined()
    expect(
      resolveDrillTarget(source({ BACKUP_DRILL_DB_URL: 'postgres://d@h/x' }), { engine: 'sqlite' }),
    ).toBeUndefined()
  })

  it('goes where the URL says and sends no other user the app password', () => {
    const local = { APP_ENV: 'local', DB_SOCKET: '/run/postgresql' }
    // The URL names a host: the app's socket would otherwise win in the tool's settings.
    const there = resolveTarget(
      source({ ...local, BACKUP_DB_URL: 'postgres://app@db.internal:5432/shop?sslmode=require' }),
    )
    expect(there.socket).toBeUndefined()
    expect(there.host).toBe('db.internal')
    // Same user, no password in the URL: the app's password is kept.
    expect(there.password).toBe('p')
    // Another user without a password in the URL: the app's password is not sent along.
    const other = resolveTarget(
      source({ ...local, BACKUP_DB_URL: 'postgres://backup@db.internal/shop?sslmode=require' }),
    )
    expect(other.username).toBe('backup')
    expect(other.password).toBeUndefined()
    // Without BACKUP_DB_URL the app's own socket is used as before.
    expect(resolveTarget(source(local)).socket).toBe('/run/postgresql')
  })

  it('refuses database names a dump tool would read as an option or a connection string', () => {
    for (const name of ['-x', 'a=b', 'postgres://evil/x', 'a\nb'])
      expect(() => resolveTarget(source({ DB_DATABASE: name }))).toThrow(/misread/)
    expect(
      () => resolveTarget(source({ BACKUP_DB_URL: 'postgres://b:x@localhost/host%3Devil' })), // trufflehog:ignore
    ).toThrow(/BACKUP_DB_URL names a database/)
    expect(() =>
      resolveDrillTarget(
        source({ BACKUP_DRILL_DB_URL: 'postgres://d:x@localhost/-x' }), // trufflehog:ignore
        resolveTarget(source({})),
      ),
    ).toThrow(/misread/)
  })

  it('refuses an app database named like a drill database', () => {
    // The drill role checks treat strutvane_drill_* as throwaway, and drills drop such databases.
    expect(() => resolveTarget(source({ DB_DATABASE: 'strutvane_drill_shop' }))).toThrow(
      /prefix reserved for throwaway drill databases/,
    )
    expect(() =>
      resolveTarget(
        source({ BACKUP_DB_URL: 'postgres://b:x@db.internal/STRUTVANE_DRILL_x?sslmode=require' }), // trufflehog:ignore
      ),
    ).toThrow(/reserved/)
    expect(resolveTarget(source({ DB_DATABASE: 'shop_strutvane_drill_' })).database).toBe(
      'shop_strutvane_drill_',
    )
  })
})

describe('status.json is untrusted', () => {
  it('reports a malformed or future-dated status instead of trusting it', async () => {
    const fx = await backupApp({ settings: { monitor: { maxAgeHours: 26, maxDrillAgeDays: 8 } } })
    await fx.manager.run()
    const key = `${fx.manager.folder}/status.json`
    const at = new Date(fx.clock.now()).toISOString()
    for (const bad of [
      { lastRun: { at, ok: 'yes' } },
      { lastDrill: { at: 'x', ok: true } },
      { lastDrill: { at, ok: true, extra: 1 } },
      { lastDrill: { at, ok: true, code: 'Not A Code' } },
      { lastRun: { at, ok: true, id: '../x' } },
      { other: true },
      [],
    ]) {
      await fx.disk().put(key, JSON.stringify(bad))
      expect(await fx.manager.status()).toEqual({})
      expect((await fx.manager.health()).problems).toContain(
        'status.json is unreadable or malformed',
      )
    }
    await fx
      .disk()
      .put(key, JSON.stringify({ lastDrill: { at: '2099-01-01T00:00:00.000Z', ok: true } }))
    const health = await fx.manager.health()
    expect(health.problems).toContain('status.json is dated in the future')
    expect(health.ok).toBe(false)
  })

  it('reports a backup folder it cannot list as a problem, not a crash', async () => {
    const fx = await backupApp()
    const options = optionsOf(fx)
    const keyless = new BackupManager({
      ...options,
      env: (name) => (name === 'BACKUP_KEY' ? undefined : options.env(name)),
    })
    const health = await keyless.health()
    expect(health.ok).toBe(false)
    expect(health.problems).toContain('the backups cannot be listed (backup_key_missing)')
  })
})

describe('smaller guards', () => {
  it('scrubs a secret whole before cutting stderr, even when its start was dropped', () => {
    const secret = 'S3cr3t-Value-0123456789'
    const tail = 'x'.repeat(STDERR_TAIL_BYTES - 5)
    // The secret straddles the dropped start: only its end is left in the buffer.
    const partial = Buffer.from(`${secret.slice(8)}\n${tail}`)
    expect(stderrTail(partial, Buffer.byteLength(secret), [secret])).not.toContain(secret.slice(8))
    const whole = Buffer.from(`${tail}${secret}`)
    const shown = stderrTail(whole, 0, [secret])
    expect(shown).not.toContain(secret.slice(-6))
    expect(shown.endsWith('***')).toBe(true)
  })

  it('treats every environment but local, development, dev, testing and test as production', async () => {
    for (const name of ['production', 'Production', 'prod', 'live', 'staging', '', 'prd'])
      expect(isProduction(name)).toBe(true)
    for (const name of ['local', 'development', 'dev', 'testing', 'test', ' Testing '])
      expect(isProduction(name)).toBe(false)
    const fx = await backupApp()
    const staging = new BackupManager({ ...optionsOf(fx), environment: 'staging' })
    expect(() =>
      staging.assertRestoreAllowed('x', { force: true, confirmation: 'restore x' }),
    ).toThrow(/BACKUP_ALLOW_RESTORE/)
  })

  it('keeps every earlier database when two SQLite restores run in the same second', async () => {
    const fx = await backupApp()
    const { archive } = await fx.manager.run()
    const id = archive.id
    await fx.manager.restore(id, { force: true, confirmation: `restore ${id}` })
    await fx.manager.restore(id, { force: true, confirmation: `restore ${id}` })
    const kept = readdirSync(dirname(fx.database)).filter((f) => f.includes('.before-restore-'))
    expect(kept.filter((f) => /\.before-restore-[0-9TZ]+-[0-9a-f]{6}$/.test(f))).toHaveLength(2)
  })

  it('changes nothing when the restored copy cannot be written', async () => {
    const fx = await backupApp()
    const before = readFileSync(fx.database)
    async function* body(): AsyncGenerator<Uint8Array> {
      yield readFileSync(fx.database)
    }
    const target = {
      engine: 'sqlite' as const,
      filename: join(fx.basePath, 'missing', 'db.sqlite'),
    }
    await expect(
      sqliteEngine.restore(
        {
          target,
          tools: {},
          signal: new AbortController().signal,
          tempDir: fx.tempBase,
          tenancy: { enabled: false, column: 'tenant_id' },
          parentEnv: process.env,
        },
        body(),
      ),
    ).rejects.toMatchObject({ code: 'backup_restore_failed' })
    expect(existsSync(target.filename)).toBe(false)
    expect(readFileSync(fx.database).equals(before)).toBe(true)
  })

  it('accepts only lowercase disk names that are not Windows device names', () => {
    expect(isDiskName('local')).toBe(true)
    expect(isDiskName('s3-eu_1')).toBe(true)
    for (const name of ['Local', 'con', 'nul', 'com1', 'lpt9', '', '-x', 'a/b'])
      expect(isDiskName(name)).toBe(false)
  })
})
