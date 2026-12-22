/**
 * Which database to back up, and with which credentials (RFC §4, §9).
 *
 * The app's own rules decide the database: `config/database.ts` (`default`, `host`, `port`,
 * `database`, `username`, `socket`, `sslmode`, `ssl_ca`) over the `DB_*` keys, read through the
 * framework's `databaseSettings()` so its TLS rules apply here too. Framework gap (RFC §13.1): the
 * mapping of config keys over `DB_*` is internal in 0.4.2, so it is repeated below.
 *
 * Credentials, in order: `BACKUP_DB_URL`, or `BACKUP_DB_USERNAME` + `BACKUP_DB_PASSWORD` (a
 * dedicated backup role, e.g. with `BYPASSRLS` on PostgreSQL with tenancy); else the migration
 * owner (`DB_MIGRATION_URL`, `DB_MIGRATION_USERNAME`/`_PASSWORD`); else the runtime `DB_*`.
 *
 * TLS: `BACKUP_DB_URL` and `BACKUP_DRILL_DB_URL` go through the framework's own rules too, under
 * their own prefixes (`BACKUP_DB_SSLMODE`, `BACKUP_DB_SSL_CA`, `BACKUP_DB_UNSAFE_NO_TLS`, and the
 * same with `BACKUP_DRILL_DB_`; unset, they inherit the `DB_*` value, like `DB_MIGRATION_URL`). So
 * a remote server in production gets `verify-full` and plaintext is refused unless accepted.
 *
 * A {@link DatabaseTarget} holds a password: never log it; `describeTarget()` is the safe form.
 *
 * @module
 */
import { isAbsolute, resolve } from 'node:path'
import { databaseSettings } from '@strutvane/framework/database'
import { BackupError } from '../errors.ts'
import type { DatabaseEngine } from '../manifest.ts'

/**
 * Where a database is and how to sign in to it.
 *
 * @example
 * const target: DatabaseTarget = { engine: 'pgsql', host: 'db', port: 5432, database: 'shop', username: 'backup', password: '…' }
 */
export interface DatabaseTarget {
  readonly engine: DatabaseEngine
  /** SQLite: the absolute file path. */
  readonly filename?: string | undefined
  readonly host?: string | undefined
  readonly port?: number | undefined
  readonly database?: string | undefined
  readonly username?: string | undefined
  readonly password?: string | undefined
  readonly socket?: string | undefined
  readonly sslMode?: string | undefined
  /** Path to the CA certificate (`DB_SSL_CA`), for `PGSSLROOTCERT` / `--ssl-ca`. */
  readonly sslCaPath?: string | undefined
}

/** What {@link resolveTarget} reads from the app. */
export interface TargetSource {
  readonly basePath: string
  env(name: string): string | undefined
  config(path: string): unknown
}

const CONFIG_KEYS: readonly (readonly [string, string])[] = [
  ['default', 'DB_CONNECTION'],
  ['url', 'DB_URL'],
  ['host', 'DB_HOST'],
  ['port', 'DB_PORT'],
  ['database', 'DB_DATABASE'],
  ['username', 'DB_USERNAME'],
  ['socket', 'DB_SOCKET'],
  ['sslmode', 'DB_SSLMODE'],
  ['ssl_ca', 'DB_SSL_CA'],
]

const ENV_KEYS = [
  'APP_ENV',
  'DB_CONNECTION',
  'DB_URL',
  'DB_HOST',
  'DB_PORT',
  'DB_DATABASE',
  'DB_USERNAME',
  'DB_PASSWORD',
  'DB_SOCKET',
  'DB_SSLMODE',
  'DB_SSL_CA',
  'DB_MIGRATION_URL',
  'DB_MIGRATION_USERNAME',
  'DB_MIGRATION_PASSWORD',
  'DB_UNSAFE_NO_TLS',
  'DB_UNSAFE_PRIVILEGED_ROLE',
] as const

/**
 * Refuse a database name a tool would read as something else: a leading `-` (an option to the
 * MySQL tools, which take the name as a plain argument), or a libpq connection string (`=`, a
 * `postgres://` prefix) that would override the host and credentials chosen here.
 */
function checkDatabaseName(name: string | undefined, variable: string): void {
  if (name === undefined) return
  if (
    name.startsWith('-') ||
    name.includes('=') ||
    /^postgres(ql)?:\/\//i.test(name) ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
    /[\u0000-\u001f]/.test(name)
  )
    throw new BackupError(
      'backup_invalid_config',
      `${variable} names a database the dump tools would misread (a leading "-", "=", a URL or a control character).`,
    )
}

