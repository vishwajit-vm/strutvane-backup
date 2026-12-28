/**
 * `@strutvane/backup`: encrypted database and storage backups with retention, verification and
 * restore drills for a Strutvane app (RFC.md). The provider lives at `@strutvane/backup/provider`,
 * the installer at `@strutvane/backup/installer`.
 *
 * @module
 */
export type { DrillCheck } from './database/engine.ts'
export { BackupError, type BackupErrorCode, HINTS, isBackupError } from './errors.ts'
export {
  BACKUP_EVENTS,
  type BackupCleaned,
  type BackupDrilled,
  type BackupFailed,
  type BackupRestored,
  type BackupSucceeded,
} from './events.ts'
export {
  BackupManager,
  type BackupManagerOptions,
  type BackupStatus,
  type DrillResult,
  type HealthReport,
  type OperationOptions,
  type RunResult,
  VERSION,
} from './manager.ts'
export type { DatabaseEngine, Manifest, ManifestDatabase, ManifestEntry } from './manifest.ts'
export {
  type BackupSettings,
  CONFIG_KEY,
  type RetentionSettings,
  resolveSettings,
  type ScheduleSettings,
} from './settings.ts'
export type { ArchiveInfo } from './storage.ts'
export { BackupManagerToken } from './tokens.ts'
