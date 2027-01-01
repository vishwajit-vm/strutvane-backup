/**
 * `@strutvane/backup/provider`: wires backups into an app. The installer lists
 * {@link BackupServiceProvider} in `bootstrap/providers.ts`.
 *
 * It connects to the app only through the framework's public seams (integration map):
 *
 * - **Container tokens:** `StorageManagerToken` (the backup disk and the backed-up disks),
 *   `EventBusToken`, `LoggerToken`, `ClockToken`; its own `BackupManagerToken`.
 * - **Domain events:** `backup.succeeded`, `backup.failed`, `backup.cleaned`,
 *   `backup.drill.succeeded`, `backup.drill.failed`, `backup.restored`.
 * - **Console:** the `backup:*` commands; `backup:run`, `backup:clean` and `backup:drill`
 *   scheduled (`onOneServer().withoutOverlapping()`), each cron configurable or `false`.
 *
 * Failure scenarios:
 * - **Invalid `config/backup.ts`**, an unknown disk, or a **public** backup disk: the boot fails
 *   naming the setting. Backups that silently go nowhere, or to a disk the app serves to the
 *   world, are worse than an app that doesn't start.
 * - **`BACKUP_KEY` missing or invalid:** the boot does **not** fail (an app must start without its
 *   backup tooling); every command that needs the key refuses with `backup_key_*`, and
 *   `backup:monitor` reports the failed runs.
 * - **`enabled: false`:** no commands, no schedule, no token.
 *
 * @module
 */
import {
  type Application,
  DatabaseConnectionToken,
  ServiceProvider,
  StorageManagerToken,
} from '@strutvane/framework'
import { ClockToken, EventBusToken, LoggerToken } from '@strutvane/framework/core'
import { sql, unsafeRaw } from '@strutvane/framework/database'
import { backupCommands } from './commands.ts'
import { serverMajor } from './database/pg-version.ts'
import { BackupError } from './errors.ts'
import { BackupManager } from './manager.ts'
import { type BackupSettings, CONFIG_KEY, resolveSettings } from './settings.ts'
import { BackupManagerToken } from './tokens.ts'

export { BackupManagerToken } from './tokens.ts'

/**
 * The service provider (see the module docs).
 *
 * @example
 * // bootstrap/providers.ts
 * const providers: readonly AnyProvider[] = [AppServiceProvider, BackupServiceProvider]
 */
export class BackupServiceProvider extends ServiceProvider {
  #settings: BackupSettings | undefined

  /** The resolved settings (after `register()`). */
  get settings(): BackupSettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    const settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
    )
    this.#settings = settings
    if (!settings.enabled) return
    assertPrivateDisk(app, settings.disk)
    for (const command of backupCommands({
      manager: () => app.make(BackupManagerToken),
      run: (work) => app.run(work),
    }))
      app.addCommand(command)
    const { run, clean, drill } = settings.schedule
    if (run === false && clean === false && drill === false) return
    app.addSchedule((schedule) => {
      if (run !== false) schedule.command('backup:run').cron(run).onOneServer().withoutOverlapping()
      if (clean !== false)
        schedule.command('backup:clean').cron(clean).onOneServer().withoutOverlapping()
      if (drill !== false)
        schedule.command('backup:drill').cron(drill).onOneServer().withoutOverlapping()
    })
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    if (!settings.enabled) return
    const container = app.container
    const storage = container.make(StorageManagerToken)
    if (!storage.names().includes(settings.disk))
      throw new BackupError(
        'backup_invalid_config',
        `config/backup.ts disk "${settings.disk}" is not a disk in config/filesystems.ts (known: ${storage.names().join(', ')}).`,
      )
    for (const name of Object.keys(settings.storage))
      if (!storage.names().includes(name))
        throw new BackupError(
          'backup_invalid_config',
          `config/backup.ts storage.${name} is not a disk.`,
        )
    const logger = container.make(LoggerToken).child({ module: 'backup' })
    const clock = container.make(ClockToken)
    const bus = container.make(EventBusToken) as unknown as {
      emit(type: string, payload: unknown): Promise<unknown>
    }
    container.value(
      BackupManagerToken,
      new BackupManager({
        settings,
        env: (name) => app.env(name),
        config: (path) =>
          app.configRepository.has(path) ? app.configRepository.get(path) : undefined,
        basePath: app.basePath,
        storage: () => container.make(StorageManagerToken),
        logger,
        emit: async (type, payload) => {
          await bus.emit(type, payload)
        },
        now: () => clock.now(),
        environment: app.environment,
        tenancy: tenancyOf(app),
        serverMajor: () => postgresMajor(app),
      }),
    )
  }
}

export default BackupServiceProvider

/**
 * The PostgreSQL server's major version, through the app's own connection (no client tools
 * needed), so a missing or older `pg_dump` can name the version to install (#26). `undefined` on
 * another engine, without a connection, or when the query fails: the check is advice, never a
 * reason to stop a backup that would otherwise work.
 */
async function postgresMajor(app: Application): Promise<number | undefined> {
  if (!app.container.has(DatabaseConnectionToken)) return undefined
  try {
    const db = app.make(DatabaseConnectionToken)
    if (db.grammar.dialect !== 'postgres') return undefined
    const result = await db.run(
      unsafeRaw(
        'backup: read the server version for the pg_dump check',
        sql`SELECT current_setting('server_version_num') AS v`,
      ),
    )
    return serverMajor(result.rows[0]?.['v'])
  } catch {
    return undefined
  }
}

/**
 * Refuse a backup disk that `config/filesystems.ts` marks public: the app serves public disks over
 * HTTP. Framework gap (RFC §13.3): a disk added with `extend()` has no visibility to check.
 */
function assertPrivateDisk(app: Application, disk: string): void {
  const repository = app.configRepository
  const path = `filesystems.disks.${disk}.visibility`
  if (repository.has(path) && repository.get(path) === 'public')
    throw new BackupError(
      'backup_invalid_config',
      `config/backup.ts disk "${disk}" is public; backups need a private disk.`,
    )
}

/** The app's tenancy switch and column (`config/tenancy.ts`). */
function tenancyOf(app: Application): { readonly enabled: boolean; readonly column: string } {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  if (typeof tenancy !== 'object' || tenancy === null)
    return { enabled: false, column: 'tenant_id' }
  const { enabled, column } = tenancy as { readonly enabled?: unknown; readonly column?: unknown }
  return {
    enabled: enabled === true,
    column: typeof column === 'string' && column !== '' ? column : 'tenant_id',
  }
}
