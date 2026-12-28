/**
 * Archive keys on the backup disk, and the storage files a backup includes (RFC §4, §7).
 *
 * Archive keys are `<path>/<name>/<environment>/<yyyy-mm-dd-hhmmss>-<key id>-<16 hex>.svbak` (UTC;
 * the key id is the 16-hex id of the backup key that encrypted it). Only keys of exactly this shape
 * are listed, read or deleted, so a foreign file in the folder (or a crafted name) is never
 * touched, and the id inside an archive's manifest must equal the one in its key.
 *
 * Two apps or environments that share a bucket never manage each other's archives: the
 * environment is part of the folder, and {@link ownArchives} keeps only archives made with a key
 * this app holds and not dated in the future (a planted `2099-…` name would otherwise fill every
 * retention slot and keep the monitor green).
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import type { StorageDisk, StoredFile } from '@strutvane/framework/contracts'
import type { ArchiveEntry } from './archive.ts'
import { BackupError } from './errors.ts'
import { isDiskName, isSafeStorageKey } from './manifest.ts'

const ID = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})-([0-9a-f]{16})-([0-9a-f]{16})$/
const KEY_ID = /^[0-9a-f]{16}$/
/** The archive file extension. */
export const EXTENSION = '.svbak'
const PAGE = 1000

/**
 * One archive on the backup disk.
 *
 * @example
 * const archive: ArchiveInfo = { id: '2026-12-13-013000-00112233445566ff-0123456789abcdef', key: 'backups/shop/production/…', size: 1024, createdAt: new Date(), keyId: '00112233445566ff' }
 */
export interface ArchiveInfo {
  readonly id: string
  readonly key: string
  readonly size: number
  /** From the id (UTC), not from the disk's metadata. */
  readonly createdAt: Date
  /** The id of the backup key the name says encrypted it (the header must agree). */
  readonly keyId: string
}

/**
 * A new archive id for `now`, made with the key `keyId`.
 *
 * @example
 * newArchiveId(new Date('2026-12-13T01:30:00Z'), '00112233445566ff') // '2026-12-13-013000-00112233445566ff-<16 hex>'
 */
export function newArchiveId(now: Date, keyId: string): string {
  if (!KEY_ID.test(keyId))
    throw new TypeError('newArchiveId: keyId must be 16 lowercase hex digits')
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  return `${stamp}-${keyId}-${randomBytes(8).toString('hex')}`
}

/**
 * The time and key id an archive id names, or `undefined` for anything that is not an archive id.
 *
 * @example
 * parseArchiveId('2026-12-13-013000-00112233445566ff-0123456789abcdef')?.createdAt.toISOString() // '2026-12-13T01:30:00.000Z'
 */
export function parseArchiveId(
  id: string,
): { readonly createdAt: Date; readonly keyId: string } | undefined {
  const match = ID.exec(id)
  if (match === null) return undefined
  const [, y, mo, d, h, mi, s] = match.slice(0, 7).map(Number)
  const date = new Date(Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 0, h ?? 0, mi ?? 0, s ?? 0))
  // Reject impossible dates (2026-02-31) instead of letting Date roll them over.
  if (date.getUTCDate() !== d || date.getUTCMonth() !== (mo ?? 1) - 1) return undefined
  return { createdAt: date, keyId: match[7] ?? '' }
}

/**
 * A folder-safe form of `APP_ENV` (`''` counts as `production`, like the framework).
 *
 * @example
 * environmentFolder('Staging EU') // 'staging-eu'
 */
export function environmentFolder(environment: string): string {
  const out = environment
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '')
  return out === '' ? 'production' : out
}

/**
 * The folder archives of this app and environment live in.
 *
 * @example
 * archiveFolder('backups', 'shop', 'production') // 'backups/shop/production'
 */
export function archiveFolder(path: string, name: string, environment: string): string {
  return `${path}/${name}/${environmentFolder(environment)}`
}

/**
 * Every archive-shaped key in `folder`, newest first, whoever made it (see {@link ownArchives}).
 *
 * @example
 * const archives = await listArchives(disk, 'backups/shop')
 */
export async function listArchives(disk: StorageDisk, folder: string): Promise<ArchiveInfo[]> {
  const found: ArchiveInfo[] = []
  let cursor: string | undefined
  do {
    const page = await disk.list(`${folder}/`, {
      limit: PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    })
    for (const file of page.items) {
      const rest = file.key.slice(folder.length + 1)
      if (!file.key.startsWith(`${folder}/`) || !rest.endsWith(EXTENSION)) continue
      const id = rest.slice(0, -EXTENSION.length)
      const parsed = parseArchiveId(id)
      if (parsed !== undefined) found.push({ id, key: file.key, size: file.size, ...parsed })
    }
    cursor = page.nextCursor
  } while (cursor !== undefined)
  return found.sort((a, b) => b.id.localeCompare(a.id))
}

