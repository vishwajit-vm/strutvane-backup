/**
 * The container token the provider binds.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { BackupManager } from './manager.ts'

/**
 * The running app's backup manager (bound at boot when backups are enabled). Use it to run a
 * backup from code, or to report its health from your own `@strutvane/health` check.
 *
 * @example
 * const report = await app.make(BackupManagerToken).health()
 */
export const BackupManagerToken: Token<BackupManager> = token<BackupManager>(
  'strutvane.backup.manager',
)
