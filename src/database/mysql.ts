/**
 * MySQL and MariaDB through their client tools (RFC §4, §8, §9).
 *
 * - **Dump:** `mysqldump` (or `mariadb-dump`) `--single-transaction --quick --routines --triggers
 *   --events --hex-blob --no-tablespaces`, streamed: one consistent InnoDB snapshot without
 *   locking writers. The database is given by name (no `USE`), so a drill can restore it into
 *   another database.
 * - **Credentials** only in the environment (`MYSQL_PWD`); host, port and user are not secret.
 * - **Drill:** `CREATE DATABASE strutvane_drill_<hex>`, the dump through `mysql`, tables and exact
 *   row counts (identifiers read back from the server's catalog and backtick-quoted), then
 *   `DROP DATABASE`, whatever happened.
 * - **Client hardening** for every load of a dump (drill and restore): `--binary-mode` (in batch
 *   mode the client then runs no client commands such as `\!` or `\T`, only `delimiter`) and
 *   `--local-infile=0` (`LOAD DATA LOCAL` can't read the app host's files).
 * - **Drill role (production):** the drill user must have no roles, see no database but drill
 *   databases, and hold no global privilege but `USAGE` (`SUPER`, `FILE`, `SHUTDOWN`, the definer
 *   privileges, …: a `DEFINER=root` routine would run as root), because a dump is SQL and MySQL
 *   lets one connection write to any database it has rights on.
 * - **Restore:** the dump through `mysql` into the app's database. Not transactional (DDL commits
 *   on MySQL): the README says to restore into an empty database when in doubt.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import { BackupError } from '../errors.ts'
import { findProgram, runToolText, startTool } from '../process.ts'
import {
  type DatabaseEngineDriver,
  type DrillCheck,
  type Dump,
  drillDatabaseName,
  type EngineContext,
  toolArgv,
} from './engine.ts'
import type { DatabaseTarget } from './target.ts'

/**
 * The dump and client programs for an engine: the configured override, else the first of the
 * engine's names found on `PATH` (MariaDB ships `mariadb-dump`/`mariadb`, older installs only the
 * `mysql*` names).
 *
 * @example
 * programs({}, 'mariadb').dump // ['mariadb-dump'] when installed
 */
export function programs(context: Pick<EngineContext, 'tools' | 'parentEnv' | 'target'>): {
  readonly dump: readonly string[]
  readonly client: readonly string[]
} {
  const pick = (names: readonly string[]): readonly string[] => {
    for (const name of names)
      if (context.tools[name] !== undefined) return toolArgv(context.tools, name)
    const env = context.parentEnv
    const found = names.find((name) => findProgram(name, env) !== undefined)
    return [found ?? names[0] ?? 'mysql']
  }
  return context.target.engine === 'mariadb'
    ? { dump: pick(['mariadb-dump', 'mysqldump']), client: pick(['mariadb', 'mysql']) }
    : { dump: pick(['mysqldump', 'mariadb-dump']), client: pick(['mysql', 'mariadb']) }
}

/**
 * Connection arguments (no secret) and environment (the password) for a target.
 *
 * @example
 * mysqlConnection(target, false).env.MYSQL_PWD
 */
export function mysqlConnection(
  target: DatabaseTarget,
  mariadbClient: boolean,
): { readonly args: string[]; readonly env: Record<string, string> } {
  const args: string[] = []
  if (target.socket !== undefined) args.push(`--socket=${target.socket}`)
  else {
    if (target.host !== undefined) args.push(`--host=${target.host}`)
    if (target.port !== undefined) args.push(`--port=${target.port}`)
    // TCP even for "localhost", which the clients would otherwise read as "the socket".
    args.push('--protocol=TCP')
  }
  if (target.username !== undefined) args.push(`--user=${target.username}`)
  const mode = target.sslMode
  if (mode !== undefined && mode !== 'disable' && mode !== 'prefer') {
    if (mariadbClient) {
      args.push('--ssl')
      if (mode === 'verify-full' || mode === 'verify-ca') args.push('--ssl-verify-server-cert')
    } else
      args.push(
        `--ssl-mode=${mode === 'verify-full' ? 'VERIFY_IDENTITY' : mode === 'verify-ca' ? 'VERIFY_CA' : 'REQUIRED'}`,
      )
    if (target.sslCaPath !== undefined) args.push(`--ssl-ca=${target.sslCaPath}`)
  }
  return { args, env: target.password === undefined ? {} : { MYSQL_PWD: target.password } }
}

/** Flags for every client that loads a dump (see the module docs). */
export const LOAD_FLAGS: readonly string[] = ['--binary-mode', '--local-infile=0']

/**
 * The drill user's reach, as `<roles>\t<visible databases>\t<dangerous global grants>` (counts):
 * roles granted to it (a dump could `SET ROLE ALL`), databases it can see other than the system
 * schemas and drill databases, and global privileges other than `USAGE` (an allow-list: `SUPER`,
 * `FILE`, `SHUTDOWN`, `SYSTEM_VARIABLES_ADMIN`, the definer privileges and every other global
 * grant reach beyond the drill database).
 */
export const ROLE_CHECK = `/* strutvane-backup: drill role check */
SELECT
  (SELECT COUNT(*) FROM information_schema.APPLICABLE_ROLES),
  (SELECT COUNT(*) FROM information_schema.SCHEMATA
     WHERE SCHEMA_NAME NOT IN ('information_schema', 'performance_schema')
       AND SCHEMA_NAME NOT LIKE 'strutvane!_drill!_%' ESCAPE '!'),
  (SELECT COUNT(*) FROM information_schema.USER_PRIVILEGES
     WHERE PRIVILEGE_TYPE <> 'USAGE'
       AND GRANTEE = CONCAT('''', SUBSTRING_INDEX(CURRENT_USER(), '@', 1), '''@''', SUBSTRING_INDEX(CURRENT_USER(), '@', -1), ''''));
`

function quote(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``
}

async function* text(value: string): AsyncGenerator<Buffer> {
  yield Buffer.from(value, 'utf8')
}

/** The MySQL / MariaDB driver. */
export const mysqlEngine: DatabaseEngineDriver = {
  async dump(context: EngineContext): Promise<Dump> {
    const { dump } = programs(context)
    const base = {
      signal: context.signal,
      parentEnv: context.parentEnv,
    }
    const tool =
      (await runToolText({ ...base, argv: [...dump, '--version'], env: {}, secrets: [] }))
        .trim()
        .split('\n')[0]
        ?.slice(0, 120) ?? 'mysqldump'
    const mariadbTool = /mariadb/i.test(tool)
    const connection = mysqlConnection(context.target, mariadbTool)
    const running = startTool({
      ...base,
      argv: [
        ...dump,
        ...connection.args,
        '--single-transaction',
        '--quick',
        '--routines',
        '--triggers',
        '--events',
        '--hex-blob',
        '--no-tablespaces',
        '--default-character-set=utf8mb4',
        ...(mariadbTool ? [] : ['--set-gtid-purged=OFF']),
        context.target.database ?? '',
      ],
      env: connection.env,
      secrets: context.target.password === undefined ? [] : [context.target.password],
    })
    return { body: running.stdout, tool, tables: () => null, done: () => running.wait() }
  },

  async drill(context, body): Promise<readonly DrillCheck[]> {
    const server = context.drillTarget ?? context.target
    const name = drillDatabaseName(randomBytes(6))
    if (name === context.target.database)
      throw new BackupError(
        'backup_drill_failed',
        'The drill database name equals the app database.',
      )
    const { client } = programs({
      ...context,
      target: { ...server, engine: context.target.engine },
    })
    const connection = mysqlConnection(
      server,
      client.some((part) => /mariadb/i.test(part)),
    )
    const common = {
      env: connection.env,
      secrets: [server.password, context.target.password].filter(
        (p): p is string => p !== undefined,
      ),
      signal: context.signal,
      parentEnv: context.parentEnv,
    }
    const sql = (statement: string, database?: string): Promise<string> =>
      runToolText({
        ...common,
        argv: [
          ...client,
          ...connection.args,
          '--batch',
          '--skip-column-names',
          '--default-character-set=utf8mb4',
          ...(database === undefined ? [] : [database]),
        ],
        stdin: text(statement),
      })
    if (context.checkDrillRole === true) {
      const counts = (await sql(ROLE_CHECK)).trim().split('\t')
      if (counts.length !== 3 || counts.some((count) => count.trim() !== '0'))
        throw new BackupError(
          'backup_invalid_config',
          "In production the drill user must have no roles, see no database but drill databases, and hold no global privilege (only USAGE): the archive's SQL runs as that user. Set BACKUP_DRILL_DB_URL to a user with rights on `strutvane\\_drill\\_%`.* only (README: Drills).",
        )
    }
    await sql(`CREATE DATABASE ${quote(name)} CHARACTER SET utf8mb4;`)
    try {
      const restore = startTool({
        ...common,
        argv: [
          ...client,
          ...connection.args,
          ...LOAD_FLAGS,
          '--default-character-set=utf8mb4',
          name,
        ],
        stdin: body,
      })
      for await (const _ of restore.stdout) {
        // Drained: the client prints nothing for a dump.
      }
      await restore.wait()
      const tables = (
        await sql(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name;",
          name,
        )
      )
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
      let rows = 0
      if (tables.length > 0) {
        const counts = await sql(
          `${tables.map((table) => `SELECT COUNT(*) FROM ${quote(table)}`).join(' UNION ALL ')};`,
          name,
        )
        rows = counts
          .split('\n')
          .map((line) => Number(line.trim()))
          .filter((n) => Number.isFinite(n))
          .reduce((a, b) => a + b, 0)
      }
      return [
        { name: 'restore', ok: true, detail: `the dump loaded into ${name}` },
        {
          name: 'tables',
          ok: tables.length > 0,
          detail: `${tables.length} table(s), ${rows} row(s)`,
        },
      ]
    } finally {
      await runToolText({
        ...common,
        signal: AbortSignal.timeout(60_000),
        argv: [...client, ...connection.args, '--batch'],
        stdin: text(`DROP DATABASE IF EXISTS ${quote(name)};`),
      }).catch(() => undefined)
    }
  },

  async restore(context, body): Promise<{ readonly detail: string }> {
    const { client } = programs(context)
    const connection = mysqlConnection(
      context.target,
      client.some((part) => /mariadb/i.test(part)),
    )
    const running = startTool({
      argv: [
        ...client,
        ...connection.args,
        ...LOAD_FLAGS,
        '--default-character-set=utf8mb4',
        context.target.database ?? '',
      ],
      env: connection.env,
      secrets: context.target.password === undefined ? [] : [context.target.password],
      signal: context.signal,
      stdin: body,
      parentEnv: context.parentEnv,
    })
    for await (const _ of running.stdout) {
      // Drained.
    }
    await running.wait()
    return { detail: `the dump loaded into ${context.target.database ?? ''}` }
  },
}
