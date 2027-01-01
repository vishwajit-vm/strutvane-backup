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
import { mkdir, open, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { StorageManager } from '@strutvane/framework'
import type { Logger, StorageDisk } from '@strutvane/framework/contracts'
import { archiveStream, type EntrySink, type ReadArchiveOptions, readArchive } from './archive.ts'
import { Channel } from './channel.ts'
import { type ArchiveHeader, CHUNK_SIZE, decryptStream, HEADER_BYTES, TAG_BYTES } from './crypto.ts'
import type { DatabaseEngineDriver, DrillCheck, Dump, EngineContext } from './database/engine.ts'
import { mysqlEngine } from './database/mysql.ts'
import { pgsqlEngine } from './database/pgsql.ts'
import { sqliteEngine } from './database/sqlite.ts'
import { type DatabaseTarget, resolveDrillTarget, resolveTarget } from './database/target.ts'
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
  FUTURE_SKEW_MS,
  findArchive,
  listArchives,
  newArchiveId,
  ownArchives,
  parseArchiveId,
  storageEntries,
} from './storage.ts'
import { privateTempDir } from './temp.ts'

/** This package's version (checked against package.json by a test). */
export const VERSION = '0.1.2'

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
  /**
   * The database server's major version (the provider asks the app's connection), so a missing or
   * older `pg_dump` fails with the version to install (#26). Unknown: `undefined`.
   */
  readonly serverMajor?: () => Promise<number | undefined>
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

/** What the first pass of a verify-then-act operation established. */
interface VerifiedArchive {
  readonly header: ArchiveHeader
  readonly manifest: Manifest
}

/**
 * The environments that are *not* production. Everything else counts as production (`staging`,
 * `Production`, `live`, a typo…): a guard that fails closed.
 */
const NON_PRODUCTION: ReadonlySet<string> = new Set([
  'local',
  'development',
  'dev',
  'testing',
  'test',
])

/**
 * Is `APP_ENV` a production environment, for the restore and drill guards? Only `local`,
 * `development`, `dev`, `testing` and `test` are not.
 *
 * @example
 * isProduction('staging') // true
 */
export function isProduction(environment: string): boolean {
  return !NON_PRODUCTION.has(environment.trim().toLowerCase())
}

