/**
 * The archive's outer layer: streaming authenticated encryption (RFC §5).
 *
 * This is the STREAM construction (Hoang, Reyhanitabar, Rogaway, Vizár, 2015), as used by age and
 * Tink, over AES-256-GCM:
 *
 * - a 56-byte header (magic, version, algorithm, compression, chunk size, key id, random salt) that,
 *   followed by the archive id (UTF-8), is the additional authenticated data of **every** chunk:
 *   changing any header byte fails, and so does reading the archive under another name (a copy
 *   of a real archive stored under a later name fails at its first chunk);
 * - a fresh file key per archive, `HKDF-SHA256(backup key, salt, "strutvane-backup:v1:archive")`,
 *   so counter nonces never repeat under one key;
 * - chunks of at most {@link CHUNK_SIZE} plaintext bytes, nonce = 11-byte big-endian counter ‖ a
 *   final flag (1 on the last chunk only). Reordering changes a nonce, truncation leaves a last
 *   chunk that was sealed as non-final, and data after the final chunk is refused: all three fail
 *   authentication.
 *
 * Plaintext is released only after its chunk authenticated, so a consumer (a restore) never sees
 * a byte an attacker chose.
 *
 * @module
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { BackupError } from './errors.ts'
import { type BackupKey, type BackupKeyring, KEY_ID_BYTES } from './keys.ts'

/** The first bytes of every archive. */
export const MAGIC: Buffer = Buffer.from('SVBACKUP', 'ascii')
/** The format version this code writes and reads. */
export const FORMAT_VERSION = 1
/** AES-256-GCM with HKDF-SHA256 key derivation. */
export const AEAD_AES_256_GCM = 1
/** The plaintext inside is gzip. */
export const COMPRESSION_GZIP = 1
/** Plaintext bytes per chunk. */
export const CHUNK_SIZE = 65_536
/** Header length in bytes. */
export const HEADER_BYTES = 56
/** GCM tag length. */
export const TAG_BYTES = 16
const SALT_BYTES = 32
const INFO = Buffer.from('strutvane-backup:v1:archive', 'ascii')

/**
 * What an archive header says.
 *
 * @example
 * const header: ArchiveHeader = parseHeader(first56Bytes)
 */
export interface ArchiveHeader {
  readonly version: number
  readonly chunkSize: number
  readonly keyId: Buffer
  readonly salt: Buffer
  /** The raw 56 bytes (the AAD of every chunk). */
  readonly bytes: Buffer
}

function header(key: BackupKey, salt: Buffer): Buffer {
  const bytes = Buffer.alloc(HEADER_BYTES)
  MAGIC.copy(bytes, 0)
  bytes.writeUInt8(FORMAT_VERSION, 8)
  bytes.writeUInt8(AEAD_AES_256_GCM, 9)
  bytes.writeUInt8(COMPRESSION_GZIP, 10)
  bytes.writeUInt8(0, 11)
  bytes.writeUInt32BE(CHUNK_SIZE, 12)
  key.id.copy(bytes, 16)
  salt.copy(bytes, 16 + KEY_ID_BYTES)
  return bytes
}

/**
 * Parse and check a header; throws `backup_archive_invalid` for anything this version doesn't
 * write (the header is authenticated later, with the first chunk).
 *
 * @example
 * parseHeader(bytes).keyId.toString('hex')
 */
export function parseHeader(bytes: Buffer): ArchiveHeader {
  if (bytes.length < HEADER_BYTES || !bytes.subarray(0, 8).equals(MAGIC))
    throw new BackupError('backup_archive_invalid', 'Not a Strutvane backup archive.')
  const version = bytes.readUInt8(8)
  if (version !== FORMAT_VERSION)
    throw new BackupError(
      'backup_archive_invalid',
      `Archive format version ${version} is not supported (this version reads ${FORMAT_VERSION}).`,
    )
  if (bytes.readUInt8(9) !== AEAD_AES_256_GCM || bytes.readUInt8(10) !== COMPRESSION_GZIP)
    throw new BackupError('backup_archive_invalid', 'Unknown archive algorithm or compression.')
  if (bytes.readUInt8(11) !== 0)
    throw new BackupError('backup_archive_invalid', 'Reserved header byte is not zero.')
  const chunkSize = bytes.readUInt32BE(12)
  if (chunkSize !== CHUNK_SIZE)
    throw new BackupError('backup_archive_invalid', `Unsupported chunk size ${chunkSize}.`)
  const own = Buffer.from(bytes.subarray(0, HEADER_BYTES))
  return {
    version,
    chunkSize,
    keyId: Buffer.from(own.subarray(16, 16 + KEY_ID_BYTES)),
    salt: Buffer.from(own.subarray(16 + KEY_ID_BYTES, HEADER_BYTES)),
    bytes: own,
  }
}

function fileKey(key: BackupKey, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key.material, salt, INFO, 32))
}

function nonce(counter: bigint, final: boolean): Buffer {
  const bytes = Buffer.alloc(12)
  // 11-byte big-endian counter: the high 3 bytes stay zero for any archive of realistic size
  // (2^64 chunks of 64 KiB), the low 8 are the counter.
  bytes.writeBigUInt64BE(counter, 3)
  bytes.writeUInt8(final ? 1 : 0, 11)
  return bytes
}

