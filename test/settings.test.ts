/**
 * `config/backup.ts` validation, keys, retention and the small helpers: every unknown key and bad
 * value is refused by name; retention keeps the right archives and never the last one (property
 * tested); archive ids are parsed strictly.
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { asBackupError, BackupError, HINTS, isBackupError } from '../src/errors.ts'
import { backupKeyring, parseBackupKey } from '../src/keys.ts'
import { isoWeek, selectForDeletion } from '../src/retention.ts'
import { resolveSettings, slug } from '../src/settings.ts'
import {
  type ArchiveInfo,
  archiveFolder,
  environmentFolder,
  newArchiveId,
  ownArchives,
  parseArchiveId,
} from '../src/storage.ts'
import { newKey } from './helpers/app.ts'

describe('resolveSettings', () => {
  it('fills every default', () => {
    expect(resolveSettings(undefined)).toEqual({
      enabled: true,
      name: 'strutvane',
      disk: 'local',
      path: 'backups',
      database: true,
      storage: {},
      retention: { daily: 7, weekly: 4, monthly: 6 },
      schedule: { run: '30 1 * * *', clean: '30 2 * * *', drill: '30 3 * * 0' },
      timeoutMinutes: 60,
      monitor: { maxAgeHours: 26, maxDrillAgeDays: 8 },
      tools: {},
      limits: { maxBytes: 100 * 1024 ** 3, maxEntries: 1_000_000 },
      tempDirectory: undefined,
    })
    expect(resolveSettings({ schedule: false }).schedule).toEqual({
      run: false,
      clean: false,
      drill: false,
    })
    expect(resolveSettings({ storage: { local: ['invoices/', ''] } }).storage).toEqual({
      local: ['invoices', ''],
    })
  })

  it.each([
    [[], 'must export an object'],
    [{ retension: {} }, 'retension is not a setting'],
    [{ retention: { dialy: 3 } }, 'retention.dialy is not a setting'],
    [{ retention: { daily: -1 } }, 'retention.daily must be a whole number'],
    [{ retention: { daily: 1.5 } }, 'retention.daily must be a whole number'],
    [{ retention: 7 }, 'retention must be an object'],
    [{ enabled: 'yes' }, 'enabled must be true or false'],
    [{ name: '' }, 'name must be a non-empty string'],
    [{ disk: '../etc' }, 'disk must be a disk name'],
    [{ path: '/backups' }, 'path must be a storage key'],
    [{ path: 'Backups' }, 'path must be a storage key'],
    [{ path: '../x' }, 'path must be a storage key'],
    [{ storage: ['local'] }, 'storage must map disk names'],
    [{ storage: { local: 'all' } }, 'storage.local must be a list'],
    [{ storage: { local: ['../x'] } }, 'storage.local has a prefix that is not a storage key'],
    [{ storage: { 'my disk': [] } }, 'storage.my disk is not a disk name'],
    [
      { disk: 'local', storage: { local: ['backups'] } },
      'storage.local points into the backup folder',
    ],
    [
      { disk: 'local', storage: { local: ['backups/shop'] } },
      'storage.local points into the backup folder',
    ],
    [{ schedule: { run: '* * * * * *' } }, 'schedule.run is not a valid five-field cron'],
    [{ schedule: { run: 5 } }, 'schedule.run must be a cron expression or false'],
    [{ schedule: { backup: '0 1 * * *' } }, 'schedule.backup is not a setting'],
    [{ schedule: 'daily' }, 'schedule must be an object or false'],
    [{ timeoutMinutes: 0 }, 'timeoutMinutes must be a whole number'],
    [{ monitor: { maxAge: 1 } }, 'monitor.maxAge is not a setting'],
    [{ monitor: 1 }, 'monitor must be an object'],
    [{ tools: { pg_dumpall: ['x'] } }, 'tools.pg_dumpall is not a tool'],
    [
      { tools: { pg_dump: 'pg_dump --file=x; rm -rf /' } },
      'tools.pg_dump must be a non-empty array',
    ],
    [{ tools: { pg_dump: [] } }, 'tools.pg_dump must be a non-empty array'],
    [{ tools: { pg_dump: ['pg_dump', ''] } }, 'tools.pg_dump must be a non-empty array'],
    [{ tools: [] }, 'tools must map tool names'],
    [{ limits: { maxBytes: 10 } }, 'limits.maxBytes must be a whole number'],
    [{ limits: { max: 1 } }, 'limits.max is not a setting'],
    [{ limits: 1 }, 'limits must be an object'],
    [{ tempDirectory: '' }, 'tempDirectory must be a folder path'],
  ])('refuses %o', (raw, message) => {
    let error: unknown
    try {
      resolveSettings(raw)
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(BackupError)
    expect((error as BackupError).code).toBe('backup_invalid_config')
    expect((error as BackupError).message).toContain(message)
  })

  it('slugs the app name into a folder name', () => {
    expect(slug('My Shop!')).toBe('my-shop')
    expect(slug('Café Ünïcode')).toBe('cafe-unicode')
    expect(slug('***')).toBe('app')
    expect(slug('a'.repeat(100)).length).toBe(64)
    expect(resolveSettings({ name: '../../Etc' }).name).toBe('etc')
  })
})

describe('keys', () => {
  it('parses the current and previous keys and finds them by id', () => {
    const current = newKey()
    const old = newKey()
    const env: Record<string, string> = {
      BACKUP_KEY: ` ${current} `,
      BACKUP_PREVIOUS_KEYS: ` ${old} , `,
    }
    const keyring = backupKeyring((n) => env[n])
    expect(keyring.previous).toHaveLength(1)
    expect(keyring.byId(parseBackupKey(old, 'x').id)).toBe(keyring.previous[0])
    expect(keyring.byId(keyring.current.id)).toBe(keyring.current)
  })

  it('names the variable, never the value', () => {
    const value = 'base64:c2hvcnQ='
    try {
      backupKeyring((n) =>
        n === 'BACKUP_KEY'
          ? newKey()
          : n === 'BACKUP_PREVIOUS_KEYS'
            ? `${newKey()},${value}`
            : undefined,
      )
      expect.unreachable()
    } catch (error) {
      expect((error as Error).message).toContain('BACKUP_PREVIOUS_KEYS[1]')
      expect((error as Error).message).not.toContain('c2hvcnQ')
    }
    expect(() => parseBackupKey('a'.repeat(40), 'BACKUP_KEY')).toThrow(/must start with "base64:"/)
  })

  it('compares against a plain-text APP_KEY too', () => {
    const plain = 'p'.repeat(40)
    const asBase64 = `base64:${Buffer.from(plain).toString('base64')}`
    expect(() =>
      backupKeyring((n) => (n === 'BACKUP_KEY' ? asBase64 : n === 'APP_KEY' ? plain : undefined)),
    ).toThrow(expect.objectContaining({ code: 'backup_key_reuses_app_key' }))
  })
})

describe('errors', () => {
  it('has a hint for every code, and wraps foreign errors without their message', () => {
    for (const hint of Object.values(HINTS)) expect(hint.length).toBeGreaterThan(20)
    const wrapped = asBackupError(
      Object.assign(new TypeError('secret path /x'), { code: 'ENOENT' }),
      'backup_storage_failed',
    )
    expect(wrapped.message).toBe('TypeError (ENOENT)')
    expect(asBackupError('weird', 'backup_storage_failed').message).toBe('string')
    const own = new BackupError('backup_timeout', 'x')
    expect(asBackupError(own, 'backup_storage_failed')).toBe(own)
    expect(isBackupError(own, 'backup_timeout')).toBe(true)
    expect(isBackupError(own, 'backup_aborted')).toBe(false)
    expect(own.hint).toBe(HINTS.backup_timeout)
  })
})

const KEY = '00112233445566ff'

function archive(iso: string, index = 0): ArchiveInfo {
  const date = new Date(iso)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const id = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-${KEY}-${index.toString(16).padStart(16, '0')}`
  return { id, key: `backups/shop/production/${id}.svbak`, size: 1, createdAt: date, keyId: KEY }
}

describe('retention', () => {
  it('keeps the newest of each day, week and month', () => {
    const archives = [
      archive('2026-12-13T01:30:00Z'),
      archive('2026-12-13T00:10:00Z'),
      archive('2026-12-12T01:30:00Z'),
      archive('2026-12-11T01:30:00Z'),
      archive('2026-12-01T01:30:00Z'),
      archive('2026-11-20T01:30:00Z'),
      archive('2026-10-05T01:30:00Z'),
      archive('2026-01-05T01:30:00Z'),
    ]
    const { keep, remove } = selectForDeletion(archives, { daily: 2, weekly: 1, monthly: 3 })
    expect(keep.map((a) => a.createdAt.toISOString().slice(0, 16))).toEqual([
      '2026-12-13T01:30',
      '2026-12-12T01:30',
      '2026-11-20T01:30',
      '2026-10-05T01:30',
    ])
    expect(remove).toHaveLength(4)
  })

  it('always keeps the newest archive, even with everything at 0', () => {
    const archives = [archive('2026-12-13T01:30:00Z'), archive('2026-12-12T01:30:00Z')]
    const { keep } = selectForDeletion(archives, { daily: 0, weekly: 0, monthly: 0 })
    expect(keep.map((a) => a.id)).toEqual([archives[0]?.id])
  })

  it('never removes the newest, never keeps more periods than asked (property)', async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 400 * 24 }), { minLength: 1, maxLength: 60 }),
        fc.nat({ max: 10 }),
        fc.nat({ max: 6 }),
        fc.nat({ max: 6 }),
        (hours, daily, weekly, monthly) => {
          const archives = hours.map((h, i) =>
            archive(new Date(Date.UTC(2026, 0, 1) + h * 3_600_000).toISOString(), i),
          )
          const { keep, remove } = selectForDeletion(archives, { daily, weekly, monthly })
          const newest = [...archives].sort((a, b) => b.id.localeCompare(a.id))[0]
          expect(keep.map((a) => a.id)).toContain(newest?.id)
          expect(keep.length + remove.length).toBe(archives.length)
          expect(keep.length).toBeLessThanOrEqual(1 + daily + weekly + monthly)
          const days = new Set(keep.map((a) => a.id.slice(0, 10)))
          expect(days.size).toBe(keep.length > 0 ? days.size : 0)
        },
      ),
      { numRuns: 300 },
    )
  })

  it('computes ISO weeks across year boundaries', () => {
    expect(isoWeek(new Date('2026-12-13T00:00:00Z'))).toBe('2026-W50')
    expect(isoWeek(new Date('2027-01-01T00:00:00Z'))).toBe('2026-W53')
    expect(isoWeek(new Date('2024-12-30T00:00:00Z'))).toBe('2025-W01')
    expect(isoWeek(new Date('2026-01-04T12:00:00Z'))).toBe('2026-W01')
  })
})

describe('archive ids', () => {
  it('makes and parses ids strictly', () => {
    const id = newArchiveId(new Date('2026-02-03T04:05:06.789Z'), KEY)
    expect(id).toMatch(/^2026-02-03-040506-00112233445566ff-[0-9a-f]{16}$/)
    expect(parseArchiveId(id)?.createdAt.toISOString()).toBe('2026-02-03T04:05:06.000Z')
    expect(parseArchiveId(id)?.keyId).toBe(KEY)
    expect(() => newArchiveId(new Date(), 'ABC')).toThrow(TypeError)
    for (const bad of [
      '2026-02-31-000000-00112233445566ff-0123456789abcdef',
      '2026-13-01-000000-00112233445566ff-0123456789abcdef',
      '2026-01-01-000000-00112233445566ff-0123456789ABCDEF',
      '2026-01-01-000000-00112233445566FF-0123456789abcdef',
      '2026-01-01-000000-0123456789abcdef',
      '../2026-01-01-000000-00112233445566ff-0123456789abcdef',
      '2026-01-01-000000-00112233445566ff-0123456789abcdef.svbak',
      '',
    ])
      expect(parseArchiveId(bad)).toBeUndefined()
  })

  it('makes one folder per app and environment', () => {
    expect(archiveFolder('backups', 'shop', 'production')).toBe('backups/shop/production')
    expect(archiveFolder('backups', 'shop', '')).toBe('backups/shop/production')
    expect(environmentFolder('Staging EU')).toBe('staging-eu')
    expect(environmentFolder('../..')).toBe('production')
    expect(environmentFolder('x'.repeat(50))).toHaveLength(32)
  })

  it('keeps only archives made with a key this app holds and not dated in the future', () => {
    const now = Date.parse('2026-12-13T12:00:00Z')
    const mine = archive('2026-12-13T01:30:00Z')
    const other = { ...archive('2026-12-13T02:30:00Z', 1), keyId: 'ffffffffffffffff' }
    const skewed = archive('2026-12-13T12:59:00Z', 2)
    const planted = archive('2099-01-01T00:00:00Z', 3)
    const { own, foreign, future } = ownArchives(
      [planted, skewed, other, mine],
      new Set([KEY]),
      now,
    )
    expect(own).toEqual([skewed, mine])
    expect(foreign).toEqual([other])
    expect(future).toEqual([planted])
  })
})
