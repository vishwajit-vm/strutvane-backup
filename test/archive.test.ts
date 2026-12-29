/**
 * The inner layer and the one strict reader, attacked with archives made with the real key (an
 * attacker who stole BACKUP_KEY, or a bug): zip-slip and absolute paths, Windows paths, link,
 * folder and device entries, duplicate paths, manifests that lie (sizes, hashes, ids, extra or
 * missing entries), data after the manifest, decompression bombs, too many entries, and fuzzed
 * paths and bytes.
 */
import { randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { type ArchiveEntry, archiveStream, MAX_DATA_CHUNK, readArchive } from '../src/archive.ts'
import { isBackupError } from '../src/errors.ts'
import { isSafeStorageKey, type Manifest, parseEntryPath, parseManifest } from '../src/manifest.ts'
import {
  craft,
  honestManifest,
  innerBytes,
  pieces,
  type RawEntry,
  seal,
  testKeyring,
} from './helpers/craft.ts'

const ID = '2026-12-13-013000-0123456789abcdef'

async function read(
  bytes: Buffer,
  keyring: ReturnType<typeof testKeyring>['keyring'],
  options: { maxBytes?: number; maxEntries?: number; id?: string } = {},
): Promise<Manifest> {
  return readArchive(pieces(bytes), {
    keyring,
    id: options.id ?? ID,
    maxBytes: options.maxBytes ?? 1e9,
    maxEntries: options.maxEntries ?? 1000,
  })
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'resolved'
  } catch (error) {
    return isBackupError(error) ? error.code : `other: ${String(error)}`
  }
}

async function attack(
  entries: RawEntry[],
  manifest?: unknown,
  options: Parameters<typeof innerBytes>[2] = {},
) {
  const { keyring } = testKeyring()
  const bytes = await craft(
    keyring,
    innerBytes(entries, manifest ?? honestManifest(ID, entries), options),
  )
  return { keyring, bytes }
}

