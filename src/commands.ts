/**
 * The `backup:*` console commands (RFC §2). They are thin: parse flags, call the
 * {@link BackupManager} inside the app (`run`, so facades and the ORM work), print through the
 * framework's console output (never `console.*`), and return the result as the `--json` data.
 *
 * Exit codes: a failure throws a `BackupError` (the CLI prints its message and hint); a drill
 * with a failed check and an unhealthy monitor return exit code 3 (validation), so a cron job or
 * CI step can branch on them.
 *
 * @module
 */
import type { AnyCommand, CommandContext } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import { BackupError } from './errors.ts'
import type { BackupManager } from './manager.ts'

/** How the commands reach the manager and the app's scope. */
export interface CommandDeps {
  readonly manager: () => BackupManager
  readonly run: <T>(work: () => Promise<T>) => Promise<T>
}

function onlyFlag(value: unknown): 'database' | 'storage' | undefined {
  if (value === undefined) return undefined
  if (value === 'database' || value === 'storage') return value
  throw new BackupError('backup_invalid_config', '--only must be database or storage.')
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit]}`
}

function signalOf(ctx: CommandContext): AbortSignal | undefined {
  return (ctx.services as { readonly signal?: AbortSignal } | undefined)?.signal
}

/**
 * Every `backup:*` command.
 *
 * @example
 * for (const command of backupCommands({ manager: () => manager, run: (work) => app.run(work) })) app.addCommand(command)
 */
export function backupCommands(deps: CommandDeps): AnyCommand[] {
  const { manager, run } = deps
  return [
    defineCommand({
      name: 'backup:run',
      description: 'Back up the database and storage into an encrypted archive',
      details:
        'Writes <path>/<name>/<environment>/<id>.svbak on the backup disk (config/backup.ts), where <environment> is APP_ENV (production when unset), encrypted with BACKUP_KEY. Scheduled daily by default.',
      flags: {
        only: {
          type: 'string',
          choices: ['database', 'storage'],
          description: 'Back up only one part',
        },
      },
      examples: ['node strut backup:run', 'node strut backup:run --only=database'],
      async run(ctx) {
        const only = onlyFlag(ctx.flags.only)
        const signal = signalOf(ctx)
        const result = await run(() => manager().run({ only, signal }))
        ctx.out.success(
          `Backup ${result.archive.id} stored (${bytes(result.archive.size)}, ${result.manifest.entries.length} entr${result.manifest.entries.length === 1 ? 'y' : 'ies'}).`,
        )
        return {
          data: {
            id: result.archive.id,
            key: result.archive.key,
            bytes: result.archive.size,
            entries: result.manifest.entries.length,
            durationMs: result.durationMs,
          },
        }
      },
    }),
    defineCommand({
      name: 'backup:list',
      description: 'List this app’s backups, newest first',
      examples: ['node strut backup:list'],
      async run(ctx) {
        const archives = await run(() => manager().list())
        if (archives.length === 0) ctx.out.info('There is no backup yet.')
        else
          ctx.out.table(
            ['Id', 'Created (UTC)', 'Size'],
            archives.map((a) => [
              a.id,
              a.createdAt.toISOString().slice(0, 19).replace('T', ' '),
              bytes(a.size),
            ]),
          )
        return {
          data: archives.map((a) => ({
            id: a.id,
            createdAt: a.createdAt.toISOString(),
            bytes: a.size,
          })),
        }
      },
    }),
    defineCommand({
      name: 'backup:verify',
      description: 'Decrypt and check a backup without restoring it',
      details:
        'Checks every authentication tag and every entry checksum. Default: the newest backup.',
      args: { id: { description: 'The archive id (backup:list)' } },
      examples: [
        'node strut backup:verify',
        'node strut backup:verify 2026-12-13-013000-1f2e3d4c5b6a7980-0123456789abcdef',
      ],
      async run(ctx) {
        const signal = signalOf(ctx)
        const { archive, manifest, keyId } = await run(() =>
          manager().verify(ctx.args.id, { signal }),
        )
        ctx.out.success(
          `Backup ${archive.id} is intact: ${manifest.entries.length} entr${manifest.entries.length === 1 ? 'y' : 'ies'}, key ${keyId}.`,
        )
        return {
          data: {
            id: archive.id,
            keyId,
            entries: manifest.entries.length,
            database: manifest.database?.engine ?? null,
            createdAt: manifest.createdAt,
            versions: manifest.versions,
          },
        }
      },
    }),
    defineCommand({
      name: 'backup:clean',
      description: 'Delete backups the retention policy no longer keeps',
      details:
        'Keeps the newest backup of each of the last retention.daily days, retention.weekly weeks and retention.monthly months; never the newest backup. --dry-run lists what would go.',
      examples: ['node strut backup:clean', 'node strut backup:clean --dry-run'],
      // It honours --dry-run, so it says so: framework 0.6.2+ refuses --dry-run for commands
      // that don't declare it (dry_run_unsupported). Older frameworks ignore the field.
      supportsDryRun: true,
      async run(ctx) {
        const dryRun = ctx.globals.dryRun
        const { deleted, kept, ignored } = await run(() => manager().clean({ dryRun }))
        if (deleted.length === 0) ctx.out.info('Nothing to delete.')
        else
          for (const archive of deleted)
            ctx.out.line(`${dryRun ? 'Would delete' : 'Deleted'} ${archive.id}`)
        for (const archive of ignored)
          ctx.out.warn(
            `Ignored ${archive.id}: not a readable archive of this app (left in place; check who wrote it).`,
          )
        ctx.out.success(`${kept.length} backup(s) kept.`)
        return {
          data: {
            deleted: deleted.map((a) => a.id),
            kept: kept.length,
            ignored: ignored.map((a) => a.id),
            dryRun,
          },
        }
      },
    }),
    defineCommand({
      name: 'backup:drill',
      description: 'Restore a backup into a throwaway target and check it',
      details:
        'Never touches the app database: SQLite is restored into a temp file, PostgreSQL and MySQL into a temporary strutvane_drill_* database that is dropped afterwards. Exit code 3 when a check fails.',
      args: { id: { description: 'The archive id (default: the newest)' } },
      examples: ['node strut backup:drill'],
      async run(ctx) {
        const signal = signalOf(ctx)
        const result = await run(() => manager().drill(ctx.args.id, { signal }))
        ctx.out.table(
          ['Check', 'Result', 'Detail'],
          result.checks.map((c) => [c.name, c.ok ? 'ok' : 'FAILED', c.detail]),
        )
        if (result.ok) ctx.out.success(`Restore drill of ${result.archive.id} passed.`)
        else
          ctx.out.warn(`Restore drill of ${result.archive.id} FAILED: do not rely on this backup.`)
        const data = { id: result.archive.id, ok: result.ok, checks: result.checks }
        return result.ok ? { data } : { data, exitCode: 3 }
      },
    }),
    defineCommand({
      name: 'backup:restore',
      description: 'Restore a backup over the app’s data (every tenant)',
      details:
        'Needs --force and the phrase "restore <id>" (typed at the prompt, or --confirm). In production BACKUP_ALLOW_RESTORE=true must be set too. The whole archive is verified before anything is replaced.',
      destructive: true,
      args: { id: { description: 'The archive id (backup:list)', required: true } },
      flags: {
        confirm: { type: 'string', description: 'The phrase "restore <id>", for scripts' },
        only: {
          type: 'string',
          choices: ['database', 'storage'],
          description: 'Restore only one part',
        },
      },
      examples: [
        'node strut backup:restore 2026-12-13-013000-1f2e3d4c5b6a7980-0123456789abcdef --force',
      ],
      async run(ctx) {
        const id = ctx.args.id
        const only = onlyFlag(ctx.flags.only)
        const force = ctx.globals.force
        let confirmation = ctx.flags.confirm
        // Check the environment and --force before asking anything.
        manager().assertRestoreAllowed(id, { force, confirmation: `restore ${id}` })
        if (confirmation === undefined && ctx.prompt.interactive) {
          ctx.out.warn(`This replaces the app's data (every tenant) with backup ${id}.`)
          confirmation = await ctx.prompt.text(`Type "restore ${id}" to continue`)
        }
        const signal = signalOf(ctx)
        const result = await run(() =>
          manager().restore(id, {
            force,
            confirmation,
            only,
            signal,
          }),
        )
        ctx.out.success(
          `Restored ${result.archive.id}: ${result.database ?? 'database skipped'}; ${result.files} file(s).`,
        )
        return { data: { id: result.archive.id, database: result.database, files: result.files } }
      },
    }),
    defineCommand({
      name: 'backup:extract',
      description: 'Decrypt a backup into a new folder (manual recovery)',
      details:
        'The folder must not exist yet (an existing folder is refused, even an empty one); it is created private. Files keep their archive paths (database/…, storage/<disk>/…). The output is unencrypted: delete it when done.',
      args: { id: { description: 'The archive id (backup:list)', required: true } },
      flags: { to: { type: 'string', description: 'The folder to create', valueName: '<folder>' } },
      examples: [
        'node strut backup:extract 2026-12-13-013000-1f2e3d4c5b6a7980-0123456789abcdef --to=storage/recovery',
      ],
      async run(ctx) {
        const to = ctx.flags.to
        if (to === undefined || to === '')
          throw new BackupError('backup_extract_refused', 'Pass --to=<folder>.')
        const signal = signalOf(ctx)
        const result = await run(() => manager().extract(ctx.args.id, to, { signal }))
        ctx.out.success(
          `Extracted ${result.entries} entr${result.entries === 1 ? 'y' : 'ies'} into ${result.folder}.`,
        )
        ctx.out.warn('The extracted files are not encrypted: delete them when you are done.')
        return { data: { id: result.archive.id, folder: result.folder, entries: result.entries } }
      },
    }),
    defineCommand({
      name: 'backup:monitor',
      description: 'Check that backups are recent and drills pass (exit 3 when not)',
      examples: ['node strut backup:monitor'],
      async run(ctx) {
        const report = await run(() => manager().health())
        if (report.ok)
          ctx.out.success(
            `Backups are healthy: ${report.archives} archive(s), ${bytes(report.bytes)}, newest ${report.newest?.id ?? 'none'}.`,
          )
        else for (const problem of report.problems) ctx.out.warn(`Backup problem: ${problem}.`)
        const data = {
          ok: report.ok,
          problems: report.problems,
          archives: report.archives,
          bytes: report.bytes,
          newest: report.newest?.id ?? null,
        }
        return report.ok ? { data } : { data, exitCode: 3 }
      },
    }),
  ]
}
