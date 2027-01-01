/**
 * The file `node strut install:backup` writes into an app: `config/backup.ts`. The app owns it
 * afterwards (the Laravel way).
 *
 * @module
 */

/** Where the installer writes the config file, relative to the app root. */
export const CONFIG_PATH = 'config/backup.ts'

/**
 * The config file's source: plain data read from `.env`, so it can be cached with
 * `node strut config:cache`. Secrets (BACKUP_KEY, database passwords) are never in it.
 *
 * @example
 * await fs.write(CONFIG_PATH, CONFIG_SOURCE)
 */
export const CONFIG_SOURCE: string = `// Backups (@strutvane/backup): the database and chosen storage paths, encrypted with BACKUP_KEY.
// Keep a copy of BACKUP_KEY away from this server (a password manager or a vault): without it no
// backup can be restored, and a lost server usually means a lost .env.
//
//   node strut backup:run       make a backup now (scheduled daily below)
//   node strut backup:drill     prove the newest backup restores (scheduled weekly below)
//   node strut backup:monitor   exit 3 when backups are old or failing (for your monitoring)
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  enabled: true,
  /** The folder name under path/ on the disk (a slug of it). */
  name: env.string('APP_NAME', 'strutvane'),
  /** A private disk from config/filesystems.ts (a public disk stops the boot). Prefer a disk on
   *  another machine (a cloud disk through @strutvane/storage): a backup on the same server is
   *  lost with it. */
  disk: env.string('BACKUP_DISK', 'local'),
  path: 'backups',
  /** The default database connection (SQLite, PostgreSQL, MySQL or MariaDB). */
  database: true,
  /** Storage to include: disk name → key prefixes ('' = the whole disk). The backup folder is
   *  always left out. For example: { local: ['invoices', 'avatars'] } */
  storage: {},
  /** Keep the newest backup of each of the last N days, ISO weeks and months (the newest backup
   *  is always kept). */
  retention: { daily: 7, weekly: 4, monthly: 6 },
  /** Five-field cron expressions in the app's schedule time zone, or false. */
  schedule: { run: '30 1 * * *', clean: '30 2 * * *', drill: '30 3 * * 0' },
  timeoutMinutes: 60,
  /** backup:monitor fails when the newest backup is older than maxAgeHours, or no drill passed
   *  within maxDrillAgeDays (0 = don't check drills). */
  monitor: { maxAgeHours: 26, maxDrillAgeDays: 8 },
  /** Dump tools that are not on PATH: { pg_dump: ['/usr/lib/postgresql/18/bin/pg_dump'] } */
  tools: {},
}))
`
