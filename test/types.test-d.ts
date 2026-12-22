/**
 * Type-level tests: misuse of the public API fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import {
  type ArchiveInfo,
  BACKUP_EVENTS,
  BackupError,
  type BackupErrorCode,
  type BackupManager,
  BackupManagerToken,
  type BackupSettings,
  type DatabaseEngine,
  type Manifest,
} from '../src/index.ts'

describe('public types', () => {
  it('codes, engines and event names are closed', () => {
    // @ts-expect-error: not an error code
    const bad = new BackupError('backup_whatever', 'x')
    expectTypeOf(bad.code).toEqualTypeOf<BackupErrorCode>()
    expectTypeOf<DatabaseEngine>().toEqualTypeOf<'sqlite' | 'pgsql' | 'mysql' | 'mariadb'>()
    expectTypeOf(BACKUP_EVENTS.failed).toEqualTypeOf<'backup.failed'>()
  })

  it('the manager takes only the documented options', () => {
    const manager = {} as BackupManager
    expectTypeOf(manager.run).toBeCallableWith({ only: 'database' })
    expectTypeOf(manager.run).toBeCallableWith()
    // @ts-expect-error: only is database or storage
    void manager.run({ only: 'files' })
    // @ts-expect-error: a restore needs force and the confirmation phrase
    void manager.restore('id', {})
    // @ts-expect-error: force is a boolean, not a phrase
    void manager.restore('id', { force: 'yes', confirmation: 'restore id' })
    expectTypeOf(manager.list).returns.resolves.toEqualTypeOf<ArchiveInfo[]>()
    expectTypeOf(BackupManagerToken).not.toBeAny()
  })

  it('settings and manifests are read-only', () => {
    const settings = {} as BackupSettings
    // @ts-expect-error: readonly
    settings.disk = 'public'
    // @ts-expect-error: readonly
    settings.retention.daily = 0
    const manifest = {} as Manifest
    // @ts-expect-error: readonly
    manifest.id = 'x'
    // @ts-expect-error: readonly array
    manifest.entries.push({ path: 'x', kind: 'file', size: 1, sha256: 'x' })
  })
})