function configValue(source: TargetSource, path: string): string | undefined {
  let value: unknown
  try {
    value = source.config(path)
  } catch {
    return undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * The parts of a database URL, the password included (kept out of every message).
 *
 * @example
 * parseDatabaseUrl('postgres://u:p@db:5432/shop', 'BACKUP_DB_URL').database // 'shop' // trufflehog:ignore
 */
export function parseDatabaseUrl(
  url: string,
  variable: string,
): {
  readonly engine: DatabaseEngine | undefined
  readonly host: string
  readonly port: number | undefined
  readonly database: string
  readonly username: string | undefined
  readonly password: string | undefined
  readonly sslMode: string | undefined
} {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new BackupError('backup_invalid_config', `${variable} is not a valid URL.`)
  }
  const schemes: Readonly<Record<string, DatabaseEngine>> = {
    'postgres:': 'pgsql',
    'postgresql:': 'pgsql',
    'mysql:': 'mysql',
    'mariadb:': 'mariadb',
  }
  const port = parsed.port === '' ? undefined : Number(parsed.port)
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  return {
    engine: schemes[parsed.protocol],
    host: decodeURIComponent(parsed.hostname.replace(/^\[|\]$/g, '')),
    port,
    database,
    username: parsed.username === '' ? undefined : decodeURIComponent(parsed.username),
    password: parsed.password === '' ? undefined : decodeURIComponent(parsed.password),
    sslMode: parsed.searchParams.get('sslmode') ?? undefined,
  }
}

/**
 * The database the app uses, with the backup credentials (see the module docs).
 *
 * Failures: `backup_invalid_config` (a bad `DB_*` value, named by the framework's checks),
 * `backup_database_unsupported` (an in-memory SQLite database).
 *
 * @example
 * const target = resolveTarget({ basePath: app.basePath, env: (n) => app.env(n), config: (p) => app.config(p) })
 */
export function resolveTarget(source: TargetSource): DatabaseTarget {
  const env = mergedEnv(source)
  const settings = checked(() => databaseSettings(env, source.basePath))
  const engine = settings.connection as DatabaseEngine
  if (engine === 'sqlite') {
    const filename = settings.filename
    if (filename === undefined || filename === ':memory:' || filename === '')
      throw new BackupError(
        'backup_database_unsupported',
        'The database is an in-memory SQLite database: there is nothing on disk to back up.',
      )
    return { engine, filename }
  }
  const sslCa = env['DB_SSL_CA']
  checkDatabaseName(settings.database, 'DB_DATABASE')
  const target: DatabaseTarget = {
    engine,
    host: settings.host,
    port: settings.port,
    database: settings.database,
    username: settings.username,
    password: settings.password,
    socket: settings.socket,
    sslMode: settings.sslMode,
    sslCaPath: caPath(sslCa, source.basePath),
  }
  // The framework strips TLS parameters from DB_URL and DB_MIGRATION_URL and returns the mode it
  // decided for each one's own host: that mode is the one used.
  const runtime =
    settings.url === undefined ? target : withUrl(target, settings.url, 'DB_URL', settings.sslMode)
  const backupUrl = source.env('BACKUP_DB_URL')?.trim()
  const backupUser = source.env('BACKUP_DB_USERNAME')?.trim()
  const migration = settings.migration
  if (backupUrl)
    return appTarget(
      prefixedUrl(source, env, 'BACKUP_DB_', backupUrl, engine, runtime, { keepBase: true }),
    )
  // A different user never inherits the runtime user's password.
  if (backupUser)
    return appTarget({
      ...runtime,
      username: backupUser,
      password: source.env('BACKUP_DB_PASSWORD'),
    })
  if (migration?.url !== undefined)
    return appTarget(withUrl(runtime, migration.url, 'DB_MIGRATION_URL', migration.sslMode))
  if (migration?.username !== undefined)
    return appTarget({ ...runtime, username: migration.username, password: migration.password })
  return appTarget(runtime)
}

/**
 * The app's database must not look like a drill database: the drill role checks treat every
 * `strutvane_drill_*` database as throwaway, and drills drop databases of that name.
 */
function appTarget(target: DatabaseTarget): DatabaseTarget {
  if (target.database !== undefined && /^strutvane_drill_/i.test(target.database))
    throw new BackupError(
      'backup_invalid_config',
      `The app's database "${target.database}" starts with strutvane_drill_, the prefix reserved for throwaway drill databases. Rename the database.`,
    )
  return target
}

/**
 * The server a drill restores into (`BACKUP_DRILL_DB_URL`), or `undefined` for the app's own
 * server. Nothing of the app's connection carries over but the engine: the drill connection has
 * its own host, user and TLS (`BACKUP_DRILL_DB_SSLMODE`…, inheriting `DB_*` when unset).
 *
 * @example
 * const drill = resolveDrillTarget(source, target)
 */
export function resolveDrillTarget(
  source: TargetSource,
  base: DatabaseTarget,
): DatabaseTarget | undefined {
  const url = source.env('BACKUP_DRILL_DB_URL')?.trim()
  if (url === undefined || url === '' || base.engine === 'sqlite') return undefined
  return prefixedUrl(source, mergedEnv(source), 'BACKUP_DRILL_DB_', url, base.engine, base, {
    keepBase: false,
  })
}

/** The `DB_*` values the app would use: `config/database.ts` keys over the environment. */
function mergedEnv(source: TargetSource): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const key of ENV_KEYS) env[key] = source.env(key)
  for (const [key, name] of CONFIG_KEYS) {
    const value = configValue(source, `database.${key}`)
    if (value !== undefined) env[name] = value
  }
  return env
}

