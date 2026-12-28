/**
 * `config/backup.ts` (RFC §3): which data, which disk, retention, schedule, limits.
 *
 * Every key is checked once, at boot. An unknown key or a wrong type is an error naming the
 * setting: a typo in a backup setting (`retension`, `dialy`) would otherwise quietly mean "no
 * retention" or "keep nothing", and nobody finds out until the day a backup is needed.
 *
 * Secrets are **not** settings: `BACKUP_KEY` and database passwords are read with `app.env()`
 * when a command runs, so they never sit in the config tree (which `config:cache` writes to disk).
 *
 * @module
 */
import { parseCron } from '@strutvane/framework/schedule'
import { BackupError } from './errors.ts'
import { isDiskName, isSafeStorageKey } from './manifest.ts'

/** The key `config/backup.ts` is read under. */
export const CONFIG_KEY = 'backup'

/**
 * Archives to keep (RFC §7, restic's `--keep-daily/weekly/monthly`).
 *
 * @example
 * const retention: RetentionSettings = { daily: 7, weekly: 4, monthly: 6 }
 */
export interface RetentionSettings {
  readonly daily: number
  readonly weekly: number
  readonly monthly: number
}

/**
 * When the scheduled tasks run (five-field cron), or `false` for not at all.
 *
 * @example
 * const schedule: ScheduleSettings = { run: '30 1 * * *', clean: '30 2 * * *', drill: false }
 */
export interface ScheduleSettings {
  readonly run: string | false
  readonly clean: string | false
  readonly drill: string | false
}

/**
 * The resolved settings.
 *
 * @example
 * resolveSettings({ disk: 'backups' }).retention.daily // 7
 */
export interface BackupSettings {
  readonly enabled: boolean
  /** The folder name under `path` (a slug of `name`). */
  readonly name: string
  readonly disk: string
  /** Key prefix on the disk (no leading or trailing `/`). */
  readonly path: string
  readonly database: boolean
  /** Disk → key prefixes (`''` = the whole disk). */
  readonly storage: Readonly<Record<string, readonly string[]>>
  readonly retention: RetentionSettings
  readonly schedule: ScheduleSettings
  readonly timeoutMinutes: number
  readonly monitor: { readonly maxAgeHours: number; readonly maxDrillAgeDays: number }
  /** Tool overrides: name → program and leading arguments. */
  readonly tools: Readonly<Record<string, readonly string[]>>
  readonly limits: { readonly maxBytes: number; readonly maxEntries: number }
  /** Where private temp folders are made (default: the OS temp folder). */
  readonly tempDirectory: string | undefined
}

/** The tools a `tools` override may name. */
export const TOOL_NAMES: readonly string[] = [
  'pg_dump',
  'pg_restore',
  'psql',
  'createdb',
  'dropdb',
  'mysqldump',
  'mariadb-dump',
  'mysql',
  'mariadb',
]

const DEFAULTS = {
  enabled: true,
  name: 'strutvane',
  disk: 'local',
  path: 'backups',
  database: true,
  retention: { daily: 7, weekly: 4, monthly: 6 },
  schedule: { run: '30 1 * * *', clean: '30 2 * * *', drill: '30 3 * * 0' },
  timeoutMinutes: 60,
  monitor: { maxAgeHours: 26, maxDrillAgeDays: 8 },
  limits: { maxBytes: 100 * 1024 ** 3, maxEntries: 1_000_000 },
} as const