/** How far in the future an archive id may be dated (clock skew between machines). */
export const FUTURE_SKEW_MS = 3_600_000

/**
 * Split archives into this app's own (a key it holds, not dated more than
 * {@link FUTURE_SKEW_MS} ahead of `now`) and the rest, which list, clean, the newest-archive pick
 * and the monitor ignore.
 *
 * @example
 * const { own, foreign, future } = ownArchives(archives, new Set(keyring.ids), Date.now())
 */
export function ownArchives(
  archives: readonly ArchiveInfo[],
  keyIds: ReadonlySet<string>,
  now: number,
): {
  readonly own: ArchiveInfo[]
  readonly foreign: ArchiveInfo[]
  readonly future: ArchiveInfo[]
} {
  const own: ArchiveInfo[] = []
  const foreign: ArchiveInfo[] = []
  const future: ArchiveInfo[] = []
  for (const archive of archives)
    if (!keyIds.has(archive.keyId)) foreign.push(archive)
    else if (archive.createdAt.getTime() > now + FUTURE_SKEW_MS) future.push(archive)
    else own.push(archive)
  return { own, foreign, future }
}

/**
 * Find one archive by id in `archives` (or the newest of them when `id` is undefined). An
 * explicit id is looked up among every archive-shaped key, so `verify` can say *why* a foreign
 * archive can't be read; the newest is picked only among `own` ones.
 *
 * @example
 * const archive = findArchive(all, own, undefined)
 */
export function findArchive(
  all: readonly ArchiveInfo[],
  own: readonly ArchiveInfo[],
  id: string | undefined,
): ArchiveInfo {
  if (id !== undefined && parseArchiveId(id) === undefined)
    throw new BackupError(
      'backup_not_found',
      `${JSON.stringify(id.slice(0, 80))} is not an archive id.`,
    )
  const found = id === undefined ? own[0] : all.find((archive) => archive.id === id)
  if (found === undefined)
    throw new BackupError(
      'backup_not_found',
      id === undefined ? 'There is no backup yet.' : `No archive ${id}.`,
    )
  return found
}

/**
 * The files a backup includes: every key under each configured prefix of each disk, skipping
 * the backup folder itself, each key once, in a stable order. Files are opened one at a time,
 * while the archive is written.
 *
 * @example
 * for await (const entry of storageEntries(disks, { local: ['invoices'] }, skip, limit)) …
 */
export async function* storageEntries(
  disk: (name: string) => StorageDisk,
  storage: Readonly<Record<string, readonly string[]>>,
  skip: { readonly disk: string; readonly prefix: string },
  maxEntries: number,
): AsyncGenerator<ArchiveEntry> {
  let count = 0
  for (const [name, prefixes] of Object.entries(storage)) {
    if (!isDiskName(name)) continue
    const source = disk(name)
    const seen = new Set<string>()
    for (const prefix of prefixes) {
      let cursor: string | undefined
      do {
        const page = await source.list(prefix === '' ? '' : prefix, {
          limit: PAGE,
          ...(cursor === undefined ? {} : { cursor }),
        })
        for (const file of page.items) {
          if (prefix !== '' && file.key !== prefix && !file.key.startsWith(`${prefix}/`)) continue
          if (name === skip.disk && file.key.startsWith(`${skip.prefix}/`)) continue
          if (seen.has(file.key)) continue
          seen.add(file.key)
          if (!isSafeStorageKey(file.key))
            throw new BackupError(
              'backup_storage_failed',
              `The file ${JSON.stringify(file.key.slice(0, 120))} on disk ${name} has a key this version cannot back up.`,
            )
          count += 1
          if (count >= maxEntries)
            throw new BackupError(
              'backup_archive_too_large',
              `More than limits.maxEntries (${maxEntries}) files to back up.`,
            )
          yield fileEntry(source, name, file)
        }
        cursor = page.nextCursor
      } while (cursor !== undefined)
    }
  }
}

function fileEntry(source: StorageDisk, disk: string, file: StoredFile): ArchiveEntry {
  async function* body(): AsyncGenerator<Uint8Array> {
    const stream = await source.get(file.key)
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) yield chunk
  }
  return {
    path: `storage/${disk}/${file.key}`,
    kind: 'file',
    disk,
    key: file.key,
    body: body(),
    contentType: file.contentType,
    visibility: file.visibility,
  }
}
