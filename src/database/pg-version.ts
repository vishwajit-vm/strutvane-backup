/**
 * Which PostgreSQL client tools a backup needs, and a clear failure when they are missing or too
 * old (strutvane-backup#26).
 *
 * **Why check first?** `pg_dump` can only dump a server of its own major version or older. The app
 * container of a `create-strutvane` Docker app (Debian 12) has no client tools at all, and
 * Debian's own `postgresql-client` is version 15, while the database runs `postgres:18`. Without
 * a check, the first backup failed with "pg_dump was not found on PATH" (shown by the CLI as an
 * unexpected crash), and an older `pg_dump` would fail later with a server-version mismatch buried
 * in its output. So the dump asks the server's major version (through the app's own database
 * connection, which needs no client tools) and says exactly which tools of which version to
 * install, and how.
 *
 * Both failures use `backup_tool_missing`: a usable tool is missing either way, and
 * `backup:monitor` already reports that code.
 *
 * @module
 */
import { BackupError, isBackupError } from '../errors.ts'

/** The PostgreSQL client programs backups, drills and restores run. */
export const PG_CLIENT_TOOLS: readonly string[] = Object.freeze([
  'pg_dump',
  'pg_restore',
  'psql',
  'createdb',
  'dropdb',
])

/**
 * The major version in a tool's `--version` line, or `undefined` when there is none.
 *
 * @example
 * toolMajor('pg_dump (PostgreSQL) 18.1') // 18
 * toolMajor('pg_dump (PostgreSQL) 15.10 (Debian 15.10-0+deb12u1)') // 15
 */
export function toolMajor(versionLine: string): number | undefined {
  const match = /\(PostgreSQL\)\s+(\d{1,3})(?:[.\s]|$)/.exec(versionLine)
  return match?.[1] === undefined ? undefined : Number(match[1])
}

/**
 * The major version in PostgreSQL's `server_version_num` (`180001` → 18; `90624` → 9).
 *
 * @example
 * serverMajor('180001') // 18
 */
export function serverMajor(versionNum: unknown): number | undefined {
  const text = typeof versionNum === 'number' ? String(versionNum) : versionNum
  if (typeof text !== 'string' || !/^\d{5,7}$/.test(text)) return undefined
  return Math.floor(Number(text) / 10_000)
}

/** What to install, said once for both failures. */
function howToInstall(major: number | undefined): string {
  const version = major === undefined ? "your server's major version or newer" : `${major} or newer`
  const apt =
    major === undefined ? 'postgresql-client-<major>' : `postgresql-client-${String(major)}`
  return `Install the PostgreSQL client tools (${PG_CLIENT_TOOLS.join(', ')}), version ${version}, on the machine that runs node strut: in the create-strutvane Docker app that is the app container, where Debian's own postgresql-client is too old for a new server, so add the PostgreSQL apt repository (apt.postgresql.org) and install ${apt}; on macOS, brew install libpq. Or point config/backup.ts tools.pg_dump at a suitable program.`
}

/**
 * The failure for `tool` not being found, naming the version the server needs. `notFound` is the
 * program that was looked for (a `tools.pg_dump` override names its own), default `tool`.
 *
 * @example
 * throw missingPgTool('pg_dump', 18)
 */
export function missingPgTool(
  tool: string,
  major: number | undefined,
  notFound: string = `${tool} was not found on PATH.`,
): BackupError {
  const server = major === undefined ? '' : ` The database server runs PostgreSQL ${major}.`
  return new BackupError('backup_tool_missing', `${notFound}${server} ${howToInstall(major)}`)
}

/**
 * Check the `--version` line of `tool` against the server's major version: an older tool can't
 * dump a newer server. An unknown version on either side passes (the dump then says why).
 *
 * @throws BackupError `backup_tool_missing` naming both versions and how to get the right one.
 * @example
 * requireToolForServer('pg_dump', 'pg_dump (PostgreSQL) 15.10', 18) // throws
 */
export function requireToolForServer(
  tool: string,
  versionLine: string,
  major: number | undefined,
): void {
  const found = toolMajor(versionLine)
  if (major === undefined || found === undefined || found >= major) return
  throw new BackupError(
    'backup_tool_missing',
    `${tool} ${found} is older than the PostgreSQL ${major} server it must dump (${tool} only reads servers of its own major version or older). ${howToInstall(major)}`,
  )
}

/**
 * Run `read` (the tool's `--version`) and turn a missing program into {@link missingPgTool}.
 *
 * @example
 * const line = await withPgToolHint('pg_dump', 18, () => version(context, 'pg_dump'))
 */
export async function withPgToolHint<T>(
  tool: string,
  major: number | undefined,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (isBackupError(error, 'backup_tool_missing')) throw missingPgTool(tool, major, error.message)
    throw error
  }
}
