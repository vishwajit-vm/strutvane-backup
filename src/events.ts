/**
 * The domain events this package emits on the app's event bus (RFC §10; integration map:
 * domain events). Apps turn them into notifications or health signals themselves, so this package
 * depends on neither. Payloads never hold keys, passwords, URLs or file contents.
 *
 * @module
 */

/**
 * Event names.
 *
 * @example
 * bus.on(BACKUP_EVENTS.failed, (event) => alert(event.payload.code))
 */
export const BACKUP_EVENTS = {
  succeeded: 'backup.succeeded',
  failed: 'backup.failed',
  cleaned: 'backup.cleaned',
  drillSucceeded: 'backup.drill.succeeded',
  drillFailed: 'backup.drill.failed',
  restored: 'backup.restored',
} as const

/**
 * Payload of `backup.succeeded`.
 *
 * @example
 * const payload: BackupSucceeded = { id, disk: 'local', key, bytes: 1024, durationMs: 900, database: 'sqlite', files: 3 }
 */
export interface BackupSucceeded {
  readonly id: string
  readonly disk: string
  readonly key: string
  readonly bytes: number
  readonly durationMs: number
  /** The engine, or `null` when the database was not included. */
  readonly database: string | null
  readonly files: number
}

/**
 * Payload of `backup.failed` and `backup.drill.failed`.
 *
 * @example
 * const payload: BackupFailed = { code: 'backup_tool_failed', message: 'pg_dump exited with code 1.', durationMs: 20 }
 */
export interface BackupFailed {
  readonly id?: string
  readonly code: string
  readonly message: string
  readonly durationMs: number
}

/**
 * Payload of `backup.cleaned`.
 *
 * @example
 * const payload: BackupCleaned = { deleted: ['2026-12-01-013000-…'], kept: 12 }
 */
export interface BackupCleaned {
  readonly deleted: readonly string[]
  readonly kept: number
}

/**
 * Payload of `backup.drill.succeeded`.
 *
 * @example
 * const payload: BackupDrilled = { id, checks: [{ name: 'integrity', ok: true, detail: 'ok' }], durationMs: 500 }
 */
export interface BackupDrilled {
  readonly id: string
  readonly checks: readonly {
    readonly name: string
    readonly ok: boolean
    readonly detail: string
  }[]
  readonly durationMs: number
}

/**
 * Payload of `backup.restored`.
 *
 * @example
 * const payload: BackupRestored = { id, database: true, files: 3 }
 */
export interface BackupRestored {
  readonly id: string
  readonly database: boolean
  readonly files: number
}

/** What the manager emits through (the app's `EventBusToken`, adapted). */
export type EmitEvent = (type: string, payload: object) => Promise<void>