/** The additional authenticated data of every chunk: the header, then the archive id. */
function aad(head: Buffer, id: string): Buffer {
  return Buffer.concat([head, Buffer.from(id, 'utf8')])
}

/**
 * Encrypt a byte stream into an archive (header, then sealed chunks) stored as archive `id`.
 *
 * @example
 * for await (const bytes of encryptStream(gzipped, keyring.current, id)) upload(bytes)
 */
export async function* encryptStream(
  source: AsyncIterable<Uint8Array>,
  key: BackupKey,
  id: string,
): AsyncGenerator<Buffer> {
  const salt = randomBytes(SALT_BYTES)
  const head = header(key, salt)
  const derived = fileKey(key, salt)
  const additional = aad(head, id)
  yield head
  let counter = 0n
  const seal = (plain: Buffer, final: boolean): Buffer => {
    const cipher = createCipheriv('aes-256-gcm', derived, nonce(counter, final), {
      authTagLength: TAG_BYTES,
    })
    cipher.setAAD(additional)
    const out = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
    counter += 1n
    return out
  }
  let pending: Buffer[] = []
  let pendingBytes = 0
  for await (const piece of source) {
    pending.push(Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength))
    pendingBytes += piece.byteLength
    // Seal a full chunk only when more bytes follow it: the last chunk (sealed as final below)
    // may be full too, and must be the only one with the final flag.
    while (pendingBytes > CHUNK_SIZE) {
      const all = Buffer.concat(pending, pendingBytes)
      yield seal(all.subarray(0, CHUNK_SIZE), false)
      const rest = all.subarray(CHUNK_SIZE)
      pending = [rest]
      pendingBytes = rest.length
    }
  }
  yield seal(Buffer.concat(pending, pendingBytes), true)
}

/**
 * Decrypt an archive, yielding authenticated plaintext only.
 *
 * Failures: `backup_archive_invalid` (not ours, an unknown version), `backup_key_unknown` (the
 * key id is not in the keyring), `backup_archive_tampered` (a chunk fails authentication, the
 * archive is truncated, or bytes follow the final chunk), `backup_archive_too_large` (more than
 * `maxBytes` of ciphertext).
 *
 * @example
 * for await (const plain of decryptStream(download, keyring, { maxBytes, id })) gunzip.write(plain)
 */
export async function* decryptStream(
  source: AsyncIterable<Uint8Array>,
  keyring: BackupKeyring,
  limits: { readonly maxBytes: number; readonly id: string },
  onHeader?: (header: ArchiveHeader) => void,
): AsyncGenerator<Buffer> {
  let buffered: Buffer = Buffer.alloc(0)
  let total = 0
  let head: ArchiveHeader | undefined
  let derived: Buffer | undefined
  let additional: Buffer | undefined
  let counter = 0n
  const sealed = CHUNK_SIZE + TAG_BYTES
  const open = (bytes: Buffer, final: boolean): Buffer => {
    if (
      head === undefined ||
      derived === undefined ||
      additional === undefined ||
      bytes.length < TAG_BYTES
    )
      throw new BackupError('backup_archive_tampered', 'The archive is truncated.')
    const decipher = createDecipheriv('aes-256-gcm', derived, nonce(counter, final), {
      authTagLength: TAG_BYTES,
    })
    decipher.setAAD(additional)
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES))
    try {
      const plain = Buffer.concat([
        decipher.update(bytes.subarray(0, bytes.length - TAG_BYTES)),
        decipher.final(),
      ])
      counter += 1n
      return plain
    } catch {
      throw new BackupError(
        'backup_archive_tampered',
        counter === 0n
          ? 'Chunk 0 of the archive failed authentication: it is damaged, or stored under another name than it was made as.'
          : `Chunk ${counter} of the archive failed authentication.`,
      )
    }
  }
  for await (const piece of source) {
    total += piece.byteLength
    if (total > limits.maxBytes)
      throw new BackupError(
        'backup_archive_too_large',
        `The archive is larger than limits.maxBytes (${limits.maxBytes} bytes).`,
      )
    buffered = Buffer.concat([
      buffered,
      Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength),
    ])
    if (head === undefined) {
      if (buffered.length < HEADER_BYTES) continue
      head = parseHeader(buffered)
      const key = keyring.byId(head.keyId)
      if (key === undefined)
        throw new BackupError(
          'backup_key_unknown',
          `The archive was made with key ${head.keyId.toString('hex')}, which is neither BACKUP_KEY nor in BACKUP_PREVIOUS_KEYS.`,
        )
      onHeader?.(head)
      derived = fileKey(key, head.salt)
      additional = aad(head.bytes, limits.id)
      buffered = buffered.subarray(HEADER_BYTES)
    }
    // A chunk is non-final only if more bytes follow it: keep at least one byte of lookahead.
    while (buffered.length > sealed) {
      yield open(buffered.subarray(0, sealed), false)
      buffered = buffered.subarray(sealed)
    }
  }
  if (head === undefined) {
    if (
      buffered.length === 0 ||
      !MAGIC.subarray(0, Math.min(8, buffered.length)).equals(buffered.subarray(0, 8))
    )
      throw new BackupError('backup_archive_invalid', 'Not a Strutvane backup archive.')
    throw new BackupError('backup_archive_tampered', 'The archive is truncated.')
  }
  yield open(buffered, true)
}
