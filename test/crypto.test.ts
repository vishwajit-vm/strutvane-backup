/**
 * The outer layer (STREAM over AES-256-GCM): round trips at every chunk boundary, and attacks:
 * a flipped bit anywhere, truncation (also exactly at a chunk boundary), appended bytes,
 * reordered or duplicated chunks, a header with another key id or algorithm, a wrong or retired
 * key, and fuzzed mutations that must never yield different plaintext.
 */
import { randomBytes } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { CHUNK_SIZE, decryptStream, HEADER_BYTES, parseHeader, TAG_BYTES } from '../src/crypto.ts'
import { isBackupError } from '../src/errors.ts'
import { backupKeyring } from '../src/keys.ts'
import { pieces, seal, TEST_ID, testKeyring } from './helpers/craft.ts'

async function open(
  bytes: Buffer,
  keyring = testKeyring().keyring,
  maxBytes = 1e9,
  id = TEST_ID,
): Promise<Buffer> {
  const out: Buffer[] = []
  for await (const piece of decryptStream(pieces(bytes), keyring, { maxBytes, id })) out.push(piece)
  return Buffer.concat(out)
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'resolved'
  } catch (error) {
    return isBackupError(error) ? error.code : `other: ${String(error)}`
  }
}

const SEALED = CHUNK_SIZE + TAG_BYTES

