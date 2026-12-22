/**
 * The archive's inner layer: entries, the manifest, gzip, and the one strict reader (RFC §5).
 *
 * ```
 * "SVBI" 0x01
 * entry: 'F' | path length (u16 BE) | path | (u32 BE length > 0, bytes)* | u32 0
 * end:   'E' | manifest length (u32 BE) | manifest JSON        (then nothing)
 * ```
 *
 * Entries carry their data in length-prefixed chunks, so a dump of unknown size streams from the
 * dump tool straight into the cipher: nothing unencrypted is written to disk. The manifest comes
 * last because it holds every entry's SHA-256.
 *
 * **Every read of an archive goes through {@link readArchive}** (verify, drill, restore, extract):
 * it refuses unknown entry types (a link, a directory, a device: only `F` and `E` exist), paths
 * outside the grammar in `manifest.ts`, a path seen twice, more than `maxEntries` entries, more
 * than `maxBytes` decompressed, a manifest over 64 MiB, any byte after the manifest, and a
 * manifest that differs from what was read (sizes, hashes, the list of paths, the archive id).
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { pipeline, Readable, type Transform } from 'node:stream'
import { createGunzip, createGzip } from 'node:zlib'
import { type ArchiveHeader, decryptStream, encryptStream } from './crypto.ts'
import { BackupError } from './errors.ts'
import type { BackupKey, BackupKeyring } from './keys.ts'
import {
  MAX_PATH_BYTES,
  type Manifest,
  type ManifestEntry,
  parseEntryPath,
  parseManifest,
} from './manifest.ts'

const INNER_MAGIC = Buffer.from([0x53, 0x56, 0x42, 0x49, 0x01]) // "SVBI" 1
const FILE = 0x46 // 'F'
const END = 0x45 // 'E'
/** Largest data chunk inside an entry. */
export const MAX_DATA_CHUNK = 1_048_576
/** Largest manifest, in bytes. */
export const MAX_MANIFEST_BYTES: number = 64 * 1_048_576

/**
 * One entry to write.
 *
 * @example
 * const entry: ArchiveEntry = { path: 'database/dump.sql', kind: 'database', body: dump }
 */
export interface ArchiveEntry {
  readonly path: string
  readonly kind: 'database' | 'file'
  readonly body: AsyncIterable<Uint8Array>
  readonly disk?: string | undefined
  readonly key?: string | undefined
  readonly contentType?: string | undefined
  readonly visibility?: 'private' | 'public' | undefined
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(n)
  return b
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}

/**
 * Frame entries and the manifest (`finish` builds it from the entries written).
 *
 * @example
 * frameEntries(entries(), (written) => ({ ...base, entries: written }))
 */
export async function* frameEntries(
  entries: AsyncIterable<ArchiveEntry>,
  finish: (written: readonly ManifestEntry[]) => Manifest,
): AsyncGenerator<Buffer> {
  yield INNER_MAGIC
  const written: ManifestEntry[] = []
  const seen = new Set<string>()
  for await (const entry of entries) {
    const meaning = parseEntryPath(entry.path)
    if (meaning === undefined || meaning.kind !== entry.kind || seen.has(entry.path))
      throw new BackupError(
        'backup_storage_failed',
        `Cannot back up ${JSON.stringify(entry.path.slice(0, 120))}: not a storage key this version can restore.`,
      )
    seen.add(entry.path)
    const path = Buffer.from(entry.path, 'utf8')
    yield Buffer.concat([Buffer.from([FILE]), u16(path.length), path])
    const hash = createHash('sha256')
    let size = 0
    for await (const piece of entry.body) {
      let rest = Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength)
      while (rest.length > 0) {
        const part = rest.subarray(0, MAX_DATA_CHUNK)
        rest = rest.subarray(part.length)
        hash.update(part)
        size += part.length
        yield Buffer.concat([u32(part.length), part])
      }
    }
    yield u32(0)
    written.push({
      path: entry.path,
      kind: entry.kind,
      size,
      sha256: hash.digest('hex'),
      disk: entry.disk,
      key: entry.key,
      contentType: entry.contentType,
      visibility: entry.visibility,
    })
  }
  const manifest = Buffer.from(JSON.stringify(finish(written)), 'utf8')
  yield Buffer.concat([Buffer.from([END]), u32(manifest.length), manifest])
}