function checked<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    // The framework's EnvValidationError names keys, never values.
    throw new BackupError(
      'backup_invalid_config',
      `The database settings are invalid: ${error instanceof Error ? error.message : 'unknown problem'}`,
      { cause: error },
    )
  }
}

function caPath(value: string | undefined, basePath: string): string | undefined {
  if (value === undefined || value === '') return undefined
  return isAbsolute(value) ? value : resolve(basePath, value)
}

/**
 * A URL's parts win over the discrete settings; what it leaves out keeps the base value, except the
 * socket (dropped when the URL names a host) and the password (kept only for the same user).
 */
function withUrl(
  base: DatabaseTarget,
  url: string,
  variable: string,
  sslMode: string | undefined,
): DatabaseTarget {
  const parts = parseDatabaseUrl(url, variable)
  const database = parts.database || base.database
  checkDatabaseName(database, variable)
  const username = parts.username ?? base.username
  // A URL that names a host goes there: the base's socket would win over the host in the tools'
  // settings, so TLS would be judged for one place while the connection went to another.
  const { socket, ...rest } = base
  return {
    ...rest,
    ...(parts.host ? {} : { socket }),
    host: parts.host || base.host,
    port: parts.port ?? base.port,
    database,
    username,
    // Another user's password is never sent along: only the same user keeps the base password.
    password: parts.password ?? (username === base.username ? base.password : undefined),
    sslMode,
  }
}

/**
 * A connection URL of this package's own (`BACKUP_DB_URL`, `BACKUP_DRILL_DB_URL`), checked by the
 * framework's `databaseSettings()` under `prefix`, so the TLS rules for the URL's own host apply.
 * With `keepBase`, what the URL leaves out keeps the app's value (same server, other user);
 * without, the URL alone says where to go (another server).
 */
function prefixedUrl(
  source: TargetSource,
  env: Readonly<Record<string, string | undefined>>,
  prefix: 'BACKUP_DB_' | 'BACKUP_DRILL_DB_',
  url: string,
  engine: DatabaseEngine,
  base: DatabaseTarget,
  options: { readonly keepBase: boolean },
): DatabaseTarget {
  const own = (name: string): string | undefined => {
    const value = source.env(`${prefix}${name}`)?.trim()
    return value === undefined || value === '' ? undefined : value
  }
  let urlHasTls = false
  try {
    urlHasTls = [...new URL(url).searchParams.keys()].some((k) => k.toLowerCase().startsWith('ssl'))
  } catch {
    // parseDatabaseUrl below names the bad variable.
  }
  const variable = `${prefix}URL`
  const parts = parseDatabaseUrl(url, variable)
  // The TLS rules decide by the URL's host: one without a host must not borrow the app's
  // (possibly remote) host while being judged as local.
  if (parts.host === '')
    throw new BackupError('backup_invalid_config', `${variable} must name the server's host.`)
  const sslCa = own('SSL_CA') ?? env['DB_SSL_CA']
  const synthetic: Record<string, string | undefined> = {
    APP_ENV: env['APP_ENV'],
    DB_CONNECTION: engine,
    [`${prefix}URL`]: url,
    [`${prefix}SSLMODE`]: own('SSLMODE') ?? (urlHasTls ? undefined : env['DB_SSLMODE']),
    [`${prefix}SSL_CA`]: sslCa,
    [`${prefix}UNSAFE_NO_TLS`]: own('UNSAFE_NO_TLS') ?? env['DB_UNSAFE_NO_TLS'],
  }
  const settings = checked(() =>
    databaseSettings(synthetic, source.basePath, { prefix, driverKey: 'DB_CONNECTION' }),
  )
  if (options.keepBase)
    return {
      ...withUrl(base, url, variable, settings.sslMode),
      sslCaPath: caPath(sslCa, source.basePath),
    }
  const database = parts.database || undefined
  checkDatabaseName(database, variable)
  return {
    engine: base.engine,
    host: parts.host,
    port: parts.port,
    database,
    username: parts.username,
    password: parts.password,
    sslMode: settings.sslMode,
    sslCaPath: caPath(sslCa, source.basePath),
  }
}

/**
 * A target without secrets, for messages and logs.
 *
 * @example
 * describeTarget(target) // 'pgsql shop on db:5432 as backup'
 */
export function describeTarget(target: DatabaseTarget): string {
  if (target.engine === 'sqlite') return 'sqlite file'
  const where = target.socket ?? `${target.host ?? 'localhost'}:${target.port ?? ''}`
  return `${target.engine} ${target.database ?? ''} on ${where} as ${target.username ?? '(default)'}`
}
