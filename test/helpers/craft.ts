/**
 * Hand-made archives for attack tests: raw inner bytes (any entry type, any path, any manifest),
 * gzipped and encrypted with a real key, exactly as an attacker who stole the key could make.
 */
import { createHash, randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { encryptStream } from '../../src/crypto.ts'
import { type BackupKeyring, backupKeyring } from '../../src/keys.ts'
import type { Manifest } from '../../src/manifest.ts'

/** A keyring over a fresh key (plus optional previous keys). */
export function testKeyring(previous: readonly string[] = []): {
  keyring: BackupKeyring
  value: string
} {
  const value = `base64:${randomBytes(32).toString('base64')}`
  const env: Record<string, string> = {
    BACKUP_KEY: value,
    BACKUP_PREVIOUS_KEYS: previous.join(','),
  }
  return { keyring: backupKeyring((name) => env[name]), value }
}

/** One raw entry: a type byte, a path and data. */
export interface RawEntry {
  readonly type?: number
  readonly path: string
  readonly data?: Buffer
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

/** A manifest describing `entries` honestly (callers then tamper with it). */
export function honestManifest(id: string, entries: readonly RawEntry[]): Manifest {
  const hasDb = entries.some((e) => e.path.startsWith('database/'))
  return {
    format: 'strutvane-backup',
    version: 1,
    id,
    createdAt: '2026-12-13T01:30:00.000Z',
    app: 'shop',
    environment: 'testing',
    versions: { backup: '0.1.0' },
    database: hasDb
      ? { engine: 'sqlite', entry: 'database/database.sqlite', tool: 'node:sqlite', tables: null }
      : null,
    tenancy: { enabled: false, column: 'tenant_id' },
    entries: entries.map((e) => {
      const data = e.data ?? Buffer.alloc(0)
      const file = /^storage\/([^/]+)\/(.+)$/.exec(e.path)
      return {
        path: e.path,
        kind: e.path.startsWith('database/') ? ('database' as const) : ('file' as const),
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
        ...(file === null ? {} : { disk: file[1] as string, key: file[2] as string }),
      }
    }),
  }
}

/** The inner (plaintext, uncompressed) bytes for entries and a manifest. */
export function innerBytes(
  entries: readonly RawEntry[],
  manifest: unknown,
  options: { readonly trailer?: Buffer; readonly magic?: Buffer } = {},
): Buffer {
  const parts: Buffer[] = [options.magic ?? Buffer.from([0x53, 0x56, 0x42, 0x49, 0x01])]
  for (const entry of entries) {
    const path = Buffer.from(entry.path, 'utf8')
    parts.push(Buffer.from([entry.type ?? 0x46]), u16(path.length), path)
    const data = entry.data ?? Buffer.alloc(0)
    if (data.length > 0) parts.push(u32(data.length), data)
    parts.push(u32(0))
  }
  const json = Buffer.from(
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
    'utf8',
  )
  parts.push(Buffer.from([0x45]), u32(json.length), json)
  if (options.trailer !== undefined) parts.push(options.trailer)
  return Buffer.concat(parts)
}

/** The archive id test archives are made as, unless a test names one. */
export const TEST_ID = '2026-12-13-013000-0123456789abcdef'

/** Encrypt plaintext bytes into an archive with the keyring's current key, as archive `id`. */
export async function seal(
  keyring: BackupKeyring,
  plain: Buffer,
  id: string = TEST_ID,
): Promise<Buffer> {
  async function* source(): AsyncGenerator<Buffer> {
    yield plain
  }
  const out: Buffer[] = []
  for await (const piece of encryptStream(source(), keyring.current, id)) out.push(piece)
  return Buffer.concat(out)
}

/** gzip + encrypt inner bytes. */
export function craft(
  keyring: BackupKeyring,
  inner: Buffer,
  id: string = TEST_ID,
): Promise<Buffer> {
  return seal(keyring, gzipSync(inner), id)
}

/** Feed bytes in small pieces (as a network download would). */
export async function* pieces(bytes: Buffer, size = 7001): AsyncGenerator<Buffer> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size)
}
