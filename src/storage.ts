/**
 * Archive keys on the backup disk, and the storage files a backup includes (RFC §4, §7).
 *
 * Archive keys are `<path>/<name>/<yyyy-mm-dd-hhmmss>-<16 hex>.svbak` (UTC). Only keys of exactly
 * this shape are listed, read or deleted, so a foreign file in the folder (or a crafted name) is
 * never touched, and the id inside an archive's manifest must equal the one in its key.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import type { StorageDisk, StoredFile } from '@strutvane/framework/contracts'
import type { ArchiveEntry } from './archive.ts'
import { BackupError } from './errors.ts'
import { isDiskName, isSafeStorageKey } from './manifest.ts'

const ID = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})-([0-9a-f]{16})$/
/** The archive file extension. */
export const EXTENSION = '.svbak'
const PAGE = 1000

/**
 * One archive on the backup disk.
 *
 * @example
 * const archive: ArchiveInfo = { id: '2026-12-13-013000-0123456789abcdef', key: 'backups/shop/…', size: 1024, createdAt: new Date() }
 */
export interface ArchiveInfo {
  readonly id: string
  readonly key: string
  readonly size: number
  /** From the id (UTC), not from the disk's metadata. */
  readonly createdAt: Date
}

/**
 * A new archive id for `now`.
 *
 * @example
 * newArchiveId(new Date('2026-12-13T01:30:00Z')) // '2026-12-13-013000-<16 hex>'
 */
export function newArchiveId(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  return `${stamp}-${randomBytes(8).toString('hex')}`
}

/**
 * The time an id names, or `undefined` for anything that is not an archive id.
 *
 * @example
 * parseArchiveId('2026-12-13-013000-0123456789abcdef')?.toISOString() // '2026-12-13T01:30:00.000Z'
 */
export function parseArchiveId(id: string): Date | undefined {
  const match = ID.exec(id)
  if (match === null) return undefined
  const [, y, mo, d, h, mi, s] = match.map(Number)
  const date = new Date(Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 0, h ?? 0, mi ?? 0, s ?? 0))
  // Reject impossible dates (2026-02-31) instead of letting Date roll them over.
  return date.getUTCDate() === d && date.getUTCMonth() === (mo ?? 1) - 1 ? date : undefined
}

/**
 * The folder archives of this app live in.
 *
 * @example
 * archiveFolder('backups', 'shop') // 'backups/shop'
 */
export function archiveFolder(path: string, name: string): string {
  return `${path}/${name}`
}

/**
 * Every archive in `folder`, newest first.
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
      const createdAt = parseArchiveId(id)
      if (createdAt !== undefined) found.push({ id, key: file.key, size: file.size, createdAt })
    }
    cursor = page.nextCursor
  } while (cursor !== undefined)
  return found.sort((a, b) => b.id.localeCompare(a.id))
}

/**
 * Find one archive by id (or the newest when `id` is undefined).
 *
 * @example
 * const archive = await findArchive(disk, folder, undefined)
 */
export async function findArchive(
  disk: StorageDisk,
  folder: string,
  id: string | undefined,
): Promise<ArchiveInfo> {
  if (id !== undefined && parseArchiveId(id) === undefined)
    throw new BackupError(
      'backup_not_found',
      `${JSON.stringify(id.slice(0, 80))} is not an archive id.`,
    )
  const archives = await listArchives(disk, folder)
  const found = id === undefined ? archives[0] : archives.find((archive) => archive.id === id)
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