/** A plain MIME type (`text/plain; charset=utf-8`); anything else is not restored as one. */
const CONTENT_TYPE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}(\s*;\s*[a-z0-9_-]{1,32}=[a-z0-9_.-]{1,64})*$/i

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
    this.#folder = archiveFolder(options.settings.path, options.settings.name, options.environment)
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

  /**
   * Every archive-shaped key in the folder, and this app's own (a key it holds, not dated in the
   * future). What is ignored is logged as a count: a planted or foreign archive is worth knowing
   * about, never worth acting on.
   */
  async #archives(
    keyring: BackupKeyring,
  ): Promise<{ readonly all: ArchiveInfo[]; readonly own: ArchiveInfo[] }> {
    const all = await listArchives(this.#disk(), this.#folder)
    const ids = new Set([keyring.current, ...keyring.previous].map((k) => k.id.toString('hex')))
    const { own, foreign, future } = ownArchives(all, ids, this.#options.now())
    if (foreign.length > 0 || future.length > 0)
      this.#options.logger.warn('backup: ignored archives this app did not make', {
        otherKey: foreign.length,
        future: future.length,
      })
    return { all, own }
  }

  async #find(keyring: BackupKeyring, id: string | undefined): Promise<ArchiveInfo> {
    const { all, own } = await this.#archives(keyring)
    return findArchive(all, own, id)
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
    return resolveDrillTarget(
      { basePath: this.#options.basePath, env: this.#options.env, config: this.#options.config },
      target,
    )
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
      checkDrillRole: isProduction(this.#options.environment),
      parentEnv: this.#options.parentEnv ?? process.env,
      serverMajor: this.#options.serverMajor,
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
    let id: string | undefined
    const logger = this.#options.logger
    let wrote = false
    let written = ''
    let disk: StorageDisk | undefined
    const temp = await privateTempDir(settings.tempDirectory)
    try {
      const keyring = this.#keyring()
      const archiveId = newArchiveId(new Date(started), keyring.current.id.toString('hex'))
      id = archiveId
      const key = `${this.#folder}/${archiveId}${EXTENSION}`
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
        id: archiveId,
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
          id: archiveId,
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
        Readable.from(archiveStream(entries(), finish, keyring.current, archiveId)),
      ) as unknown as ReadableStream<Uint8Array>
      wrote = true
      written = key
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
      const archive: ArchiveInfo = {
        id: archiveId,
        key,
        size: stored.size,
        createdAt: new Date(started),
        keyId: keyring.current.id.toString('hex'),
      }
      logger.info('backup: run finished', { id: archiveId, bytes: stored.size, durationMs, files })
      await this.#writeStatus({
        lastRun: { at: new Date(started).toISOString(), ok: true, id: archiveId },
      })
      await this.#emit(BACKUP_EVENTS.succeeded, {
        id: archiveId,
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
      if (wrote && disk !== undefined) await disk.delete(written).catch(() => undefined)
      const durationMs = this.#options.now() - started
      logger.error('backup: run failed', { id: id ?? null, code: failure.code, durationMs })
      await this.#writeStatus({
        lastRun: { at: new Date(started).toISOString(), ok: false, code: failure.code },
      })
      await this.#emit(BACKUP_EVENTS.failed, {
        ...(id === undefined ? {} : { id }),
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
  async list(): Promise<ArchiveInfo[]> {
    return (await this.#archives(this.#keyring())).own
  }

  /**
   * Read one archive through the strict reader. The header's key id must be the one the name
   * says. A later pass of a verify-then-act operation passes `pass`, the first pass's header and
   * manifest: the archive must still be the very same one (same random salt, so a swapped file
   * fails at its first chunk), and every entry must match the verified checksums before its sink
   * is ended, so a restore tool gets an error, not an end of input, and rolls back.
   */
  async #read(
    archive: ArchiveInfo,
    keyring: BackupKeyring,
    signal: AbortSignal,
    options: {
      readonly onEntry?: ReadArchiveOptions['onEntry']
      readonly onHeader?: (header: ArchiveHeader) => void
      readonly pass?: VerifiedArchive
    } = {},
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
    const pass = options.pass
    return readArchive(fromWeb(stream, signal), {
      keyring,
      id: archive.id,
      maxBytes: limits.maxBytes,
      maxEntries: limits.maxEntries,
      ...(options.onEntry === undefined ? {} : { onEntry: options.onEntry }),
      ...(pass === undefined ? {} : { expect: pass.manifest }),
      onHeader: (header) => {
        if (header.keyId.toString('hex') !== archive.keyId)
          throw new BackupError(
            'backup_archive_mismatch',
            `The archive ${archive.id} names key ${archive.keyId} but was made with another.`,
          )
        if (pass !== undefined && !header.bytes.equals(pass.header.bytes))
          throw new BackupError(
            'backup_archive_mismatch',
            `The archive ${archive.id} was replaced on the disk after it was verified.`,
          )
        options.onHeader?.(header)
      },
    })
  }

  /** The first, checking pass of a verify-then-act operation. */
  async #verifyPass(
    archive: ArchiveInfo,
    keyring: BackupKeyring,
    signal: AbortSignal,
  ): Promise<VerifiedArchive> {
    let header: ArchiveHeader | undefined
    const manifest = await this.#read(archive, keyring, signal, {
      onHeader: (h) => {
        header = h
      },
    })
    if (header === undefined)
      throw new BackupError('backup_archive_invalid', 'The archive has no header.')
    return { header, manifest }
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
    const archive = await this.#find(keyring, id)
    const { manifest, header } = await this.#verifyPass(
      archive,
      keyring,
      this.#signal(options.signal),
    )
    return { archive, manifest, keyId: header.keyId.toString('hex') }
  }

  /**
   * Delete the archives retention no longer keeps (never the newest).
   *
   * Every archive retention would keep must first authenticate its start under its own name
   * (see `#authenticateStart`). One that fails (a planted file, a renamed copy of a real
   * archive) is ignored: it takes no retention slot, is never deleted, and is reported in
   * `ignored` and the log, so it can neither push real archives out nor stall retention. A
   * storage error while checking deletes nothing.
   *
   * @example
   * const { deleted } = await manager.clean({ dryRun: true })
   */
  async clean(options: { readonly dryRun?: boolean } = {}): Promise<{
    readonly deleted: readonly ArchiveInfo[]
    readonly kept: readonly ArchiveInfo[]
    readonly ignored: readonly ArchiveInfo[]
  }> {
    const keyring = this.#keyring()
    const disk = this.#disk()
    const { own } = await this.#archives(keyring)
    const retention = this.#options.settings.retention
    const first = selectForDeletion(own, retention)
    const authentic = new Set<string>()
    const ignored: ArchiveInfo[] = []
    let selection = first
    // Each round drops the kept archives that fail and selects again from the rest, so every
    // archive is checked at most once and the loop ends (the candidate list only shrinks).
    while (selection.remove.length > 0) {
      const failed: ArchiveInfo[] = []
      for (const archive of selection.keep) {
        if (authentic.has(archive.key)) continue
        try {
          await this.#authenticateStart(disk, archive, keyring)
          authentic.add(archive.key)
        } catch (error) {
          const failure = asBackupError(error, 'backup_archive_invalid')
          if (failure.code === 'backup_storage_failed')
            throw new BackupError(
              'backup_storage_failed',
              `Nothing was deleted: the archive ${archive.id} could not be read to check it.`,
              { cause: error },
            )
          failed.push(archive)
        }
      }
      if (failed.length === 0) break
      ignored.push(...failed)
      const skip = new Set(ignored.map((archive) => archive.key))
      selection = selectForDeletion(
        own.filter((archive) => !skip.has(archive.key)),
        retention,
      )
    }
    if (ignored.length > 0)
      this.#options.logger.warn(
        'backup: ignored archives that are not readable archives of this app',
        {
          ids: ignored.map((archive) => archive.id),
        },
      )
    // Belt and braces: only what the first selection also gave up is ever deleted.
    const givenUp = new Set(first.remove.map((archive) => archive.key))
    const keep = selection.keep
    const remove = selection.remove.filter((archive) => givenUp.has(archive.key))
    if (options.dryRun === true) return { deleted: remove, kept: keep, ignored }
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
    return { deleted, kept: keep, ignored }
  }

  /**
   * Authenticate the start of `archive` (its header and first chunk, at most ~64 KiB): it must
   * be made with the key its name says, under exactly this name (the id is authenticated with
   * every chunk). A planted file, or a copy of a real archive under another name, fails.
   */
  async #authenticateStart(
    disk: StorageDisk,
    archive: ArchiveInfo,
    keyring: BackupKeyring,
  ): Promise<void> {
    const limit = HEADER_BYTES + CHUNK_SIZE + TAG_BYTES + 1
    let stream: ReadableStream<Uint8Array>
    try {
      stream = await disk.get(archive.key)
    } catch (error) {
      throw asBackupError(error, 'backup_storage_failed')
    }
    const reader = stream.getReader()
    // Enough for chunk 0 to count as non-final (one byte of lookahead), never more.
    async function* start(): AsyncGenerator<Uint8Array> {
      let read = 0
      while (read < limit) {
        const { done, value } = await reader.read()
        if (done) return
        const part = value.subarray(0, limit - read)
        read += part.length
        yield part
      }
    }
    try {
      for await (const _ of decryptStream(
        start(),
        keyring,
        { maxBytes: limit, id: archive.id },
        (header) => {
          if (header.keyId.toString('hex') !== archive.keyId)
            throw new BackupError(
              'backup_archive_mismatch',
              `The archive ${archive.id} names key ${archive.keyId} but was made with another.`,
            )
        },
      ))
        break
    } finally {
      await reader.cancel().catch(() => undefined)
    }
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
      archive = await this.#find(keyring, id)
      const signal = this.#signal(options.signal)
      const found = archive
      const pass = await this.#verifyPass(found, keyring, signal)
      const manifest = pass.manifest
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
        // A drill loads the archive's SQL. In production it never does so on the app's own
        // connection: it needs a server connection of its own, checked by the engine.
        if (
          database.engine !== 'sqlite' &&
          context.drillTarget === undefined &&
          isProduction(this.#options.environment)
        )
          throw new BackupError(
            'backup_invalid_config',
            'In production a drill needs its own connection: set BACKUP_DRILL_DB_URL to a role that can only create databases (README: Drills).',
          )
        const engineChecks = await feed(
          (channel) =>
            this.#read(found, keyring, signal, {
              pass,
              onEntry: (entry) => (entry.kind === 'database' ? channel : undefined),
            }),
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
    if (
      isProduction(this.#options.environment) &&
      this.#options.env('BACKUP_ALLOW_RESTORE')?.trim().toLowerCase() !== 'true'
    )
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
    const archive = await this.#find(keyring, id)
    const signal = this.#signal(options.signal)
    const temp = await privateTempDir(this.#options.settings.tempDirectory)
    try {
      const pass = await this.#verifyPass(archive, keyring, signal)
      const manifest = pass.manifest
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
      if (withFiles) this.#assertRestorableFiles(manifest)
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
              ...(entry?.contentType !== undefined && CONTENT_TYPE.test(entry.contentType)
                ? { contentType: entry.contentType }
                : {}),
              // Public only where the disk itself is public: an archive never makes a file of a
              // private disk world-readable.
              visibility:
                entry?.visibility === 'public' && this.#isPublicDisk(disk) ? 'public' : 'private',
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
      const onFile = (entry: Parameters<NonNullable<ReadArchiveOptions['onEntry']>>[0]) =>
        withFiles && entry.kind === 'file' ? fileSink(entry.disk, entry.key) : undefined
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
              this.#read(archive, keyring, signal, {
                pass,
                onEntry: (entry) => (entry.kind === 'database' ? channel : undefined),
              }),
            (channel) => engine.restore(context, channel),
          )
        ).detail
      }
      if (withFiles && manifest.entries.some((entry) => entry.kind === 'file'))
        try {
          await this.#read(archive, keyring, signal, { pass, onEntry: onFile })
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
   * Refuse (before anything is restored) a file outside the configured `storage` prefixes, or
   * inside the backup folder: an archive decides *what* comes back, never *where* it may go.
   */
  #assertRestorableFiles(manifest: Manifest): void {
    const settings = this.#options.settings
    for (const entry of manifest.entries) {
      if (entry.kind !== 'file' || entry.disk === undefined || entry.key === undefined) continue
      const { disk, key } = entry
      const prefixes = Object.hasOwn(settings.storage, disk) ? settings.storage[disk] : undefined
      const inside =
        prefixes?.some(
          (prefix) => prefix === '' || key === prefix || key.startsWith(`${prefix}/`),
        ) === true
      const backupFolder = disk === settings.disk && key.startsWith(`${settings.path}/`)
      if (!inside || backupFolder)
        throw new BackupError(
          'backup_restore_refused',
          `The archive holds ${JSON.stringify(`${disk}:${key}`.slice(0, 120))}, outside the storage paths config/backup.ts backs up: nothing was restored.`,
        )
    }
  }

  #isPublicDisk(disk: string): boolean {
    try {
      return this.#options.config(`filesystems.disks.${disk}.visibility`) === 'public'
    } catch {
      return false
    }
  }

  /**
   * Decrypt an archive into a new folder, for a manual recovery (RFC §8): plain files
   * only, every path checked to stay inside the folder, nothing overwritten. On any failure the
   * folder (which this call created) is removed again, so no partial plaintext stays behind.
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
    let entries = 0
    const handles: { close(): Promise<void> }[] = []
    try {
      const keyring = this.#keyring()
      const archive = await this.#find(keyring, id)
      const signal = this.#signal(options.signal)
      const pass = await this.#verifyPass(archive, keyring, signal)
      await this.#read(archive, keyring, signal, {
        pass,
        onEntry: async (entry) => {
          const sink = await openInside(root, entry.path)
          handles.push(sink)
          entries += 1
          return sink
        },
      })
      return { archive, folder: root, entries }
    } catch (error) {
      // Close every handle first (a failure mid-entry leaves its file open; Windows cannot
      // delete an open file), then remove the folder: it is new, made by this call.
      for (const sink of handles) await sink.close().catch(() => undefined)
      handles.length = 0
      await rm(root, { recursive: true, force: true }).catch(() => undefined)
      throw error
    } finally {
      for (const sink of handles) await sink.close().catch(() => undefined)
    }
  }

  /**
   * The last outcomes (`status.json`), or `{}` when there is none or it is unreadable.
   *
   * @example
   * (await manager.status()).lastRun?.ok
   */
  async status(): Promise<BackupStatus> {
    return (await this.#readStatus()).status
  }

  /**
   * `status.json`, checked field by field: it lives on a disk others may write to, so it is
   * untrusted input. `readable: false` when it exists but is not a status this package wrote.
   */
  async #readStatus(): Promise<{ readonly status: BackupStatus; readonly readable: boolean }> {
    try {
      const disk = this.#disk()
      const key = `${this.#folder}/${STATUS_FILE}`
      if (!(await disk.exists(key))) return { status: {}, readable: true }
      const reader = (await disk.get(key)).getReader()
      const parts: Uint8Array[] = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > STATUS_MAX_BYTES) {
          await reader.cancel()
          return { status: {}, readable: false }
        }
        parts.push(value)
      }
      const status = parseStatus(JSON.parse(Buffer.concat(parts).toString('utf8')))
      return status === undefined ? { status: {}, readable: false } : { status, readable: true }
    } catch {
      return { status: {}, readable: false }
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
    const problems: string[] = []
    let archives: ArchiveInfo[] = []
    let startProblem: string | undefined
    try {
      const keyring = this.#keyring()
      archives = (await this.#archives(keyring)).own
      const first = archives[0]
      if (first !== undefined)
        await this.#authenticateStart(this.#disk(), first, keyring).catch((error: unknown) => {
          startProblem = `the newest archive ${first.id} is not a readable archive of this app (${asBackupError(error, 'backup_archive_invalid').code})`
        })
    } catch (error) {
      problems.push(
        `the backups cannot be listed (${asBackupError(error, 'backup_storage_failed').code})`,
      )
    }
    const { status, readable } = await this.#readStatus()
    const now = this.#options.now()
    const monitor = this.#options.settings.monitor
    if (startProblem !== undefined) problems.push(startProblem)
    if (!readable) problems.push('status.json is unreadable or malformed')
    const future = [status.lastRun?.at, status.lastDrill?.at].some(
      (at) => at !== undefined && Date.parse(at) > now + FUTURE_SKEW_MS,
    )
    if (future) problems.push('status.json is dated in the future')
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

