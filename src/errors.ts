/**
 * The backup package's error codes and its error class.
 *
 * Every failure carries a stable, lowercase `snake_case` `code` (RFC-0003) and a hint that says
 * how to fix it, so scripts and the `backup.failed` event never have to parse English. Messages
 * are built from our own validated values only: never a key, a password, a URL with credentials
 * or unscrubbed tool output (see `scrub()` in `process.ts`).
 *
 * @module
 */

/**
 * The stable error codes (RFC §12).
 *
 * @example
 * const code: BackupErrorCode = 'backup_archive_tampered'
 */
export type BackupErrorCode =
  | 'backup_invalid_config'
  | 'backup_key_missing'
  | 'backup_key_invalid'
  | 'backup_key_reuses_app_key'
  | 'backup_key_unknown'
  | 'backup_tool_missing'
  | 'backup_tool_failed'
  | 'backup_timeout'
  | 'backup_aborted'
  | 'backup_storage_failed'
  | 'backup_database_unsupported'
  | 'backup_not_found'
  | 'backup_archive_invalid'
  | 'backup_archive_tampered'
  | 'backup_archive_mismatch'
  | 'backup_archive_too_large'
  | 'backup_drill_failed'
  | 'backup_restore_refused'
  | 'backup_restore_failed'
  | 'backup_extract_refused'
  | 'backup_nothing_to_back_up'

/**
 * How to fix each code (shown under the message by the CLI).
 *
 * @example
 * HINTS.backup_key_missing // 'Set BACKUP_KEY …'
 */
export const HINTS: Readonly<Record<BackupErrorCode, string>> = Object.freeze({
  backup_invalid_config: 'Fix the setting named in the message in config/backup.ts.',
  backup_key_missing:
    'Set BACKUP_KEY in .env to "base64:" followed by 32 random bytes in base64 (node strut install:backup generates one), and keep a copy away from this server.',
  backup_key_invalid:
    'BACKUP_KEY (and each BACKUP_PREVIOUS_KEYS entry) must be "base64:" followed by at least 32 random bytes in base64.',
  backup_key_reuses_app_key:
    'Generate a separate key for BACKUP_KEY: a backup key must survive an APP_KEY rotation and must not be readable with APP_KEY.',
  backup_key_unknown:
    'Put the key this archive was made with (its id is in the message) in BACKUP_PREVIOUS_KEYS.',
  backup_tool_missing:
    "Install the database client tools, of the database server's major version or newer, on the machine that runs node strut (in a create-strutvane Docker app: inside the app container), or point config/backup.ts tools.<name> at the program. README: Prerequisites.",
  backup_tool_failed:
    'Read the tool output in the message: usually wrong credentials, a missing permission, or a server the tool version does not support.',
  backup_timeout: 'Raise timeoutMinutes in config/backup.ts, or find out why the dump is slow.',
  backup_aborted: 'The run was interrupted; nothing was kept. Run it again.',
  backup_storage_failed:
    'Check that the backup disk in config/filesystems.ts is reachable and writable.',
  backup_database_unsupported:
    'Only the default connection with sqlite, pgsql, mysql or mariadb can be backed up (an in-memory SQLite database cannot).',
  backup_not_found: 'Run node strut backup:list to see the archive ids.',
  backup_archive_invalid:
    'This is not a Strutvane backup archive of a format this version reads. Use the package version that made it.',
  backup_archive_tampered:
    'The archive was changed, truncated or damaged after it was written. Use another archive and find out who can write to the backup disk.',
  backup_archive_mismatch:
    'The archive does not match its name or its manifest: it may have been renamed or replaced. Use another archive.',
  backup_archive_too_large:
    'The archive goes over limits.maxBytes or limits.maxEntries in config/backup.ts. Raise them only if you trust the archive.',
  backup_drill_failed:
    'The restored copy failed a check named in the message. Do not rely on this archive; run backup:run and drill again.',
  backup_restore_refused:
    'A restore replaces live data: pass --force and the confirmation phrase, and in production set BACKUP_ALLOW_RESTORE=true for the duration of the restore.',
  backup_restore_failed:
    'Read the message. A SQLite database is kept next to the file as .before-restore-<time>; PostgreSQL restores are all or nothing.',
  backup_extract_refused:
    'Pass --to with a folder that does not exist yet (an existing folder is refused, even an empty one); the archive entry named in the message is not a plain file path.',
  backup_nothing_to_back_up:
    'Turn on database: true or list storage paths in config/backup.ts, or drop --only.',
})

/**
 * A backup failure with a stable code (see {@link BackupErrorCode}).
 *
 * @example
 * throw new BackupError('backup_not_found', 'No archive "2026-12-13-013000-…"')
 */
export class BackupError extends Error {
  override readonly name = 'BackupError'
  /** The stable code. */
  readonly code: BackupErrorCode
  /** How to fix it. */
  readonly hint: string

  constructor(code: BackupErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.code = code
    this.hint = HINTS[code]
  }
}

/**
 * Is `error` a {@link BackupError} (optionally with this code)?
 *
 * @example
 * if (isBackupError(error, 'backup_archive_tampered')) alert()
 */
export function isBackupError(error: unknown, code?: BackupErrorCode): error is BackupError {
  return error instanceof BackupError && (code === undefined || error.code === code)
}

/**
 * Turn anything thrown into a {@link BackupError}: ours pass through, anything else becomes
 * `fallback` with a message that names only the error's class (its own message may quote data).
 *
 * @example
 * throw asBackupError(error, 'backup_storage_failed')
 */
export function asBackupError(error: unknown, fallback: BackupErrorCode): BackupError {
  if (error instanceof BackupError) return error
  const name = error instanceof Error ? error.name : typeof error
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? ` (${error.code.slice(0, 40)})`
      : ''
  return new BackupError(fallback, `${name}${code}`, { cause: error })
}