/**
 * The encrypted archive bytes for some entries: frame → gzip → encrypt, bound to archive `id`
 * (the id is authenticated with every chunk, and must also be the manifest's).
 *
 * @example
 * await disk.put(key, Readable.toWeb(Readable.from(archiveStream(entries, finish, keyring.current, id))))
 */
export function archiveStream(
  entries: AsyncIterable<ArchiveEntry>,
  finish: (written: readonly ManifestEntry[]) => Manifest,
  key: BackupKey,
  id: string,
): AsyncIterable<Buffer> {
  const gzipped = through(frameEntries(entries, finish), createGzip())
  return encryptStream(gzipped, key, id)
}

/**
 * Run `source` through a transform (zlib). An error on either side ends the iteration with that
 * error, and stopping early destroys both (pipeline's guarantees).
 */
function through(source: AsyncIterable<Buffer>, transform: Transform): AsyncIterable<Buffer> {
  return pipeline(Readable.from(source), transform, () => undefined) as AsyncIterable<Buffer>
}

/** Reads exact byte counts from a stream of buffers, counting the total. */
class ByteReader {
  readonly #iterator: AsyncIterator<Buffer>
  readonly #maxBytes: number
  #buffer: Buffer = Buffer.alloc(0)
  #total = 0
  #done = false

  constructor(source: AsyncIterable<Buffer>, maxBytes: number) {
    this.#iterator = source[Symbol.asyncIterator]()
    this.#maxBytes = maxBytes
  }

