/**
 * `@strutvane/backup/installer`: what `node strut install:backup` (and `node strut add backup`)
 * does to an app. Declared in package.json `strutvane.installer`.
 *
 * Install:
 * 1. writes `config/backup.ts` (never overwriting yours);
 * 2. adds `BACKUP_KEY` (a freshly generated key in `.env`; `.env.example` gets the key name with
 *    an empty value), `BACKUP_PREVIOUS_KEYS`, `BACKUP_DISK` and `BACKUP_ALLOW_RESTORE=false`;
 *    an existing `BACKUP_KEY` is never replaced (that would orphan every archive made with it);
 * 3. lists `BackupServiceProvider` in `bootstrap/providers.ts` and `backup` in `config/index.ts`
 *    (the devkit's `AppPatcher`: a file it doesn't recognise is left alone and the lines to add
 *    are printed).
 *
 * Every step is idempotent and independent of other packages (ECOSYSTEM rule 3).
 *
 * Uninstall removes the provider, the config-index entry and the env keys except `BACKUP_KEY`
 * and `BACKUP_PREVIOUS_KEYS` (removing a key would make every existing archive unreadable), and
 * keeps the config file and the archives.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import { CONFIG_PATH, CONFIG_SOURCE } from './install/stubs.ts'

const REMOVABLE_ENV_KEYS = [
  'BACKUP_DISK',
  'BACKUP_ALLOW_RESTORE',
  'BACKUP_DB_URL',
  'BACKUP_DRILL_DB_URL',
] as const
const PROVIDER = { specifier: '@strutvane/backup/provider', name: 'BackupServiceProvider' }
const CONFIG = { specifier: './backup.ts', name: 'backup' }

/**
 * The installer (see the module docs).
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/shop' })
 */
/**
 * The checklist the installer prints: what must be in place before the first backup, each with
 * the step that provides it (README: Prerequisites).
 */
export const PREREQUISITES: readonly string[] = Object.freeze([
  'Before the first backup:',
  "  1. PostgreSQL or MySQL/MariaDB: install the database client tools, of the server's major version or newer, where node strut runs (pg_dump, pg_restore, psql, createdb, dropdb for PostgreSQL; PostgreSQL 18 needs pg_dump 18). In a create-strutvane Docker app that is the app container, and Debian's own postgresql-client is too old: use the PostgreSQL apt repository (apt.postgresql.org). Check with `pg_dump --version`. SQLite needs nothing.",
  '  2. PostgreSQL with teams (row-level security): create a read-only backup role with BYPASSRLS and set BACKUP_DB_USERNAME / BACKUP_DB_PASSWORD (README: "PostgreSQL with tenancy: a backup role"); otherwise pg_dump refuses the tenant tables.',
  '  3. The scheduled backups use withoutOverlapping(): run `node strut schedule:table` and `node strut migrate` once, or schedule:run stops with schedule_locks_unavailable.',
])

export const installer: DevkitInstaller = {
  name: '@strutvane/backup',
  description: 'Backups: config, a generated BACKUP_KEY and the provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    if (await ctx.fs.exists(CONFIG_PATH)) ctx.log.info(`${CONFIG_PATH} exists; kept as it is.`)
    else await ctx.fs.write(CONFIG_PATH, CONFIG_SOURCE)
    await ctx.env.add('Backups (@strutvane/backup)', [
      {
        key: 'BACKUP_KEY',
        value: `base64:${randomBytes(32).toString('base64')}`,
        comment:
          'Encrypts every backup. Keep a copy away from this server: without it no backup can be restored. Never the same as APP_KEY.',
      },
      {
        key: 'BACKUP_PREVIOUS_KEYS',
        value: '',
        comment: 'Retired backup keys, comma-separated, still accepted for reading older backups',
      },
      {
        key: 'BACKUP_DISK',
        value: 'local',
        comment: 'The private disk backups are written to (config/filesystems.ts)',
      },
      {
        key: 'BACKUP_ALLOW_RESTORE',
        value: 'false',
        comment:
          'Set to true only while restoring in production (backup:restore refuses otherwise)',
      },
      {
        key: 'BACKUP_DB_URL',
        value: '',
        comment:
          'Optional: the role pg_dump/mysqldump connect as (PostgreSQL with tenancy: a role with BYPASSRLS). Empty: DB_MIGRATION_*, else DB_*',
      },
      {
        key: 'BACKUP_DRILL_DB_URL',
        value: '',
        comment:
          'Where restore drills create their throwaway database. Required in production for PostgreSQL/MySQL: a role that can only create databases',
      },
    ])
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info(
      'BACKUP_KEY was generated in .env. Store a copy somewhere safe away from this server now: without it no backup can be restored.',
    )
    // What a new app needs before its first backup (#26): the Docker app of create-strutvane
    // had none of these, and each one failed at the first backup:run or schedule:run.
    for (const line of PREREQUISITES) ctx.log.info(line)
    ctx.log.info(
      'Choose a backup disk on another machine (config/backup.ts disk), then run `node strut backup:run` and `node strut backup:drill`.',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await ctx.app.removeProvider(PROVIDER)
    await ctx.app.removeConfig(CONFIG)
    await ctx.env.remove(REMOVABLE_ENV_KEYS)
    ctx.log.info(
      `Removed ${REMOVABLE_ENV_KEYS.join(', ')} from .env. Kept ${CONFIG_PATH}, BACKUP_KEY, BACKUP_PREVIOUS_KEYS and every archive: without the keys the archives can't be read. Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer
