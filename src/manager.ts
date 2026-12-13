/**
 * The backup manager: run, list, verify, clean, drill, restore, extract, health (RFC §2, §8).
 *
 * Every operation that reads an archive goes through `readArchive()` (one strict reader), and
 * every operation that changes data (restore, extract) reads the archive **twice**: a full
 * verification first (every tag, every checksum, the manifest), then the work. A damaged or
 * tampered archive therefore changes nothing.
 *
 * Failure handling (RFC §12): each operation runs under one `AbortSignal` (`timeoutMinutes`, or
 * the caller's Ctrl+C), kills every tool it started when that fires, removes its private temp
 * folder in `finally`, and a run that fails deletes its partial archive from the disk. Outcomes
 * are logged (codes, never secrets) and emitted as `backup.*` events.
 *
 * @module
 */
import { mkdir, open, readdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { StorageManager } from '@strutvane/framework'
import type { Logger, StorageDisk } from '@strutvane/framework/contracts'
import { archiveStream, type EntrySink, readArchive } from './archive.ts'
import { Channel } from './channel.ts'
import type { DatabaseEngineDriver, DrillCheck, Dump, EngineContext } from './database/engine.ts'
import { mysqlEngine } from './database/mysql.ts'
import { pgsqlEngine } from './database/pgsql.ts'
import { sqliteEngine } from './database/sqlite.ts'
import { type DatabaseTarget, parseDatabaseUrl, resolveTarget } from './database/target.ts'
import { asBackupError, BackupError } from './errors.ts'
import { BACKUP_EVENTS, type EmitEvent } from './events.ts'
import { type BackupKeyring, backupKeyring } from './keys.ts'
import {
  DATABASE_ENTRIES,
  type DatabaseEngine,
  type Manifest,
  type ManifestDatabase,
  type ManifestEntry,
} from './manifest.ts'
import { selectForDeletion } from './retention.ts'
import type { BackupSettings } from './settings.ts'
import {
  type ArchiveInfo,
  archiveFolder,
  EXTENSION,
  findArchive,
  listArchives,
  newArchiveId,
  storageEntries,
} from './storage.ts'
import { privateTempDir } from './temp.ts'

/** This package's version (checked against package.json by a test). */
export const VERSION = '0.1.0'

const STATUS_FILE = 'status.json'
const STATUS_MAX_BYTES = 65_536

/**
 * What the manager needs from the app (the provider builds it from the container).
 *
 * @example
 * new BackupManager({ settings, env: (n) => app.env(n), config: (p) => app.config(p), basePath, storage: () => app.make(StorageManagerToken), logger, emit, now: () => Date.now(), environment: 'production', tenancy })
 */
export interface BackupManagerOptions {
  readonly settings: BackupSettings
  /** The merged environment (`app.env`): secrets are read here, when an operation starts. */
  readonly env: (name: string) => string | undefined
  readonly config: (path: string) => unknown
  readonly basePath: string
  readonly storage: () => StorageManager
  readonly logger: Logger
  readonly emit: EmitEvent
  readonly now: () => number
  /** `APP_ENV` as the app resolved it (`production` when unset). */
  readonly environment: string
  readonly tenancy: { readonly enabled: boolean; readonly column: string }
  /** Engine drivers (tests replace them). */
  readonly engines?: Partial<Record<DatabaseEngine, DatabaseEngineDriver>>
  /** The environment tools are cut from (tests). Default `process.env`. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>
}

/**
 * Options every long operation takes.
 *
 * @example
 * await manager.run({ signal: AbortSignal.timeout(60_000) })
 */
export interface OperationOptions {
  /** Ctrl+C (the CLI's signal); the configured timeout applies as well. */
  readonly signal?: AbortSignal | undefined
}

/**
 * What a run produced.
 *
 * @example
 * const { archive } = await manager.run()
 */
export interface RunResult {
  readonly archive: ArchiveInfo
  readonly manifest: Manifest
  readonly durationMs: number
}

/**
 * What a drill found.
 *
 * @example
 * if (!(await manager.drill()).ok) process.exitCode = 3
 */
export interface DrillResult {
  readonly archive: ArchiveInfo
  readonly ok: boolean
  readonly checks: readonly DrillCheck[]
  readonly durationMs: number
}

/**
 * The last outcomes, kept in `<path>/<name>/status.json` (timestamps and codes only).
 *
 * @example
 * const status: BackupStatus = { lastRun: { at: '…', ok: true, id: '…' } }
 */
export interface BackupStatus {
  readonly lastRun?: {
    readonly at: string
    readonly ok: boolean
    readonly id?: string
    readonly code?: string
  }
  readonly lastDrill?: {
    readonly at: string
    readonly ok: boolean
    readonly id?: string
    readonly code?: string
  }
}

/**
 * The monitor's verdict.
 *
 * @example
 * const report = await manager.health()
 * if (!report.ok) alert(report.problems.join('; '))
 */
export interface HealthReport {
  readonly ok: boolean
  readonly problems: readonly string[]
  readonly newest: ArchiveInfo | undefined
  readonly archives: number
  readonly bytes: number
  readonly status: BackupStatus
}

const DEFAULT_ENGINES: Readonly<Record<DatabaseEngine, DatabaseEngineDriver>> = {
  sqlite: sqliteEngine,
  pgsql: pgsqlEngine,
  mysql: mysqlEngine,
  mariadb: mysqlEngine,
}

function family(engine: DatabaseEngine): string {
  return engine === 'mariadb' ? 'mysql' : engine
}

function frameworkVersion(): string {
  try {
    const require = createRequire(import.meta.url)
    const pkg = require('@strutvane/framework/package.json') as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** An async iterable over a web stream that stops when `signal` aborts. */
async function* fromWeb(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader()
  try {
    for (;;) {
      if (signal.aborted) throw abortedError(signal)
      const { done, value } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

function abortedError(signal: AbortSignal): BackupError {
  const reason: unknown = signal.reason
  return reason instanceof Error && reason.name === 'TimeoutError'
    ? new BackupError(
        'backup_timeout',
        'The operation did not finish in timeoutMinutes and was stopped.',
      )
    : new BackupError('backup_aborted', 'The operation was interrupted.')
}

/**
 * Run `read` (which pushes one entry into a channel) and `consume` (which pulls it) together;
 * the consumer's error wins, because it says why the input stopped being read.
 */
async function feed<T>(
  read: (channel: Channel) => Promise<unknown>,
  consume: (channel: Channel) => Promise<T>,
): Promise<T> {
  const channel = new Channel()
  const consuming = consume(channel)
  consuming.catch(() => channel.abandon())
  let readError: unknown
  try {
    await read(channel)
    channel.end()
  } catch (error) {
    readError = error
    channel.fail(error)
  }
  let result: T
  try {
    result = await consuming
  } catch (error) {
    throw readError instanceof BackupError && !(error instanceof BackupError) ? readError : error
  }
  if (readError !== undefined) throw readError
  return result
}

/**
 * The backup manager (see the module docs). The provider binds one as `BackupManagerToken`.
 *
 * @example
 * const { archive } = await app.make(BackupManagerToken).run()
 */
export class BackupManager {
  readonly #options: BackupManagerOptions
  readonly #folder: string

  constructor(options: BackupManagerOptions) {
    this.#options = options
    this.#folder = archiveFolder(options.settings.path, options.settings.name)
  }

  /** The resolved settings. */
  get settings(): BackupSettings {
    return this.#options.settings
  }

  /** The folder archives live in on the backup disk. */
  get folder(): string {
    return this.#folder
  }

  #disk(): StorageDisk {
    try {
      return this.#options.storage().disk(this.#options.settings.disk)
    } catch (error) {
      throw new BackupError(
        'backup_invalid_config',
        `config/backup.ts disk "${this.#options.settings.disk}" is not a disk in config/filesystems.ts.`,
        { cause: error },
      )
    }
  }

  #keyring(): BackupKeyring {
    return backupKeyring(this.#options.env)
  }

  #signal(signal: AbortSignal | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(this.#options.settings.timeoutMinutes * 60_000)
    return signal === undefined ? timeout : AbortSignal.any([timeout, signal])
  }

  #engine(engine: DatabaseEngine): DatabaseEngineDriver {
    return this.#options.engines?.[engine] ?? DEFAULT_ENGINES[engine]
  }

  #target(): DatabaseTarget {
    return resolveTarget({
      basePath: this.#options.basePath,
      env: this.#options.env,
      config: this.#options.config,
    })
  }

  #drillTarget(target: DatabaseTarget): DatabaseTarget | undefined {
    const url = this.#options.env('BACKUP_DRILL_DB_URL')?.trim()
    if (url === undefined || url === '') return undefined
    const parts = parseDatabaseUrl(url, 'BACKUP_DRILL_DB_URL')
    return {
      engine: target.engine,
      host: parts.host || undefined,
      port: parts.port,
      database: parts.database || undefined,
      username: parts.username,
      password: parts.password,
      sslMode: parts.sslMode,
    }
  }

  #context(target: DatabaseTarget, signal: AbortSignal, tempDir: string): EngineContext {
    const drill = target.engine === 'sqlite' ? undefined : this.#drillTarget(target)
    return {
      target,
      tools: this.#options.settings.tools,
      signal,
      tempDir,
      tenancy: this.#options.tenancy,
      drillTarget: drill,
      parentEnv: this.#options.parentEnv ?? process.env,
    }
  }

  async #emit(type: string, payload: object): Promise<void> {
    try {
      await this.#options.emit(type, payload)
    } catch (error) {
      // A listener's failure must never turn a good backup into a failed one.
      this.#options.logger.warn('backup: an event listener failed', {
        event: type,
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  /**
   * Make a backup (RFC §4): the database and the configured storage paths, encrypted, onto the
   * backup disk. `only` limits it to one of the two.
   *
   * @example
   * const { archive } = await manager.run({ only: 'database' })
   */
  async run(
    options: OperationOptions & { readonly only?: 'database' | 'storage' | undefined } = {},
  ): Promise<RunResult> {
    const settings = this.#options.settings
    const started = this.#options.now()
    const id = newArchiveId(new Date(started))
    const key = `${this.#folder}/${id}${EXTENSION}`
    const logger = this.#options.logger
    let wrote = false
    let disk: StorageDisk | undefined
    const temp = await privateTempDir(settings.tempDirectory)
    try {
      const keyring = this.#keyring()
      disk = this.#disk()
      const includeDatabase = settings.database && options.only !== 'storage'
      const includeFiles =
        options.only !== 'database' &&
        Object.values(settings.storage).some((prefixes) => prefixes.length > 0)
      if (!includeDatabase && !includeFiles)
        throw new BackupError('backup_nothing_to_back_up', 'Nothing is configured to be backed up.')
      const signal = this.#signal(options.signal)
      const target = includeDatabase ? this.#target() : undefined
      logger.info('backup: run started', {
        id,
        disk: settings.disk,
        database: target?.engine ?? null,
      })
      let database: ManifestDatabase | null = null
      let files = 0
      let dump: Dump | undefined
      const storage = this.#options.storage
      const self = this
      async function* entries(): AsyncGenerator<import('./archive.ts').ArchiveEntry> {
        if (target !== undefined) {
          const engine = self.#engine(target.engine)
          dump = await engine.dump(self.#context(target, signal, temp.path))
          yield { path: DATABASE_ENTRIES[target.engine], kind: 'database', body: dump.body }
          // The body has been read to the end here: the tool's exit code decides.
          await dump.done()
          database = {
            engine: target.engine,
            entry: DATABASE_ENTRIES[target.engine],
            tool: dump.tool,
            tables: dump.tables(),
          }
        }
        if (includeFiles)
          for await (const entry of storageEntries(
            (name) => storage().disk(name),
            settings.storage,
            { disk: settings.disk, prefix: settings.path },
            settings.limits.maxEntries,
          )) {
            if (signal.aborted) throw abortedError(signal)
            files += 1
            yield entry
          }
        if (signal.aborted) throw abortedError(signal)
      }
      let manifest: Manifest | undefined
      const finish = (written: readonly ManifestEntry[]): Manifest => {
        manifest = {
          format: 'strutvane-backup',
          version: 1,
          id,
          createdAt: new Date(started).toISOString(),
          app: settings.name,
          environment: this.#options.environment,
          versions: { backup: VERSION, framework: frameworkVersion(), node: process.version },
          database,
          tenancy: this.#options.tenancy,
          entries: written,
        }
        return manifest
      }
      const body = Readable.toWeb(
        Readable.from(archiveStream(entries(), finish, keyring.current)),
      ) as unknown as ReadableStream<Uint8Array>
      wrote = true
      let stored: Awaited<ReturnType<StorageDisk['put']>>
      try {
        stored = await disk.put(key, body, {
          visibility: 'private',
          contentType: 'application/octet-stream',
        })
      } catch (error) {
        if (signal.aborted && !(error instanceof BackupError)) throw abortedError(signal)
        throw asBackupError(error, 'backup_storage_failed')
      }
      if (manifest === undefined)
        throw new BackupError(
          'backup_storage_failed',
          'The archive was stored without its manifest.',
        )
      const durationMs = this.#options.now() - started
      const archive: ArchiveInfo = { id, key, size: stored.size, createdAt: new Date(started) }
      logger.info('backup: run finished', { id, bytes: stored.size, durationMs, files })
      await this.#writeStatus({ lastRun: { at: new Date(started).toISOString(), ok: true, id } })
      await this.#emit(BACKUP_EVENTS.succeeded, {
        id,
        disk: settings.disk,
        key,
        bytes: stored.size,
        durationMs,
        database: target?.engine ?? null,
        files,
      })
      return { archive, manifest, durationMs }
    } catch (error) {
      const failure = asBackupError(error, 'backup_storage_failed')
      if (wrote && disk !== undefined) await disk.delete(key).catch(() => undefined)
      const durationMs = this.#options.now() - started
      logger.error('backup: run failed', { id, code: failure.code, durationMs })
      await this.#writeStatus({
        lastRun: { at: new Date(started).toISOString(), ok: false, code: failure.code },
      })
      await this.#emit(BACKUP_EVENTS.failed, {
        id,
        code: failure.code,
        message: failure.message,
        durationMs,
      })
      throw failure
    } finally {
      await temp.remove()
    }
  }

  /**
   * The archives of this app, newest first.
   *
   * @example
   * for (const archive of await manager.list()) print(archive.id)
   */
  list(): Promise<ArchiveInfo[]> {
    return listArchives(this.#disk(), this.#folder)
  }

  async #read(
    archive: ArchiveInfo,
    keyring: BackupKeyring,
    signal: AbortSignal,
    onEntry?: Parameters<typeof readArchive>[1]['onEntry'],
    onKey?: (keyId: string) => void,
  ): Promise<Manifest> {
    const limits = this.#options.settings.limits
    if (archive.size > limits.maxBytes)
      throw new BackupError(
        'backup_archive_too_large',
        `The archive is larger than limits.maxBytes (${limits.maxBytes} bytes).`,
      )
    let stream: ReadableStream<Uint8Array>
    try {
      stream = await this.#disk().get(archive.key)
    } catch (error) {
      throw asBackupError(error, 'backup_storage_failed')
    }
    return readArchive(fromWeb(stream, signal), {
      keyring,
      id: archive.id,
      maxBytes: limits.maxBytes,
      maxEntries: limits.maxEntries,
      ...(onEntry === undefined ? {} : { onEntry }),
      ...(onKey === undefined ? {} : { onHeader: (header) => onKey(header.keyId.toString('hex')) }),
    })
  }

  /**
   * Decrypt and check a whole archive (default: the newest) without restoring anything.
   *
   * @example
   * const { manifest } = await manager.verify('2026-12-13-013000-0123456789abcdef')
   */
  async verify(
    id?: string,
    options: OperationOptions = {},
  ): Promise<{
    readonly archive: ArchiveInfo
    readonly manifest: Manifest
    readonly keyId: string
  }> {
    const keyring = this.#keyring()
    const archive = await findArchive(this.#disk(), this.#folder, id)
    let keyId = ''
    const manifest = await this.#read(
      archive,
      keyring,
      this.#signal(options.signal),
      undefined,
      (k) => {
        keyId = k
      },
    )
    return { archive, manifest, keyId }
  }

  /**
   * Delete the archives retention no longer keeps (never the newest).
   *
   * @example
   * const { deleted } = await manager.clean({ dryRun: true })
   */
  async clean(
    options: { readonly dryRun?: boolean } = {},
  ): Promise<{ readonly deleted: readonly ArchiveInfo[]; readonly kept: readonly ArchiveInfo[] }> {
    const disk = this.#disk()
    const archives = await listArchives(disk, this.#folder)
    const { keep, remove } = selectForDeletion(archives, this.#options.settings.retention)
    if (options.dryRun === true) return { deleted: remove, kept: keep }
    const deleted: ArchiveInfo[] = []
    for (const archive of remove) {
      try {
        await disk.delete(archive.key)
        deleted.push(archive)
      } catch (error) {
        this.#options.logger.warn('backup: could not delete an archive', {
          id: archive.id,
          error: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
    if (deleted.length > 0)
      this.#options.logger.info('backup: cleaned', { deleted: deleted.length, kept: keep.length })
    await this.#emit(BACKUP_EVENTS.cleaned, {
      deleted: deleted.map((a) => a.id),
      kept: keep.length,
    })
    return { deleted, kept: keep }
  }

  /**
   * Restore an archive (default: the newest) into a throwaway target and check it (RFC §8).
   * Never touches the app's database; storage entries are checked by hash, not written.
   *
   * @example
   * const { ok, checks } = await manager.drill()
   */
  async drill(id?: string, options: OperationOptions = {}): Promise<DrillResult> {
    const started = this.#options.now()
    const temp = await privateTempDir(this.#options.settings.tempDirectory)
    let archive: ArchiveInfo | undefined
    try {
      const keyring = this.#keyring()
      archive = await findArchive(this.#disk(), this.#folder, id)
      const signal = this.#signal(options.signal)
      const found = archive
      const manifest = await this.#read(found, keyring, signal)
      const checks: DrillCheck[] = [
        {
          name: 'archive',
          ok: true,
          detail: `${manifest.entries.length} entr${manifest.entries.length === 1 ? 'y' : 'ies'} authenticated and matching their checksums`,
        },
      ]
      const database = manifest.database
      if (database !== null) {
        const target =
          database.engine === 'sqlite' ? ({ engine: 'sqlite' } as DatabaseTarget) : this.#target()
        if (family(target.engine) !== family(database.engine))
          throw new BackupError(
            'backup_drill_failed',
            `The archive holds a ${database.engine} database but the app uses ${target.engine}.`,
          )
        const engine = this.#engine(database.engine)
        const context = this.#context({ ...target, engine: database.engine }, signal, temp.path)
        const engineChecks = await feed(
          (channel) =>
            this.#read(found, keyring, signal, (entry) =>
              entry.kind === 'database' ? channel : undefined,
            ),
          (channel) => engine.drill(context, channel, manifest),
        )
        checks.push(...engineChecks)
      }
      const ok = checks.every((check) => check.ok)
      const durationMs = this.#options.now() - started
      await this.#writeStatus({
        lastDrill: {
          at: new Date(started).toISOString(),
          ok,
          id: found.id,
          ...(ok ? {} : { code: 'backup_drill_failed' }),
        },
      })
      if (ok) {
        this.#options.logger.info('backup: drill passed', { id: found.id, durationMs })
        await this.#emit(BACKUP_EVENTS.drillSucceeded, { id: found.id, checks, durationMs })
      } else {
        const failed = checks.filter((check) => !check.ok).map((check) => check.name)
        this.#options.logger.error('backup: drill failed', { id: found.id, failed, durationMs })
        await this.#emit(BACKUP_EVENTS.drillFailed, {
          id: found.id,
          code: 'backup_drill_failed',
          message: `Failed checks: ${failed.join(', ')}`,
          durationMs,
        })
      }
      return { archive: found, ok, checks, durationMs }
    } catch (error) {
      const failure = asBackupError(error, 'backup_drill_failed')
      const durationMs = this.#options.now() - started
      this.#options.logger.error('backup: drill failed', {
        id: archive?.id,
        code: failure.code,
        durationMs,
      })
      await this.#writeStatus({
        lastDrill: {
          at: new Date(started).toISOString(),
          ok: false,
          ...(archive === undefined ? {} : { id: archive.id }),
          code: failure.code,
        },
      })
      await this.#emit(BACKUP_EVENTS.drillFailed, {
        ...(archive === undefined ? {} : { id: archive.id }),
        code: failure.code,
        message: failure.message,
        durationMs,
      })
      throw failure
    } finally {
      await temp.remove()
    }
  }

  /**
   * The checks a real restore needs (RFC §8); throws `backup_restore_refused`.
   *
   * @example
   * manager.assertRestoreAllowed(id, { force: true, confirmation: `restore ${id}` })
   */
  assertRestoreAllowed(
    id: string,
    options: { readonly force: boolean; readonly confirmation: string | undefined },
  ): void {
    const environment = this.#options.environment
    const production = environment === '' || environment === 'production' || environment === 'prod'
    if (production && this.#options.env('BACKUP_ALLOW_RESTORE')?.trim().toLowerCase() !== 'true')
      throw new BackupError(
        'backup_restore_refused',
        'Restoring is refused in production unless BACKUP_ALLOW_RESTORE=true.',
      )
    if (!options.force)
      throw new BackupError('backup_restore_refused', 'A restore replaces live data: pass --force.')
    if (options.confirmation !== `restore ${id}`)
      throw new BackupError(
        'backup_restore_refused',
        `Type the phrase "restore ${id}" (or pass --confirm="restore ${id}") to restore.`,
      )
  }

  /**
   * Restore an archive over the app's data (RFC §8): verify first, then the database (unless
   * `only: 'storage'`) and the files (unless `only: 'database'`). Every tenant is restored.
   *
   * @example
   * await manager.restore(id, { force: true, confirmation: `restore ${id}` })
   */
  async restore(
    id: string,
    options: OperationOptions & {
      readonly force: boolean
      readonly confirmation: string | undefined
      readonly only?: 'database' | 'storage' | undefined
    },
  ): Promise<{
    readonly archive: ArchiveInfo
    readonly database: string | null
    readonly files: number
  }> {
    this.assertRestoreAllowed(id, options)
    const keyring = this.#keyring()
    const archive = await findArchive(this.#disk(), this.#folder, id)
    const signal = this.#signal(options.signal)
    const temp = await privateTempDir(this.#options.settings.tempDirectory)
    try {
      const manifest = await this.#read(archive, keyring, signal)
      const withDatabase = manifest.database !== null && options.only !== 'storage'
      const withFiles = options.only !== 'database'
      let target: DatabaseTarget | undefined
      if (withDatabase && manifest.database !== null) {
        target = this.#target()
        if (family(target.engine) !== family(manifest.database.engine))
          throw new BackupError(
            'backup_restore_failed',
            `The archive holds a ${manifest.database.engine} database but the app uses ${target.engine}.`,
          )
      }
      this.#options.logger.warn('backup: restore started', {
        id,
        database: withDatabase,
        files: withFiles,
      })
      let files = 0
      let open: Channel | undefined
      const storage = this.#options.storage
      const fileSink = (disk: string, key: string): EntrySink => {
        const entry = manifest.entries.find((e) => e.disk === disk && e.key === key)
        const channel = new Channel()
        open = channel
        const put = storage()
          .disk(disk)
          .put(
            key,
            Readable.toWeb(Readable.from(channel)) as unknown as ReadableStream<Uint8Array>,
            {
              ...(entry?.contentType === undefined ? {} : { contentType: entry.contentType }),
              visibility: entry?.visibility ?? 'private',
            },
          )
        put.catch(() => channel.abandon())
        return {
          write: (bytes) => channel.write(bytes),
          async end() {
            channel.end()
            open = undefined
            try {
              await put
            } catch (error) {
              throw asBackupError(error, 'backup_storage_failed')
            }
            files += 1
          },
        }
      }
      const onFile = (
        entry: Parameters<NonNullable<Parameters<typeof readArchive>[1]['onEntry']>>[0],
      ) => (withFiles && entry.kind === 'file' ? fileSink(entry.disk, entry.key) : undefined)
      let detail = ''
      if (withDatabase && target !== undefined && manifest.database !== null) {
        const engine = this.#engine(manifest.database.engine)
        const context = this.#context(
          { ...target, engine: manifest.database.engine },
          signal,
          temp.path,
        )
        // The database first and alone: files are restored only once it succeeded.
        detail = (
          await feed(
            (channel) =>
              this.#read(archive, keyring, signal, (entry) =>
                entry.kind === 'database' ? channel : undefined,
              ),
            (channel) => engine.restore(context, channel),
          )
        ).detail
      }
      if (withFiles && manifest.entries.some((entry) => entry.kind === 'file'))
        try {
          await this.#read(archive, keyring, signal, onFile)
        } catch (error) {
          // A failure in the middle of a file: end its upload with the error, so the disk
          // discards the partial file instead of waiting for bytes that never come.
          open?.fail(error)
          throw error
        }
      this.#options.logger.warn('backup: restore finished', { id, files })
      await this.#emit(BACKUP_EVENTS.restored, { id, database: withDatabase, files })
      return { archive, database: withDatabase ? detail : null, files }
    } catch (error) {
      const failure = asBackupError(error, 'backup_restore_failed')
      this.#options.logger.error('backup: restore failed', { id, code: failure.code })
      throw failure
    } finally {
      await temp.remove()
    }
  }

  /**
   * Decrypt an archive into a new or empty folder, for a manual recovery (RFC §8): plain files
   * only, every path checked to stay inside the folder, nothing overwritten.
   *
   * @example
   * await manager.extract(id, '/srv/recovery/2026-12-13')
   */
  async extract(
    id: string,
    to: string,
    options: OperationOptions = {},
  ): Promise<{ readonly archive: ArchiveInfo; readonly folder: string; readonly entries: number }> {
    const root = resolve(this.#options.basePath, to)
    await prepareEmptyFolder(root)
    const keyring = this.#keyring()
    const archive = await findArchive(this.#disk(), this.#folder, id)
    const signal = this.#signal(options.signal)
    await this.#read(archive, keyring, signal)
    let entries = 0
    const open: { close(): Promise<void> }[] = []
    try {
      await this.#read(archive, keyring, signal, async (entry) => {
        const sink = await openInside(root, entry.path)
        open.push(sink)
        entries += 1
        return sink
      })
    } finally {
      // A failure in the middle of an entry leaves its file open: close every handle.
      for (const sink of open) await sink.close().catch(() => undefined)
    }
    return { archive, folder: root, entries }
  }

  /**
   * The last outcomes (`status.json`), or `{}` when there is none or it is unreadable.
   *
   * @example
   * (await manager.status()).lastRun?.ok
   */
  async status(): Promise<BackupStatus> {
    try {
      const disk = this.#disk()
      const key = `${this.#folder}/${STATUS_FILE}`
      if (!(await disk.exists(key))) return {}
      const reader = (await disk.get(key)).getReader()
      const parts: Uint8Array[] = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > STATUS_MAX_BYTES) {
          await reader.cancel()
          return {}
        }
        parts.push(value)
      }
      const parsed: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
      return typeof parsed === 'object' && parsed !== null ? (parsed as BackupStatus) : {}
    } catch {
      return {}
    }
  }

  /**
   * Record an outcome in `status.json`. Best effort: a status file that can't be written is
   * logged, never allowed to turn a good backup into a failed one.
   */
  async #writeStatus(change: BackupStatus): Promise<void> {
    try {
      const next = { ...(await this.status()), ...change }
      await this.#disk().put(`${this.#folder}/${STATUS_FILE}`, JSON.stringify(next), {
        visibility: 'private',
        contentType: 'application/json',
      })
    } catch (error) {
      this.#options.logger.warn('backup: could not write status.json', {
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  /**
   * Is the backup healthy (spatie's monitor)? The newest archive must be younger than
   * `monitor.maxAgeHours`, the last run must not have failed, and (unless `maxDrillAgeDays` is 0)
   * a drill must have passed within `maxDrillAgeDays`.
   *
   * @example
   * const report = await manager.health()
   */
  async health(): Promise<HealthReport> {
    const archives = await this.list()
    const status = await this.status()
    const now = this.#options.now()
    const monitor = this.#options.settings.monitor
    const problems: string[] = []
    const newest = archives[0]
    if (newest === undefined) problems.push('there is no backup')
    else if (now - newest.createdAt.getTime() > monitor.maxAgeHours * 3_600_000)
      problems.push(`the newest backup is older than ${monitor.maxAgeHours} hours`)
    if (status.lastRun?.ok === false)
      problems.push(`the last run failed (${status.lastRun.code ?? 'unknown'})`)
    if (monitor.maxDrillAgeDays > 0) {
      const drill = status.lastDrill
      if (drill === undefined) problems.push('no restore drill has run')
      else if (!drill.ok)
        problems.push(`the last restore drill failed (${drill.code ?? 'unknown'})`)
      else if (now - Date.parse(drill.at) > monitor.maxDrillAgeDays * 86_400_000)
        problems.push(`the last restore drill is older than ${monitor.maxDrillAgeDays} days`)
    }
    return {
      ok: problems.length === 0,
      problems,
      newest,
      archives: archives.length,
      bytes: archives.reduce((sum, archive) => sum + archive.size, 0),
      status,
    }
  }
}