const STATUS_CODE = /^[a-z][a-z0-9_]{0,63}$/

/** One outcome of `status.json`: `undefined` when absent, `null` when malformed. */
function parseOutcome(value: unknown): BackupStatus['lastRun'] | null {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { at, ok, id, code, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length > 0) return null
  if (typeof at !== 'string' || at.length > 40 || !Number.isFinite(Date.parse(at))) return null
  if (typeof ok !== 'boolean') return null
  if (id !== undefined && (typeof id !== 'string' || parseArchiveId(id) === undefined)) return null
  if (code !== undefined && (typeof code !== 'string' || !STATUS_CODE.test(code))) return null
  return {
    at,
    ok,
    ...(typeof id === 'string' ? { id } : {}),
    ...(typeof code === 'string' ? { code } : {}),
  }
}

/**
 * Check what `status.json` holds, strictly (`undefined` for anything else): an unknown field, a
 * non-boolean `ok` or an unparsable date is not a status this package wrote.
 */
function parseStatus(value: unknown): BackupStatus | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { lastRun, lastDrill, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length > 0) return undefined
  const run = parseOutcome(lastRun)
  const drill = parseOutcome(lastDrill)
  if (run === null || drill === null) return undefined
  return {
    ...(run === undefined ? {} : { lastRun: run }),
    ...(drill === undefined ? {} : { lastDrill: drill }),
  }
}

/**
 * Create `root` as a new private folder (0700), or refuse (`backup_extract_refused`). It must not
 * exist yet: an existing folder, even an empty one, may belong to someone else or hold a link
 * planted after any check, and plaintext must never land outside the folder.
 */
async function prepareEmptyFolder(root: string): Promise<void> {
  try {
    // Parents may be created; the folder itself must be new (non-recursive: EEXIST otherwise).
    await mkdir(dirname(root), { recursive: true })
    await mkdir(root, { mode: 0o700 })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw new BackupError(
      'backup_extract_refused',
      code === 'EEXIST'
        ? 'The --to folder already exists: give a new folder (it is created, private).'
        : `The --to folder cannot be created (${code ?? 'error'}); does its parent folder exist?`,
    )
  }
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