  async #fill(): Promise<boolean> {
    if (this.#done) return false
    const next = await this.#iterator.next()
    if (next.done === true) {
      this.#done = true
      return false
    }
    this.#total += next.value.length
    if (this.#total > this.#maxBytes)
      throw new BackupError(
        'backup_archive_too_large',
        `The archive unpacks to more than limits.maxBytes (${this.#maxBytes} bytes).`,
      )
    this.#buffer =
      this.#buffer.length === 0 ? next.value : Buffer.concat([this.#buffer, next.value])
    return true
  }

  async read(n: number): Promise<Buffer> {
    while (this.#buffer.length < n)
      if (!(await this.#fill()))
        throw new BackupError(
          'backup_archive_invalid',
          'The archive ends in the middle of an entry.',
        )
    const out = this.#buffer.subarray(0, n)
    this.#buffer = this.#buffer.subarray(n)
    return out
  }

  async atEnd(): Promise<boolean> {
    while (this.#buffer.length === 0) if (!(await this.#fill())) return true
    return false
  }

  async close(): Promise<void> {
    await this.#iterator.return?.()
  }
}

/**
 * Where the reader sends one entry's (authenticated) bytes.
 *
 * @example
 * const sink: EntrySink = { write: (bytes) => file.write(bytes), end: () => file.close() }
 */
export interface EntrySink {
  write(bytes: Buffer): void | Promise<void>
  end(): void | Promise<void>
}

/**
 * Options for {@link readArchive}.
 *
 * @example
 * const options: ReadArchiveOptions = { keyring, id, maxBytes: 1e9, maxEntries: 1e5 }
 */
export interface ReadArchiveOptions {
  readonly keyring: BackupKeyring
  /** The archive id from its storage key: the manifest must name the same one. */
  readonly id: string
  readonly maxBytes: number
  readonly maxEntries: number
  /** A sink for an entry's bytes, or `undefined` to only check them. */
  readonly onEntry?: (
    entry:
      | { readonly kind: 'database'; readonly path: string }
      | {
          readonly kind: 'file'
          readonly path: string
          readonly disk: string
          readonly key: string
        },
  ) => EntrySink | undefined | Promise<EntrySink | undefined>
  readonly onHeader?: (header: ArchiveHeader) => void
  /**
   * The manifest an earlier pass verified: each entry must match it (path, size, sha256) before
   * its sink is ended, so a sink never sees a clean end of bytes that differ.
   */
  readonly expect?: Manifest
}

/**
 * Read and check a whole archive (see the module docs); returns its manifest.
 *
 * @example
 * const manifest = await readArchive(download, { keyring, id, maxBytes, maxEntries })
 */
export async function readArchive(
  source: AsyncIterable<Uint8Array>,
  options: ReadArchiveOptions,
): Promise<Manifest> {
  const plain = through(
    decryptStream(source, options.keyring, options, options.onHeader),
    createGunzip(),
  )
  const reader = new ByteReader(plain, options.maxBytes)
  try {
    return await readEntries(reader, options)
  } catch (error) {
    if (error instanceof BackupError) throw error
    // zlib failing on authenticated bytes means a bug or a key-holder's crafted archive.
    throw new BackupError('backup_archive_invalid', 'The archive contents are not valid.', {
      cause: error,
    })
  } finally {
    await reader.close().catch(() => undefined)
  }
}

async function readEntries(reader: ByteReader, options: ReadArchiveOptions): Promise<Manifest> {
  if (!(await reader.read(INNER_MAGIC.length)).equals(INNER_MAGIC))
    throw new BackupError('backup_archive_invalid', 'The archive contents are not valid.')
  const seen = new Map<string, { size: number; sha256: string }>()
  for (;;) {
    const type = (await reader.read(1))[0]
    if (type === END) break
    if (type !== FILE)
      throw new BackupError(
        'backup_archive_invalid',
        `The archive holds an entry of type 0x${(type ?? 0).toString(16)}; only plain files are allowed (no links, folders or devices).`,
      )
    if (seen.size >= options.maxEntries)
      throw new BackupError(
        'backup_archive_too_large',
        `The archive has more than limits.maxEntries (${options.maxEntries}) entries.`,
      )
    const length = (await reader.read(2)).readUInt16BE(0)
    if (length === 0 || length > MAX_PATH_BYTES)
      throw new BackupError('backup_archive_invalid', 'An archive entry path has a bad length.')
    const path = (await reader.read(length)).toString('utf8')
    const meaning = parseEntryPath(path)
    if (meaning === undefined)
      throw new BackupError(
        'backup_archive_invalid',
        `The archive entry ${JSON.stringify(path.slice(0, 120))} is not an allowed path.`,
      )
    if (seen.has(path))
      throw new BackupError('backup_archive_invalid', 'The archive holds the same path twice.')
    const sink = await options.onEntry?.(
      meaning.kind === 'file' ? { ...meaning, path } : { kind: 'database', path },
    )
    const hash = createHash('sha256')
    let size = 0
    for (;;) {
      const chunk = (await reader.read(4)).readUInt32BE(0)
      if (chunk === 0) break
      if (chunk > MAX_DATA_CHUNK)
        throw new BackupError('backup_archive_invalid', 'An archive data chunk is too large.')
      const bytes = await reader.read(chunk)
      hash.update(bytes)
      size += chunk
      await sink?.write(Buffer.from(bytes))
    }
    const sha256 = hash.digest('hex')
    if (options.expect !== undefined) {
      const expected = options.expect.entries.find((entry) => entry.path === path)
      if (expected === undefined || expected.size !== size || expected.sha256 !== sha256)
        throw new BackupError(
          'backup_archive_mismatch',
          `The entry ${JSON.stringify(path.slice(0, 120))} changed since the archive was verified.`,
        )
    }
    await sink?.end()
    seen.set(path, { size, sha256 })
  }
  const length = (await reader.read(4)).readUInt32BE(0)
  if (length > MAX_MANIFEST_BYTES)
    throw new BackupError('backup_archive_too_large', 'The archive manifest is too large.')
  const text = (await reader.read(length)).toString('utf8')
  if (!(await reader.atEnd()))
    throw new BackupError('backup_archive_invalid', 'The archive has data after its manifest.')
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new BackupError('backup_archive_invalid', 'The archive manifest is not JSON.')
  }
  const manifest = parseManifest(json)
  if (manifest.id !== options.id)
    throw new BackupError(
      'backup_archive_mismatch',
      `The archive stored as ${options.id} says it is ${JSON.stringify(manifest.id.slice(0, 80))}.`,
    )
  if (manifest.entries.length !== seen.size)
    throw new BackupError(
      'backup_archive_mismatch',
      'The manifest lists other entries than the archive holds.',
    )
  for (const entry of manifest.entries) {
    const actual = seen.get(entry.path)
    if (actual === undefined || actual.size !== entry.size || actual.sha256 !== entry.sha256)
      throw new BackupError(
        'backup_archive_mismatch',
        `The entry ${JSON.stringify(entry.path.slice(0, 120))} does not match its checksum.`,
      )
  }
  if (manifest.database !== null && !seen.has(manifest.database.entry))
    throw new BackupError('backup_archive_mismatch', 'The archive has no database entry.')
  return manifest
}
