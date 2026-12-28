/**
 * The manifest (the archive's last entry) and the entry path grammar (RFC §5).
 *
 * An archive path never becomes a file-system path by itself: a database entry is one of three
 * fixed names, and a storage entry is `storage/<disk>/<key>`, where the key follows the
 * framework's storage key rules (lowercase `[a-z0-9._=-]` segments, each starting with a letter or
 * digit, so no `.`, `..`, hidden names, leading or trailing `/`, backslashes, drive letters or
 * control characters). Anything else is refused before a byte of it is used.
 *
 * @module
 */
import { BackupError } from './errors.ts'

/** The database entry for each engine. */
export const DATABASE_ENTRIES = {
  sqlite: 'database/database.sqlite',
  pgsql: 'database/dump.pgdump',
  mysql: 'database/dump.sql',
  mariadb: 'database/dump.sql',
} as const

/**
 * The engines a backup can hold.
 *
 * @example
 * const engine: DatabaseEngine = 'pgsql'
 */
export type DatabaseEngine = keyof typeof DATABASE_ENTRIES

const ENGINES: ReadonlySet<string> = new Set(Object.keys(DATABASE_ENTRIES))
const DATABASE_PATHS: ReadonlySet<string> = new Set(Object.values(DATABASE_ENTRIES))
const DISK = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SEGMENT = /^[a-z0-9][a-z0-9._=-]{0,127}$/
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/
/** Longest entry path, in bytes. */
export const MAX_PATH_BYTES = 1024

/**
 * Is `key` a storage key by the framework's rules?
 *
 * @example
 * isSafeStorageKey('invoices/7.pdf') // true
 * isSafeStorageKey('../.env') // false
 */
export function isSafeStorageKey(key: string): boolean {
  if (key.length === 0 || key.length > MAX_PATH_BYTES) return false
  return key
    .split('/')
    .every((s) => SEGMENT.test(s) && !s.endsWith('.') && !WINDOWS_RESERVED.test(s))
}

/**
 * Is `name` a disk name we put into entry paths?
 *
 * @example
 * isDiskName('local') // true
 */
export function isDiskName(name: string): boolean {
  // Lowercase only, and never a Windows device name: `extract` makes a folder of it.
  return DISK.test(name) && !WINDOWS_RESERVED.test(name)
}

/**
 * What an entry path means, or `undefined` when it is not one we write.
 *
 * @example
 * parseEntryPath('storage/local/a/b.txt') // { kind: 'file', disk: 'local', key: 'a/b.txt' }
 */
export function parseEntryPath(
  path: string,
):
  | { readonly kind: 'database' }
  | { readonly kind: 'file'; readonly disk: string; readonly key: string }
  | undefined {
  if (Buffer.byteLength(path) > MAX_PATH_BYTES) return undefined
  if (DATABASE_PATHS.has(path)) return { kind: 'database' }
  const match = /^storage\/([^/]+)\/(.+)$/.exec(path)
  if (match === null) return undefined
  const [, disk = '', key = ''] = match
  if (!isDiskName(disk) || !isSafeStorageKey(key)) return undefined
  return { kind: 'file', disk, key }
}

/**
 * One entry as the manifest lists it.
 *
 * @example
 * const entry: ManifestEntry = { path: 'database/dump.sql', kind: 'database', size: 10, sha256: '…' }
 */
export interface ManifestEntry {
  readonly path: string
  readonly kind: 'database' | 'file'
  readonly size: number
  /** Lowercase hex SHA-256 of the entry's bytes. */
  readonly sha256: string
  readonly disk?: string | undefined
  readonly key?: string | undefined
  readonly contentType?: string | undefined
  readonly visibility?: 'private' | 'public' | undefined
}

/**
 * The database part of a manifest.
 *
 * @example
 * const database: ManifestDatabase = { engine: 'sqlite', entry: 'database/database.sqlite', tool: 'node:sqlite', tables: { posts: 3 } }
 */
export interface ManifestDatabase {
  readonly engine: DatabaseEngine
  readonly entry: string
  /** The dump tool and its version (`pg_dump (PostgreSQL) 18.1`), or `node:sqlite`. */
  readonly tool: string
  /** Exact row counts per table at backup time (SQLite only; `null` for server engines). */
  readonly tables: Readonly<Record<string, number>> | null
}

/**
 * The manifest: what was backed up, when, by which versions, with every entry's checksum.
 *
 * @example
 * manifest.entries.length
 */
export interface Manifest {
  readonly format: 'strutvane-backup'
  readonly version: 1
  /** The archive id (its file name without `.svbak`); a renamed archive no longer matches. */
  readonly id: string
  readonly createdAt: string
  readonly app: string
  readonly environment: string
  readonly versions: Readonly<Record<string, string>>
  readonly database: ManifestDatabase | null
  readonly tenancy: { readonly enabled: boolean; readonly column: string }
  readonly entries: readonly ManifestEntry[]
}

const HEX64 = /^[0-9a-f]{64}$/

function invalid(detail: string): BackupError {
  return new BackupError('backup_archive_invalid', `The archive manifest is invalid: ${detail}.`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse and check a manifest's shape (the reader then checks it against what it saw).
 *
 * @example
 * const manifest = parseManifest(JSON.parse(text))
 */
export function parseManifest(value: unknown): Manifest {
  if (!isRecord(value)) throw invalid('not an object')
  if (value['format'] !== 'strutvane-backup' || value['version'] !== 1)
    throw invalid('unknown format or version')
  for (const key of ['id', 'createdAt', 'app', 'environment'] as const)
    if (typeof value[key] !== 'string') throw invalid(`${key} is missing`)
  const versions = value['versions']
  if (!isRecord(versions) || !Object.values(versions).every((v) => typeof v === 'string'))
    throw invalid('versions is malformed')
  const tenancy = value['tenancy']
  if (
    !isRecord(tenancy) ||
    typeof tenancy['enabled'] !== 'boolean' ||
    typeof tenancy['column'] !== 'string'
  )
    throw invalid('tenancy is malformed')
  const database = value['database']
  let parsedDatabase: ManifestDatabase | null = null
  if (database !== null) {
    if (!isRecord(database)) throw invalid('database is malformed')
    const engine = database['engine']
    if (typeof engine !== 'string' || !ENGINES.has(engine)) throw invalid('unknown engine')
    const entry = database['entry']
    if (entry !== DATABASE_ENTRIES[engine as DatabaseEngine])
      throw invalid('database entry does not match its engine')
    if (typeof database['tool'] !== 'string') throw invalid('database tool is missing')
    const tables = database['tables']
    if (
      tables !== null &&
      (!isRecord(tables) ||
        !Object.values(tables).every((n) => Number.isSafeInteger(n) && (n as number) >= 0))
    )
      throw invalid('database tables are malformed')
    parsedDatabase = {
      engine: engine as DatabaseEngine,
      entry: entry as string,
      tool: database['tool'] as string,
      tables: tables as Record<string, number> | null,
    }
  }
  const entries = value['entries']
  if (!Array.isArray(entries)) throw invalid('entries is missing')
  const parsedEntries = entries.map((raw: unknown): ManifestEntry => {
    if (!isRecord(raw)) throw invalid('an entry is malformed')
    const { path, kind, size, sha256 } = raw
    if (typeof path !== 'string' || (kind !== 'database' && kind !== 'file'))
      throw invalid('an entry is malformed')
    if (!Number.isSafeInteger(size) || (size as number) < 0 || typeof sha256 !== 'string')
      throw invalid(`entry ${JSON.stringify(path.slice(0, 80))} is malformed`)
    if (!HEX64.test(sha256)) throw invalid('an entry checksum is malformed')
    const meaning = parseEntryPath(path)
    if (meaning === undefined || meaning.kind !== kind)
      throw invalid('an entry path is not allowed')
    if (meaning.kind === 'file') {
      if (raw['disk'] !== meaning.disk || raw['key'] !== meaning.key)
        throw invalid('an entry names another disk or key than its path')
      const visibility = raw['visibility']
      if (visibility !== undefined && visibility !== 'private' && visibility !== 'public')
        throw invalid('an entry visibility is malformed')
      const contentType = raw['contentType']
      if (
        contentType !== undefined &&
        (typeof contentType !== 'string' || contentType.length > 255)
      )
        throw invalid('an entry content type is malformed')
      return {
        path,
        kind,
        size: size as number,
        sha256,
        disk: meaning.disk,
        key: meaning.key,
        ...(typeof contentType === 'string' ? { contentType } : {}),
        ...(visibility === undefined ? {} : { visibility }),
      }
    }
    if (parsedDatabase === null || path !== parsedDatabase.entry)
      throw invalid('a database entry the manifest does not describe')
    return { path, kind, size: size as number, sha256 }
  })
  return {
    format: 'strutvane-backup',
    version: 1,
    id: value['id'] as string,
    createdAt: value['createdAt'] as string,
    app: value['app'] as string,
    environment: value['environment'] as string,
    versions: versions as Record<string, string>,
    database: parsedDatabase,
    tenancy: { enabled: tenancy['enabled'] as boolean, column: tenancy['column'] as string },
    entries: parsedEntries,
  }
}