function fail(setting: string, detail: string): BackupError {
  return new BackupError('backup_invalid_config', `config/backup.ts ${setting} ${detail}.`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function only(value: Record<string, unknown>, setting: string, keys: readonly string[]): void {
  for (const key of Object.keys(value))
    if (!keys.includes(key))
      throw fail(
        setting === '' ? key : `${setting}.${key}`,
        `is not a setting (known: ${keys.join(', ')})`,
      )
}

function integer(
  value: unknown,
  setting: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw fail(setting, `must be a whole number from ${min} to ${max}`)
  return value
}

function boolean(value: unknown, setting: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw fail(setting, 'must be true or false')
  return value
}

/**
 * A folder-safe slug of the app name (`My Shop!` → `my-shop`).
 *
 * @example
 * slug('Acme Billing') // 'acme-billing'
 */
export function slug(name: string): string {
  const out = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '')
  return out === '' ? 'app' : out
}

function cron(value: unknown, setting: string, fallback: string): string | false {
  if (value === undefined) return fallback
  if (value === false) return false
  if (typeof value !== 'string') throw fail(setting, 'must be a cron expression or false')
  try {
    parseCron(value)
  } catch {
    throw fail(
      setting,
      `is not a valid five-field cron expression (${JSON.stringify(value.slice(0, 40))})`,
    )
  }
  return value
}

/**
 * Validate `config/backup.ts` (undefined: every default).
 *
 * @example
 * const settings = resolveSettings(app.config('backup'))
 */
export function resolveSettings(input: unknown): BackupSettings {
  const raw = input === undefined || input === null ? {} : input
  if (!isRecord(raw)) throw fail('', 'must export an object')
  only(raw, '', [
    'enabled',
    'name',
    'disk',
    'path',
    'database',
    'storage',
    'retention',
    'schedule',
    'timeoutMinutes',
    'monitor',
    'tools',
    'limits',
    'tempDirectory',
  ])
  const name = raw['name'] ?? DEFAULTS.name
  if (typeof name !== 'string' || name.trim() === '')
    throw fail('name', 'must be a non-empty string')
  const disk = raw['disk'] ?? DEFAULTS.disk
  if (typeof disk !== 'string' || !isDiskName(disk)) throw fail('disk', 'must be a disk name')
  const path = raw['path'] ?? DEFAULTS.path
  if (typeof path !== 'string' || !isSafeStorageKey(path))
    throw fail(
      'path',
      'must be a storage key such as "backups" (lowercase, no leading or trailing /)',
    )

  const storageRaw = raw['storage'] ?? {}
  if (!isRecord(storageRaw)) throw fail('storage', 'must map disk names to lists of key prefixes')
  const storage: Record<string, readonly string[]> = {}
  for (const [diskName, prefixes] of Object.entries(storageRaw)) {
    if (!isDiskName(diskName)) throw fail(`storage.${diskName}`, 'is not a disk name')
    if (!Array.isArray(prefixes) || !prefixes.every((p) => typeof p === 'string'))
      throw fail(`storage.${diskName}`, 'must be a list of key prefixes')
    for (const prefix of prefixes as string[]) {
      const bare = prefix.replace(/\/+$/, '')
      if (bare !== '' && !isSafeStorageKey(bare))
        throw fail(
          `storage.${diskName}`,
          `has a prefix that is not a storage key: ${JSON.stringify(prefix.slice(0, 80))}`,
        )
      // A prefix around the backup folder is fine (listing skips the folder, or each backup
      // would hold the last one); a prefix inside it would back up nothing but backups.
      if (diskName === disk && (bare === path || bare.startsWith(`${path}/`)))
        throw fail(`storage.${diskName}`, `points into the backup folder "${path}"`)
    }
    storage[diskName] = (prefixes as string[]).map((p) => p.replace(/\/+$/, ''))
  }

  const retentionRaw = raw['retention'] ?? {}
  if (!isRecord(retentionRaw)) throw fail('retention', 'must be an object')
  only(retentionRaw, 'retention', ['daily', 'weekly', 'monthly'])
  const retention: RetentionSettings = {
    daily: integer(retentionRaw['daily'], 'retention.daily', DEFAULTS.retention.daily, 0, 10_000),
    weekly: integer(
      retentionRaw['weekly'],
      'retention.weekly',
      DEFAULTS.retention.weekly,
      0,
      10_000,
    ),
    monthly: integer(
      retentionRaw['monthly'],
      'retention.monthly',
      DEFAULTS.retention.monthly,
      0,
      10_000,
    ),
  }

  const scheduleRaw = raw['schedule'] ?? {}
  if (scheduleRaw !== false && !isRecord(scheduleRaw))
    throw fail('schedule', 'must be an object or false')
  const scheduleObject: Record<string, unknown> =
    scheduleRaw === false ? { run: false, clean: false, drill: false } : scheduleRaw
  only(scheduleObject, 'schedule', ['run', 'clean', 'drill'])
  const schedule: ScheduleSettings = {
    run: cron(scheduleObject['run'], 'schedule.run', DEFAULTS.schedule.run),
    clean: cron(scheduleObject['clean'], 'schedule.clean', DEFAULTS.schedule.clean),
    drill: cron(scheduleObject['drill'], 'schedule.drill', DEFAULTS.schedule.drill),
  }

  const monitorRaw = raw['monitor'] ?? {}
  if (!isRecord(monitorRaw)) throw fail('monitor', 'must be an object')
  only(monitorRaw, 'monitor', ['maxAgeHours', 'maxDrillAgeDays'])

  const toolsRaw = raw['tools'] ?? {}
  if (!isRecord(toolsRaw)) throw fail('tools', 'must map tool names to [program, ...arguments]')
  const tools: Record<string, readonly string[]> = {}
  for (const [tool, argv] of Object.entries(toolsRaw)) {
    if (!TOOL_NAMES.includes(tool))
      throw fail(`tools.${tool}`, `is not a tool (known: ${TOOL_NAMES.join(', ')})`)
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      !argv.every((a) => typeof a === 'string' && a !== '' && !a.includes('\0'))
    )
      throw fail(
        `tools.${tool}`,
        'must be a non-empty array: [program, ...arguments] (no shell string)',
      )
    tools[tool] = [...(argv as string[])]
  }

  const limitsRaw = raw['limits'] ?? {}
  if (!isRecord(limitsRaw)) throw fail('limits', 'must be an object')
  only(limitsRaw, 'limits', ['maxBytes', 'maxEntries'])
  const tempDirectory = raw['tempDirectory']
  if (tempDirectory !== undefined && (typeof tempDirectory !== 'string' || tempDirectory === ''))
    throw fail('tempDirectory', 'must be a folder path')

  return {
    enabled: boolean(raw['enabled'], 'enabled', DEFAULTS.enabled),
    name: slug(name),
    disk,
    path,
    database: boolean(raw['database'], 'database', DEFAULTS.database),
    storage,
    retention,
    schedule,
    timeoutMinutes: integer(
      raw['timeoutMinutes'],
      'timeoutMinutes',
      DEFAULTS.timeoutMinutes,
      1,
      7 * 24 * 60,
    ),
    monitor: {
      maxAgeHours: integer(
        monitorRaw['maxAgeHours'],
        'monitor.maxAgeHours',
        DEFAULTS.monitor.maxAgeHours,
        1,
        24 * 366,
      ),
      maxDrillAgeDays: integer(
        monitorRaw['maxDrillAgeDays'],
        'monitor.maxDrillAgeDays',
        DEFAULTS.monitor.maxDrillAgeDays,
        0,
        366,
      ),
    },
    tools,
    limits: {
      maxBytes: integer(
        limitsRaw['maxBytes'],
        'limits.maxBytes',
        DEFAULTS.limits.maxBytes,
        1024,
        Number.MAX_SAFE_INTEGER,
      ),
      maxEntries: integer(
        limitsRaw['maxEntries'],
        'limits.maxEntries',
        DEFAULTS.limits.maxEntries,
        1,
        100_000_000,
      ),
    },
    tempDirectory: tempDirectory as string | undefined,
  }
}