/**
 * Make `root` an empty folder of ours, or refuse (`backup_extract_refused`): it must not exist
 * yet, or be an empty folder (never a file, never a non-empty folder).
 */
async function prepareEmptyFolder(root: string): Promise<void> {
  let existing: Awaited<ReturnType<typeof stat>> | undefined
  try {
    existing = await stat(root)
  } catch {
    existing = undefined
  }
  if (existing !== undefined) {
    if (!existing.isDirectory() || (await readdir(root)).length > 0)
      throw new BackupError('backup_extract_refused', 'The --to folder exists and is not empty.')
    return
  }
  await mkdir(root, { recursive: true, mode: 0o700 })
}

/**
 * A sink writing one entry to `root/<path>`, refusing any path that would leave `root`, and
 * never overwriting or following an existing file or link (`wx`).
 */
async function openInside(
  root: string,
  path: string,
): Promise<EntrySink & { close(): Promise<void> }> {
  if (isAbsolute(path) || path.includes('\\') || path.includes('\0'))
    throw new BackupError('backup_extract_refused', 'An archive entry path is not relative.')
  const target = resolve(root, ...path.split('/'))
  if (!target.startsWith(root + sep))
    throw new BackupError('backup_extract_refused', 'An archive entry path leaves the --to folder.')
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(target, 'wx', 0o600)
  } catch (error) {
    throw new BackupError(
      'backup_extract_refused',
      `Cannot create ${JSON.stringify(join(...path.split('/')).slice(0, 120))} (${(error as NodeJS.ErrnoException).code ?? 'error'}).`,
    )
  }
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await handle.close()
  }
  return {
    async write(bytes) {
      await handle.write(bytes)
    },
    end: close,
    close,
  }
}
