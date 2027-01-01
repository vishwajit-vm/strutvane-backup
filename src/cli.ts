/**
 * The `strutvane.commands` module (package.json): the `backup:*` commands as the CLI loads them.
 *
 * **Why this exists (acceptance A-14, 2026-12-29).** `node strut` builds its command table from
 * the built-ins, each installed package's `strutvane.commands` module and the app's own
 * `withCommands([…])`. It does **not** run providers to find commands, so the commands the
 * provider used to add with `app.addCommand()` answered "Unknown command", and the scheduled
 * `node strut backup:run` / `backup:clean` / `backup:drill` would have failed every night. The
 * CLI imports this module from the app's `node_modules` (only from there: see the framework's
 * contribution rules), so every documented command is found without booting anything.
 *
 * The provider still adds the same commands to `app.commands` (in-process callers and tests use
 * them); both lists come from the one {@link backupCommands} factory, and a test keeps them equal.
 *
 * Each command boots the app when it runs (config, disks, the key ring), runs inside the app's
 * scope with no tenant (an operator's tool, like the framework's own `app.commands`), and always
 * shuts the app down afterwards so an open connection never keeps the process alive.
 *
 * Failure scenarios:
 * - **No `bootstrap/app.ts`:** the framework's own `missing_bootstrap` error, with its hint.
 * - **The app fails to boot** (an invalid `config/backup.ts`): the boot error; the app is still
 *   shut down.
 * - **Backups are switched off** (`enabled: false`): `backup_disabled`, saying where to turn
 *   them on, instead of a container error.
 * - **Any `BackupError`** (a missing `pg_dump`, a missing key, a refused restore, a tampered
 *   archive) leaves as the framework's `CliError` with its message, its hint and an exit code by
 *   kind ({@link BACKUP_EXIT}). Thrown as it was, the CLI printed it as "Unexpected error …
 *   report the bug" (#26), which sent people to file bugs for a setup step.
 *
 * @module
 */
import { type Application, loadApplication } from '@strutvane/framework'
import type { AnyCommand } from '@strutvane/framework/console'
import { CliError, EXIT, type ExitCode } from '@strutvane/framework/console'
import { runWithoutTenant } from '@strutvane/framework/database'
import { backupCommands } from './commands.ts'
import { BackupError, type BackupErrorCode } from './errors.ts'
import type { BackupManager } from './manager.ts'
import { BackupManagerToken } from './tokens.ts'

/** How a command reaches the app (tests replace the loader). */
export interface CliDeps {
  /** Import `<root>/bootstrap/app.ts` without booting it. Default: the framework's loader. */
  readonly load: (root: string) => Promise<Application>
}

const DEFAULT_DEPS: CliDeps = { load: loadApplication }

/**
 * Wrap commands so each one runs inside a freshly booted app. `build` receives an accessor for
 * that app: call it only while a command runs (it throws otherwise).
 *
 * @example
 * const commands = bootedCommands((app) => [defineCommand({ name: 'x:y', description: '…', run: () => app().run(work) })])
 */
export function bootedCommands(
  build: (app: () => Application) => readonly AnyCommand[],
  deps: CliDeps = DEFAULT_DEPS,
): AnyCommand[] {
  let current: Application | undefined
  const app = (): Application => {
    if (current === undefined)
      throw new Error('The app is only available while a backup command runs.')
    return current
  }
  return build(app).map(
    (command): AnyCommand => ({
      ...command,
      async run(ctx) {
        const loaded = await deps.load(ctx.requireProject().root)
        try {
          await loaded.boot()
          current = loaded
          return await runWithoutTenant(`node strut ${command.name}`, () => command.run(ctx))
        } catch (error) {
          throw asCliFailure(error)
        } finally {
          current = undefined
          // A failed or half-finished boot may hold connections too (framework releaseApp).
          if (loaded.state === 'booted' || loaded.state === 'failed' || loaded.state === 'booting')
            await loaded.shutdown().catch(() => undefined)
        }
      },
    }),
  )
}

/**
 * The exit code of each failure, by kind: 2 for what the command line asked (a refused restore or
 * extract, an unknown archive id), 3 for a setup problem the message says how to fix (config,
 * keys, missing or too-old client tools, as the framework does for config and env), and 1 for a
 * run that failed (a tool error, storage, a damaged archive, a failed drill).
 *
 * @example
 * BACKUP_EXIT.backup_tool_missing // 3
 */
export const BACKUP_EXIT: Readonly<Record<BackupErrorCode, ExitCode>> = Object.freeze({
  backup_invalid_config: EXIT.VALIDATION,
  backup_key_missing: EXIT.VALIDATION,
  backup_key_invalid: EXIT.VALIDATION,
  backup_key_reuses_app_key: EXIT.VALIDATION,
  backup_key_unknown: EXIT.VALIDATION,
  backup_tool_missing: EXIT.VALIDATION,
  backup_tool_failed: EXIT.FAILURE,
  backup_timeout: EXIT.FAILURE,
  backup_aborted: EXIT.FAILURE,
  backup_storage_failed: EXIT.FAILURE,
  backup_database_unsupported: EXIT.VALIDATION,
  backup_not_found: EXIT.USAGE,
  backup_archive_invalid: EXIT.FAILURE,
  backup_archive_tampered: EXIT.FAILURE,
  backup_archive_mismatch: EXIT.FAILURE,
  backup_archive_too_large: EXIT.VALIDATION,
  backup_drill_failed: EXIT.FAILURE,
  backup_restore_refused: EXIT.USAGE,
  backup_restore_failed: EXIT.FAILURE,
  backup_extract_refused: EXIT.USAGE,
  backup_nothing_to_back_up: EXIT.VALIDATION,
})

/**
 * `error` as the framework's `CliError` when it is a {@link BackupError}: the message, then the
 * hint on its own line, with the exit code of its kind. Anything else is returned unchanged.
 *
 * @example
 * asCliFailure(new BackupError('backup_tool_missing', 'pg_dump was not found on PATH.')) // CliError, exit 3
 */
export function asCliFailure(error: unknown): unknown {
  if (!(error instanceof BackupError)) return error
  return new CliError(error.code, {
    exitCode: BACKUP_EXIT[error.code],
    // The CLI prints `detail` for a code its catalog doesn't know (ours aren't in it).
    params: { detail: `${error.message}\n  → ${error.hint}` },
    cause: error,
  })
}

/** The manager, or a clear error when backups are switched off (nothing is bound then). */
function managerOf(app: Application): BackupManager {
  if (!app.container.has(BackupManagerToken))
    throw new CliError('backup_disabled', {
      exitCode: EXIT.FAILURE,
      params: {
        detail:
          'Backups are switched off, so there is nothing to run.\n  → Set enabled: true in config/backup.ts (and BACKUP_KEY in .env), then run the command again.',
      },
    })
  return app.make(BackupManagerToken)
}

/**
 * Every `backup:*` command, each booting the app it runs in.
 *
 * @example
 * const names = cliCommands().map((c) => c.name) // ['backup:run', 'backup:list', …]
 */
export function cliCommands(deps: CliDeps = DEFAULT_DEPS): AnyCommand[] {
  return bootedCommands(
    (app) =>
      backupCommands({
        manager: () => managerOf(app()),
        run: (work) => app().run(work),
      }),
    deps,
  )
}

const commands: AnyCommand[] = cliCommands()

export default commands
