/**
 * The backup keyring: `BACKUP_KEY` (writes and reads) and `BACKUP_PREVIOUS_KEYS` (reads only).
 *
 * Why not the framework's `Keyring` with `APP_KEY`? A backup must outlive an `APP_KEY` rotation
 * (sessions, signed URLs) and must not be readable by whoever holds `APP_KEY` alone, so it has its
 * own key, and a key equal to `APP_KEY` is refused outright (RFC §6). The value rules are the
 * framework's (`keyProblem`: `base64:` and at least 32 bytes); the errors name our variables and
 * never echo a value.
 *
 * @module
 */
import { createHmac } from 'node:crypto'
import { keyProblem } from '@strutvane/framework'
import { BackupError } from './errors.ts'

/** Bytes of key id stored in every archive header. */
export const KEY_ID_BYTES = 8

/**
 * One backup key: its bytes and its public id.
 *
 * @example
 * const key: BackupKey = parseBackupKey('base64:…', 'BACKUP_KEY')
 */
export interface BackupKey {
  readonly material: Buffer
  /** 8 bytes (16 hex characters): HMAC-SHA256(key, "strutvane-backup:key-id:v1"), truncated. */
  readonly id: Buffer
}

/**
 * The current key and the retired ones.
 *
 * @example
 * const keyring = backupKeyring({ BACKUP_KEY: 'base64:…' }, undefined)
 * keyring.byId(header.keyId)
 */
export interface BackupKeyring {
  readonly current: BackupKey
  readonly previous: readonly BackupKey[]
  /** The key with this id, or `undefined`. */
  byId(id: Uint8Array): BackupKey | undefined
}

/**
 * Parse one key value; throws `backup_key_invalid` naming `variable` (never the value).
 *
 * @example
 * parseBackupKey(env.BACKUP_KEY, 'BACKUP_KEY').id.toString('hex') // '3f2a…'
 */
export function parseBackupKey(value: string, variable: string): BackupKey {
  const problem = keyProblem(value)
  if (problem !== undefined || !value.startsWith('base64:'))
    throw new BackupError(
      'backup_key_invalid',
      `${variable} ${problem ?? 'must start with "base64:"'}.`,
    )
  const material = Buffer.from(value.slice('base64:'.length), 'base64')
  return { material, id: keyIdOf(material) }
}

/**
 * The public id of key bytes (reveals nothing about them).
 *
 * @example
 * keyIdOf(material).length // 8
 */
export function keyIdOf(material: Buffer): Buffer {
  return createHmac('sha256', material)
    .update('strutvane-backup:key-id:v1')
    .digest()
    .subarray(0, KEY_ID_BYTES)
}

/**
 * Build the keyring from the environment (read with `app.env()` when a command runs).
 *
 * Fails closed: a missing `BACKUP_KEY` is `backup_key_missing`; a malformed current or previous
 * key is `backup_key_invalid`; a `BACKUP_KEY` equal to `APP_KEY` (or to one of
 * `APP_PREVIOUS_KEYS`) is `backup_key_reuses_app_key`.
 *
 * @example
 * const keyring = backupKeyring((name) => app.env(name))
 */
export function backupKeyring(env: (name: string) => string | undefined): BackupKeyring {
  const raw = env('BACKUP_KEY')?.trim()
  if (raw === undefined || raw === '')
    throw new BackupError('backup_key_missing', 'BACKUP_KEY is not set.')
  const current = parseBackupKey(raw, 'BACKUP_KEY')
  const previous = (env('BACKUP_PREVIOUS_KEYS') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
    .map((value, index) => parseBackupKey(value, `BACKUP_PREVIOUS_KEYS[${index}]`))
  const appKeys = [env('APP_KEY'), ...(env('APP_PREVIOUS_KEYS') ?? '').split(',')]
    .map((value) => value?.trim())
    .filter((value): value is string => value !== undefined && value !== '')
  for (const appKey of appKeys) {
    const bytes = appKey.startsWith('base64:')
      ? Buffer.from(appKey.slice('base64:'.length), 'base64')
      : Buffer.from(appKey, 'utf8')
    if ([current, ...previous].some((key) => key.material.equals(bytes)))
      throw new BackupError(
        'backup_key_reuses_app_key',
        'BACKUP_KEY (or a BACKUP_PREVIOUS_KEYS entry) is the same as APP_KEY.',
      )
  }
  const all = [current, ...previous]
  return {
    current,
    previous,
    byId(id) {
      return all.find((key) => key.id.equals(id))
    },
  }
}