describe('encryptStream / decryptStream', () => {
  it.each([0, 1, CHUNK_SIZE - 1, CHUNK_SIZE, CHUNK_SIZE + 1, 3 * CHUNK_SIZE, 3 * CHUNK_SIZE + 17])(
    'round-trips %i bytes',
    async (size) => {
      const { keyring } = testKeyring()
      const plain = randomBytes(size)
      const sealed = await seal(keyring, plain)
      expect(sealed.length).toBe(
        HEADER_BYTES + plain.length + TAG_BYTES * Math.max(1, Math.ceil(plain.length / CHUNK_SIZE)),
      )
      expect((await open(sealed, keyring)).equals(plain)).toBe(true)
    },
  )

  it('uses a fresh salt (so a fresh file key) for every archive', async () => {
    const { keyring } = testKeyring()
    const plain = Buffer.from('same input')
    const a = await seal(keyring, plain)
    const b = await seal(keyring, plain)
    expect(parseHeader(a).salt.equals(parseHeader(b).salt)).toBe(false)
    expect(a.subarray(HEADER_BYTES).equals(b.subarray(HEADER_BYTES))).toBe(false)
  })

  it('detects a flipped bit in the header, a ciphertext byte or a tag', async () => {
    const { keyring } = testKeyring()
    const sealed = await seal(keyring, randomBytes(2 * CHUNK_SIZE + 10))
    // Header bytes that pass parsing (key id is checked against the keyring first).
    for (const index of [
      12 + 3,
      16 + 8 + 5,
      HEADER_BYTES + 1,
      HEADER_BYTES + SEALED - 1,
      sealed.length - 1,
    ]) {
      const bad = Buffer.from(sealed)
      bad[index] = (bad[index] ?? 0) ^ 0x01
      const code = await codeOf(open(bad, keyring))
      expect(['backup_archive_tampered', 'backup_archive_invalid']).toContain(code)
    }
  })

  it('detects truncation, also exactly at a chunk boundary', async () => {
    const { keyring } = testKeyring()
    const sealed = await seal(keyring, randomBytes(3 * CHUNK_SIZE + 5))
    for (const length of [
      HEADER_BYTES + SEALED,
      HEADER_BYTES + 2 * SEALED,
      sealed.length - 1,
      HEADER_BYTES + 10,
      HEADER_BYTES,
    ])
      expect(await codeOf(open(sealed.subarray(0, length), keyring))).toBe(
        'backup_archive_tampered',
      )
    expect(await codeOf(open(sealed.subarray(0, 20), keyring))).toBe('backup_archive_tampered')
    expect(await codeOf(open(Buffer.alloc(0), keyring))).toBe('backup_archive_invalid')
  })

  it('detects appended bytes and reordered or duplicated chunks', async () => {
    const { keyring } = testKeyring()
    const sealed = await seal(keyring, randomBytes(3 * CHUNK_SIZE + 5))
    expect(await codeOf(open(Buffer.concat([sealed, Buffer.from([0])]), keyring))).toBe(
      'backup_archive_tampered',
    )
    const header = sealed.subarray(0, HEADER_BYTES)
    const chunk = (i: number): Buffer =>
      sealed.subarray(HEADER_BYTES + i * SEALED, HEADER_BYTES + (i + 1) * SEALED)
    const last = sealed.subarray(HEADER_BYTES + 3 * SEALED)
    const swapped = Buffer.concat([header, chunk(1), chunk(0), chunk(2), last])
    expect(await codeOf(open(swapped, keyring))).toBe('backup_archive_tampered')
    const duplicated = Buffer.concat([header, chunk(0), chunk(0), chunk(2), last])
    expect(await codeOf(open(duplicated, keyring))).toBe('backup_archive_tampered')
    const dropped = Buffer.concat([header, chunk(0), chunk(2), last])
    expect(await codeOf(open(dropped, keyring))).toBe('backup_archive_tampered')
  })

  it('refuses an archive made with a key it does not have, naming the key id', async () => {
    const made = testKeyring()
    const sealed = await seal(made.keyring, Buffer.from('data'))
    const error = await open(sealed, testKeyring().keyring).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'backup_key_unknown' })
    expect(String((error as Error).message)).toContain(made.keyring.current.id.toString('hex'))
    expect(String((error as Error).message)).not.toContain(made.value.slice(7))
  })

  it('reads an archive made with a retired key listed in BACKUP_PREVIOUS_KEYS', async () => {
    const old = testKeyring()
    const sealed = await seal(old.keyring, Buffer.from('made before the rotation'))
    const rotated = testKeyring([old.value]).keyring
    expect((await open(sealed, rotated)).toString()).toBe('made before the rotation')
  })

  it('fails authentication when the header claims another key id (an id spoof)', async () => {
    const victim = testKeyring()
    const sealed = await seal(testKeyring().keyring, Buffer.from('attacker data'))
    victim.keyring.current.id.copy(sealed, 16)
    expect(await codeOf(open(sealed, victim.keyring))).toBe('backup_archive_tampered')
  })

  it('refuses unknown magic, versions, algorithms and chunk sizes', async () => {
    const { keyring } = testKeyring()
    const sealed = await seal(keyring, Buffer.from('x'))
    for (const [index, value] of [
      [0, 0x41],
      [8, 2],
      [9, 9],
      [10, 0],
      [11, 1],
      [12, 0xff],
    ] as const) {
      const bad = Buffer.from(sealed)
      bad[index] = value
      expect(await codeOf(open(bad, keyring))).toBe('backup_archive_invalid')
    }
  })

  it('stops at maxBytes of ciphertext', async () => {
    const { keyring } = testKeyring()
    const sealed = await seal(keyring, randomBytes(200_000))
    expect(await codeOf(open(sealed, keyring, 100_000))).toBe('backup_archive_too_large')
  })

  it('never yields plaintext other than the original under random mutations (fuzz)', async () => {
    const { keyring } = testKeyring()
    const plain = randomBytes(CHUNK_SIZE + 300)
    const sealed = await seal(keyring, plain)
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(fc.nat({ max: sealed.length - 1 }), fc.integer({ min: 1, max: 255 })), {
          minLength: 1,
          maxLength: 4,
        }),
        async (flips) => {
          const bad = Buffer.from(sealed)
          for (const [index, mask] of flips) bad[index] = (bad[index] ?? 0) ^ mask
          const yielded: Buffer[] = []
          try {
            for await (const piece of decryptStream(pieces(bad), keyring, {
              maxBytes: 1e9,
              id: TEST_ID,
            }))
              yielded.push(piece)
          } catch (error) {
            expect(isBackupError(error)).toBe(true)
          }
          // Whatever was released before the failure must be a prefix of the real plaintext.
          const out = Buffer.concat(yielded)
          expect(plain.subarray(0, out.length).equals(out)).toBe(true)
        },
      ),
      { numRuns: 60 },
    )
  })

  it('derives the key id from the key alone, and reveals nothing of it', () => {
    const value = `base64:${randomBytes(32).toString('base64')}`
    const a = backupKeyring((n) => (n === 'BACKUP_KEY' ? value : undefined))
    const b = backupKeyring((n) => (n === 'BACKUP_KEY' ? value : undefined))
    expect(a.current.id.equals(b.current.id)).toBe(true)
    expect(a.current.material.includes(a.current.id)).toBe(false)
    expect(a.byId(Buffer.alloc(8))).toBeUndefined()
  })
})
