/**
 * Shared test setup: a real booted v2 `Application` with the backup provider, a real SQLite
 * database file (`node:sqlite`, the same engine the framework uses), real local disks from
 * `config/filesystems.ts`, a generated BACKUP_KEY and APP_KEY, a memory logger and a step clock.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Application, defineConfig, filesystem, StorageManagerToken } from '@strutvane/framework'
import type { AnyCommand } from '@strutvane/framework/console'
import type { LogFields, Logger, LogLevel, StorageDisk } from '@strutvane/framework/contracts'
import { type Clock, ClockToken, EventBusToken, LoggerToken } from '@strutvane/framework/core'
import { afterEach } from 'vitest'
import { BackupManager } from '../../src/manager.ts'
import type { DatabaseEngine } from '../../src/manifest.ts'
import { BackupServiceProvider } from '../../src/provider.ts'
import { TEMP_PREFIX } from '../../src/temp.ts'
import { BackupManagerToken } from '../../src/tokens.ts'

/** A fresh `base64:` key of 32 random bytes (never a fixed test value). */
export function newKey(): string {
  return `base64:${randomBytes(32).toString('base64')}`
}

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Everything logged, as one string (for "never logged" checks). */
  text(): string {
    return JSON.stringify(this.entries)
  }
}

/** A clock that only moves when told to. */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.UTC(2026, 11, 13, 1, 30, 0)) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  set(ms: number): void {
    this.#now = ms
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'backup-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** Run `fn` after the current test. */
export function onCleanup(fn: () => Promise<void>): void {
  cleanups.push(fn)
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

/** Temp folders this package left in `base` (must be none after any operation). */
export function leftoverTemps(base: string): string[] {
  return existsSync(base) ? readdirSync(base).filter((name) => name.startsWith(TEMP_PREFIX)) : []
}

/** Create a SQLite database with a few tables and rows (`posts` has a tenant column). */
export function seedSqlite(path: string, rows = 3): void {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, tenant_id TEXT, user_id INTEGER REFERENCES users(id), title TEXT, body BLOB);
    CREATE TABLE migrations (id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO migrations (name) VALUES ('2026_01_01_000000_create_posts_table');
  `)
  const user = db.prepare('INSERT INTO users (email) VALUES (?)')
  const post = db.prepare('INSERT INTO posts (tenant_id, user_id, title, body) VALUES (?, ?, ?, ?)')
  for (let i = 0; i < rows; i += 1) {
    user.run(`user${i}@example.test`)
    post.run(i % 2 === 0 ? 'tenant-a' : 'tenant-b', i + 1, `Post ${i}`, randomBytes(64))
  }
  db.close()
}

/** Read every row of a table from a SQLite file. */
export function sqliteRows(path: string, table: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all() as Record<string, unknown>[]
  } finally {
    db.close()
  }
}

/** Options for {@link backupApp}. */
export interface BackupAppOptions {
  /** `config/backup.ts` (merged over a test default); `null` for no config file. */
  readonly settings?: Readonly<Record<string, unknown>> | null
  /** Extra or replaced environment values (`undefined` removes one). */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Seed the SQLite database (default `true`). */
  readonly seed?: boolean
  /** `config/filesystems.ts` (default: `local`, `backups` and a public `public` disk). */
  readonly filesystems?: Readonly<Record<string, unknown>>
  /** `config/tenancy.ts`. */
  readonly tenancy?: { readonly enabled: boolean; readonly column?: string }
  /** `config/database.ts`. */
  readonly database?: Readonly<Record<string, unknown>>
  /** Reuse a folder (a second app on the same files, e.g. after a key rotation). */
  readonly basePath?: string
}

/** What {@link backupApp} returns. */
export interface BackupApp {
  readonly app: Application
  readonly basePath: string
  readonly database: string
  readonly tempBase: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly events: { type: string; payload: unknown }[]
  readonly manager: BackupManager
  disk(name?: string): StorageDisk
  /** Run a registered command with a fake CLI context; returns its outcome and output. */
  command(
    name: string,
    input?: {
      readonly args?: Readonly<Record<string, unknown>>
      readonly flags?: Readonly<Record<string, unknown>>
      readonly globals?: Readonly<Record<string, unknown>>
      readonly answers?: readonly string[]
      readonly interactive?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<{ outcome: { data?: unknown; exitCode?: number }; lines: string[] }>
}

/** A real Application with the backup provider, booted (APP_ENV=testing by default). */
export async function backupApp(options: BackupAppOptions = {}): Promise<BackupApp> {
  const basePath = options.basePath ?? tempDir('backup-app-')
  for (const dir of ['storage/framework', 'storage/logs', 'database', 'storage/app/private'])
    mkdirSync(join(basePath, dir), { recursive: true })
  const database = join(basePath, 'database', 'database.sqlite')
  if (options.seed !== false && !existsSync(database)) seedSqlite(database)
  const tempBase = join(basePath, 'tmp')
  mkdirSync(tempBase, { recursive: true })
  const env: Record<string, string | undefined> = {
    APP_ENV: 'testing',
    APP_KEY: newKey(),
    APP_URL: 'http://localhost',
    BACKUP_KEY: newKey(),
    DB_CONNECTION: 'sqlite',
    DB_DATABASE: database,
    ...options.env,
  }
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key]
  const filesystems = options.filesystems ?? {
    default: 'local',
    disks: {
      local: { driver: 'local', root: 'storage/app/private' },
      backups: { driver: 'local', root: 'storage/app/backups' },
      public: {
        driver: 'local',
        root: 'storage/app/public',
        visibility: 'public',
        url: '/storage',
      },
    },
  }
  const settings =
    options.settings === null
      ? null
      : { disk: 'backups', name: 'Shop', tempDirectory: tempBase, ...options.settings }
  const app = Application.configure({ basePath, env: env as Record<string, string> })
    .withConfig({
      app: defineConfig(() => ({
        name: 'shop',
        env: env['APP_ENV'] ?? 'production',
        debug: false,
        url: 'http://localhost',
        key: env['APP_KEY'],
      })),
      filesystems: defineConfig(() => filesystems),
      ...(options.tenancy === undefined ? {} : { tenancy: defineConfig(() => options.tenancy) }),
      ...(options.database === undefined ? {} : { database: defineConfig(() => options.database) }),
      ...(settings === null ? {} : { backup: defineConfig(() => settings) }),
    })
    .withProviders([BackupServiceProvider])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  const events: { type: string; payload: unknown }[] = []
  const bus = app.make(EventBusToken) as unknown as {
    on(type: string, listener: (event: { type: string; payload: unknown }) => void): () => void
  }
  for (const type of [
    'backup.succeeded',
    'backup.failed',
    'backup.cleaned',
    'backup.drill.succeeded',
    'backup.drill.failed',
    'backup.restored',
  ])
    bus.on(type, (event) => events.push({ type: event.type, payload: event.payload }))
  return {
    app,
    basePath,
    database,
    tempBase,
    env,
    logger,
    clock,
    events,
    get manager() {
      return app.make(BackupManagerToken)
    },
    disk: (name = 'backups') => app.make(StorageManagerToken).disk(name),
    async command(name, input = {}) {
      const command = app.commands.find((c) => c.name === name) as AnyCommand | undefined
      if (command === undefined) throw new Error(`no command ${name}`)
      const lines: string[] = []
      const answers = [...(input.answers ?? [])]
      const out = {
        json: false,
        style: {},
        warnings: [],
        line: (text = '') => lines.push(text),
        success: (text: string) => lines.push(`success: ${text}`),
        info: (text: string) => lines.push(`info: ${text}`),
        warn: (text: string) => lines.push(`warn: ${text}`),
        raw: (text: string) => lines.push(text),
        table: (headers: readonly string[], rows: readonly (readonly string[])[]) =>
          lines.push([headers.join(' | '), ...rows.map((row) => row.join(' | '))].join('\n')),
      }
      const outcome = await command.run({
        command: name,
        args: input.args ?? {},
        flags: input.flags ?? {},
        extraFlags: {},
        globals: { dryRun: false, force: false, yes: false, json: false, ...input.globals },
        out,
        prompt: {
          interactive: input.interactive ?? false,
          confirm: async () => false,
          text: async () => answers.shift() ?? '',
          select: async () => '',
        },
        services: { signal: input.signal ?? new AbortController().signal },
      } as never)
      return { outcome: (outcome ?? {}) as { data?: unknown; exitCode?: number }, lines }
    },
  }
}

/** Engines by name, for tests that swap one. */
export type EngineName = DatabaseEngine

type Fx = BackupApp

/** The manager options of a test app (to build a variant manager). */
export function optionsOf(fx: Fx): ConstructorParameters<typeof BackupManager>[0] {
  return {
    settings: fx.manager.settings,
    env: (name) => fx.app.env(name),
    config: (path) =>
      fx.app.configRepository.has(path) ? fx.app.configRepository.get(path) : undefined,
    basePath: fx.basePath,
    // Framework 0.8's StorageManager hands out `Filesystem` views (RFC-0048); `filesystem()`
    // wraps the test's disks the same way.
    storage: () => ({
      names: () => ['local', 'backups'],
      defaultDisk: 'local',
      disk: (name?: string) => filesystem(fx.disk(name ?? 'local')),
      forTenant: () => filesystem(fx.disk('local')),
      extend: () => undefined,
      // Members 0.8 added to StorageManager; the app's real manager answers them.
      set: (disk) => fx.app.make(StorageManagerToken).set(disk),
      build: (config, name) => fx.app.make(StorageManagerToken).build(config, name),
      isPrivate: (name) => fx.app.make(StorageManagerToken).isPrivate(name),
    }),
    logger: fx.logger,
    emit: async (type, payload) => {
      fx.events.push({ type, payload })
    },
    now: () => fx.clock.now(),
    environment: 'testing',
    tenancy: { enabled: false, column: 'tenant_id' },
  }
}

/** A manager over the same app with some engines replaced. */
export function withEngines(
  fx: Fx,
  engines: ConstructorParameters<typeof BackupManager>[0]['engines'],
): BackupManager {
  return new BackupManager({ ...optionsOf(fx), ...(engines === undefined ? {} : { engines }) })
}
