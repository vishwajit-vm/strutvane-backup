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
  readonly filename?: string
  readonly host?: string
  readonly port?: number
  readonly database?: string
  readonly username?: string
  readonly password?: string
  readonly socket?: string
  readonly sslMode?: string
  /** Path to the CA certificate (`DB_SSL_CA`), for `PGSSLROOTCERT` / `--ssl-ca`. */
  readonly sslCaPath?: string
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
 * parseDatabaseUrl('postgres://u:p@db:5432/shop', 'BACKUP_DB_URL').database // 'shop'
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
  const env: Record<string, string | undefined> = {}
  for (const key of ENV_KEYS) env[key] = source.env(key)
  for (const [key, name] of CONFIG_KEYS) {
    const value = configValue(source, `database.${key}`)
    if (value !== undefined) env[name] = value
  }
  let settings: ReturnType<typeof databaseSettings>
  try {
    settings = databaseSettings(env, source.basePath)
  } catch (error) {
    // The framework's EnvValidationError names keys, never values.
    throw new BackupError(
      'backup_invalid_config',
      `The database settings are invalid: ${error instanceof Error ? error.message : 'unknown problem'}`,
      { cause: error },
    )
  }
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
  let target: DatabaseTarget = {
    engine,
    host: settings.host,
    port: settings.port,
    database: settings.database,
    username: settings.username,
    ...(settings.socket === undefined ? {} : { socket: settings.socket }),
    ...(settings.sslMode === undefined ? {} : { sslMode: settings.sslMode }),
    ...(sslCa === undefined || sslCa === ''
      ? {}
      : { sslCaPath: isAbsolute(sslCa) ? sslCa : resolve(source.basePath, sslCa) }),
  }
  const withUrl = (url: string, variable: string): DatabaseTarget => {
    const parts = parseDatabaseUrl(url, variable)
    return {
      ...target,
      ...(parts.host === '' ? {} : { host: parts.host }),
      ...(parts.port === undefined ? {} : { port: parts.port }),
      ...(parts.database === '' ? {} : { database: parts.database }),
      ...(parts.username === undefined ? {} : { username: parts.username }),
      ...(parts.password === undefined ? {} : { password: parts.password }),
      ...(parts.sslMode === undefined ? {} : { sslMode: parts.sslMode }),
    }
  }
  if (settings.url !== undefined) target = withUrl(settings.url, 'DB_URL')
  else if (settings.password !== undefined) target = { ...target, password: settings.password }
  const backupUrl = source.env('BACKUP_DB_URL')?.trim()
  const backupUser = source.env('BACKUP_DB_USERNAME')?.trim()
  const migration = settings.migration
  if (backupUrl !== undefined && backupUrl !== '') return withUrl(backupUrl, 'BACKUP_DB_URL')
  if (backupUser !== undefined && backupUser !== '') {
    const { password: _ignored, ...rest } = target
    const password = source.env('BACKUP_DB_PASSWORD')
    return { ...rest, username: backupUser, ...(password === undefined ? {} : { password }) }
  }
  if (migration?.url !== undefined) return withUrl(migration.url, 'DB_MIGRATION_URL')
  if (migration?.username !== undefined) {
    const { password: _ignored, ...rest } = target
    return {
      ...rest,
      username: migration.username,
      ...(migration.password === undefined ? {} : { password: migration.password }),
    }
  }
  return target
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