describe('archive writer and reader', () => {
  it('round-trips entries of every size, delivering bytes to sinks', async () => {
    const { keyring } = testKeyring()
    const big = randomBytes(MAX_DATA_CHUNK * 2 + 5)
    async function* one(b: Buffer): AsyncGenerator<Buffer> {
      yield b
    }
    async function* entries(): AsyncGenerator<ArchiveEntry> {
      yield { path: 'database/database.sqlite', kind: 'database', body: one(big) }
      yield {
        path: 'storage/local/empty.txt',
        kind: 'file',
        disk: 'local',
        key: 'empty.txt',
        body: one(Buffer.alloc(0)),
      }
      yield {
        path: 'storage/s3/tenants/0193/a=b/x.y',
        kind: 'file',
        disk: 's3',
        key: 'tenants/0193/a=b/x.y',
        body: one(Buffer.from('x')),
        visibility: 'public',
        contentType: 'text/plain',
      }
    }
    const chunks: Buffer[] = []
    for await (const c of archiveStream(
      entries(),
      (written) => ({
        ...honestManifest(ID, []),
        database: { engine: 'sqlite', entry: 'database/database.sqlite', tool: 't', tables: null },
        entries: written,
      }),
      keyring.current,
      ID,
    ))
      chunks.push(c)
    const received = new Map<string, Buffer[]>()
    const manifest = await readArchive(pieces(Buffer.concat(chunks)), {
      keyring,
      id: ID,
      maxBytes: 1e9,
      maxEntries: 10,
      onEntry: (entry) => {
        const parts: Buffer[] = []
        received.set(entry.path, parts)
        return { write: (b) => void parts.push(b), end: () => undefined }
      },
    })
    expect(manifest.entries.map((e) => e.path)).toEqual([
      'database/database.sqlite',
      'storage/local/empty.txt',
      'storage/s3/tenants/0193/a=b/x.y',
    ])
    expect(Buffer.concat(received.get('database/database.sqlite') ?? []).equals(big)).toBe(true)
    expect(manifest.entries[2]).toMatchObject({
      visibility: 'public',
      contentType: 'text/plain',
      disk: 's3',
    })
  })

  it('refuses to write a path it could not restore', async () => {
    const { keyring } = testKeyring()
    async function* entries(): AsyncGenerator<ArchiveEntry> {
      async function* none(): AsyncGenerator<Buffer> {}
      yield { path: 'storage/local/../x', kind: 'file', body: none() }
    }
    const run = async (): Promise<void> => {
      for await (const _ of archiveStream(
        entries(),
        () => honestManifest(ID, []),
        keyring.current,
        ID,
      )) {
        // drain
      }
    }
    expect(await codeOf(run())).toBe('backup_storage_failed')
  })

  it.each([
    '../../etc/passwd',
    '/etc/passwd',
    'storage/local/../../../.env',
    'storage/local/./a',
    'storage/local/.env',
    'storage/local/a//b',
    'storage/local/a/',
    'storage/local/A.txt',
    'storage/local/a\\..\\..\\b',
    'storage/local/C:/Windows/x',
    'storage/local/con.txt',
    'storage/local/a.',
    'storage/../local/a',
    'storage/lo cal/a',
    'database/../../.env',
    'database/other.sqlite',
    'storage/local/a\u0000b',
    'files/a',
  ])('refuses the path %j (zip-slip and friends)', async (path) => {
    const entries: RawEntry[] = [{ path, data: Buffer.from('owned') }]
    const { keyring, bytes } = await attack(entries, honestManifest(ID, []))
    let sinkOpened = false
    const code = await codeOf(
      readArchive(pieces(bytes), {
        keyring,
        id: ID,
        maxBytes: 1e9,
        maxEntries: 10,
        onEntry: () => {
          sinkOpened = true
          return undefined
        },
      }),
    )
    expect(code).toBe('backup_archive_invalid')
    expect(sinkOpened).toBe(false)
  })

  it.each([
    [0x4c, 'a link'],
    [0x44, 'a folder'],
    [0x43, 'a device'],
    [0x00, 'a zero type'],
  ])('refuses an entry of type 0x%s (%s)', async (type) => {
    const { keyring, bytes } = await attack([
      { type, path: 'storage/local/link', data: Buffer.from('/etc/passwd') },
    ])
    expect(await codeOf(read(bytes, keyring))).toBe('backup_archive_invalid')
  })

  it('refuses the same path twice', async () => {
    const entries = [
      { path: 'storage/local/a.txt', data: Buffer.from('1') },
      { path: 'storage/local/a.txt', data: Buffer.from('2') },
    ]
    const { keyring, bytes } = await attack(entries)
    expect(await codeOf(read(bytes, keyring))).toBe('backup_archive_invalid')
  })

  it('refuses a manifest that lies about a size, a hash, the list of entries or the id', async () => {
    const entries = [{ path: 'storage/local/a.txt', data: Buffer.from('real') }]
    const honest = honestManifest(ID, entries)
    const first = honest.entries[0] as Manifest['entries'][number]
    const variants: unknown[] = [
      { ...honest, entries: [{ ...first, size: 99 }] },
      { ...honest, entries: [{ ...first, sha256: '0'.repeat(64) }] },
      { ...honest, entries: [] },
      { ...honest, entries: [first, { ...first, path: 'storage/local/b.txt', key: 'b.txt' }] },
      { ...honest, id: '2026-12-01-013000-0123456789abcdef' },
    ]
    for (const manifest of variants) {
      const { keyring, bytes } = await attack(entries, manifest)
      expect(await codeOf(read(bytes, keyring))).toBe('backup_archive_mismatch')
    }
  })

  it('refuses malformed manifests', async () => {
    const entries = [{ path: 'storage/local/a.txt', data: Buffer.from('x') }]
    const honest = honestManifest(ID, entries)
    const first = honest.entries[0] as Manifest['entries'][number]
    const bad: unknown[] = [
      'not json',
      '[]',
      { ...honest, format: 'other' },
      { ...honest, version: 2 },
      { ...honest, id: 5 },
      { ...honest, versions: { a: 1 } },
      { ...honest, tenancy: null },
      { ...honest, database: { engine: 'oracle', entry: 'x', tool: 't', tables: null } },
      {
        ...honest,
        database: { engine: 'pgsql', entry: 'database/database.sqlite', tool: 't', tables: null },
      },
      {
        ...honest,
        database: {
          engine: 'sqlite',
          entry: 'database/database.sqlite',
          tool: 't',
          tables: { a: -1 },
        },
      },
      { ...honest, entries: 'all' },
      { ...honest, entries: [{ ...first, sha256: 'xyz' }] },
      { ...honest, entries: [{ ...first, size: -1 }] },
      { ...honest, entries: [{ ...first, kind: 'database' }] },
      { ...honest, entries: [{ ...first, disk: 'other' }] },
      { ...honest, entries: [{ ...first, visibility: 'world' }] },
      { ...honest, entries: [{ ...first, contentType: 'x'.repeat(300) }] },
      { ...honest, entries: [null] },
    ]
    for (const manifest of bad) {
      const { keyring, bytes } = await attack(entries, manifest)
      expect(await codeOf(read(bytes, keyring))).toBe('backup_archive_invalid')
    }
  })

  it('refuses data after the manifest, a wrong inner magic and a truncated entry', async () => {
    const entries = [{ path: 'storage/local/a.txt', data: Buffer.from('x') }]
    const trailer = await attack(entries, undefined, { trailer: Buffer.from('more') })
    expect(await codeOf(read(trailer.bytes, trailer.keyring))).toBe('backup_archive_invalid')
    const magic = await attack(entries, undefined, { magic: Buffer.from('TAR!!') })
    expect(await codeOf(read(magic.bytes, magic.keyring))).toBe('backup_archive_invalid')
    const { keyring } = testKeyring()
    const inner = innerBytes(entries, honestManifest(ID, entries))
    const cut = await craft(keyring, inner.subarray(0, 12))
    expect(await codeOf(read(cut, keyring))).toBe('backup_archive_invalid')
    const notGzip = await seal(keyring, Buffer.from('plain, not gzip'))
    expect(await codeOf(read(notGzip, keyring))).toBe('backup_archive_invalid')
  })

  it('stops a decompression bomb at maxBytes before handing out its bytes', async () => {
    const { keyring } = testKeyring()
    // 64 MiB of zeros compresses to about 64 KiB: a 1000:1 bomb.
    const zeros = Buffer.alloc(64 * 1_048_576)
    const parts: Buffer[] = [
      Buffer.from([0x53, 0x56, 0x42, 0x49, 0x01, 0x46, 0x00, 0x16]),
      Buffer.from('storage/local/bomb.bin'),
    ]
    for (let i = 0; i < zeros.length; i += MAX_DATA_CHUNK) {
      const len = Buffer.alloc(4)
      len.writeUInt32BE(MAX_DATA_CHUNK)
      parts.push(len, zeros.subarray(i, i + MAX_DATA_CHUNK))
    }
    const bytes = await seal(keyring, gzipSync(Buffer.concat(parts), { level: 9 }))
    expect(bytes.length).toBeLessThan(1_048_576)
    let written = 0
    const code = await codeOf(
      readArchive(pieces(bytes), {
        keyring,
        id: ID,
        maxBytes: 8 * 1_048_576,
        maxEntries: 10,
        onEntry: () => ({
          write: (b) => {
            written += b.length
          },
          end: () => undefined,
        }),
      }),
    )
    expect(code).toBe('backup_archive_too_large')
    expect(written).toBeLessThanOrEqual(8 * 1_048_576)
  })

  it('refuses more entries than maxEntries, oversized chunks, and a huge manifest length', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      path: `storage/local/${i}.txt`,
      data: Buffer.from('x'),
    }))
    const { keyring, bytes } = await attack(many)
    expect(await codeOf(read(bytes, keyring, { maxEntries: 3 }))).toBe('backup_archive_too_large')
    const huge = Buffer.concat([
      Buffer.from([0x53, 0x56, 0x42, 0x49, 0x01, 0x46, 0x00, 0x0f]),
      Buffer.from('storage/local/x'),
      Buffer.from([0x7f, 0xff, 0xff, 0xff]),
    ])
    const chunked = await craft(keyring, huge)
    expect(await codeOf(read(chunked, keyring))).toBe('backup_archive_invalid')
    const manifestLength = Buffer.concat([
      Buffer.from([0x53, 0x56, 0x42, 0x49, 0x01, 0x45, 0xff, 0xff, 0xff, 0xff]),
    ])
    expect(await codeOf(read(await craft(keyring, manifestLength), keyring))).toBe(
      'backup_archive_too_large',
    )
    const zeroPath = Buffer.from([0x53, 0x56, 0x42, 0x49, 0x01, 0x46, 0x00, 0x00])
    expect(await codeOf(read(await craft(keyring, zeroPath), keyring))).toBe(
      'backup_archive_invalid',
    )
  })

  it('needs the database entry the manifest names', async () => {
    const entries = [{ path: 'storage/local/a.txt', data: Buffer.from('x') }]
    const manifest = {
      ...honestManifest(ID, entries),
      database: { engine: 'sqlite', entry: 'database/database.sqlite', tool: 't', tables: null },
    }
    const { keyring, bytes } = await attack(entries, manifest)
    expect(await codeOf(read(bytes, keyring))).toBe('backup_archive_mismatch')
  })

  it('never accepts a path that escapes, whatever the input (fuzz)', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 60, unit: 'binary' }), (path) => {
        const meaning = parseEntryPath(path)
        if (meaning === undefined) return
        expect(path.includes('..')).toBe(false)
        expect(path.startsWith('/')).toBe(false)
        expect(path.includes('\\')).toBe(false)
        expect([...path].some((c) => (c.codePointAt(0) ?? 0) < 0x20)).toBe(false)
        if (meaning.kind === 'file') expect(isSafeStorageKey(meaning.key)).toBe(true)
      }),
      { numRuns: 2000 },
    )
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom('a', 'b', '.', '..', '', 'A', 'x.y', '\\', ':', 'con', '-', '_'), {
          maxLength: 6,
        }),
        (segments) => {
          const meaning = parseEntryPath(`storage/local/${segments.join('/')}`)
          if (meaning !== undefined)
            expect(segments.every((s) => s !== '' && s !== '.' && s !== '..' && s !== 'con')).toBe(
              true,
            )
        },
      ),
      { numRuns: 2000 },
    )
  })

  it('survives random inner bytes with a valid key: only BackupErrors, never a crash (fuzz)', async () => {
    const { keyring } = testKeyring()
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 400 }), async (noise) => {
        const inner = Buffer.concat([
          Buffer.from([0x53, 0x56, 0x42, 0x49, 0x01]),
          Buffer.from(noise),
        ])
        const bytes = await craft(keyring, inner)
        const error = await read(bytes, keyring).catch((e: unknown) => e)
        expect(isBackupError(error)).toBe(true)
      }),
      { numRuns: 150 },
    )
  })

  it('parses a valid manifest and keeps only known fields', () => {
    const manifest = parseManifest({
      ...honestManifest(ID, [{ path: 'storage/local/a', data: Buffer.from('a') }]),
      extra: 1,
    })
    expect(manifest).not.toHaveProperty('extra')
    expect(manifest.entries[0]).toMatchObject({ disk: 'local', key: 'a', kind: 'file' })
  })
})
