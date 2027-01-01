/**
 * PostgreSQL through its own client tools (RFC §4, §8, §9, §11).
 *
 * - **Dump:** `pg_dump --format=custom --no-password`, streamed from stdout (one repeatable-read
 *   snapshot; compressed; `pg_restore` chooses `--clean`/`--no-owner` later). Under tenancy the
 *   tables have `FORCE ROW LEVEL SECURITY`; `pg_dump` then fails rather than dump a filtered
 *   table, unless the backup role has `BYPASSRLS`: a partial backup is never written.
 * - **Credentials** only in the environment (`PGPASSWORD`, `PGHOST`, `PGUSER`, …); the database
 *   name goes in `--dbname` (not a secret).
 * - **Drill:** `createdb strutvane_drill_<hex>`, `pg_restore --no-owner --no-privileges
 *   --single-transaction --exit-on-error`, then one check script through `psql` (tables, row
 *   counts with `row_security = off` so RLS errors instead of hiding rows, and every table with
 *   the tenant column still having RLS enabled, forced and a policy: ADR-0007), then `dropdb
 *   --force`, whatever happened.
 * - **Restore:** `pg_restore --clean --if-exists --single-transaction --exit-on-error`: all or
 *   nothing. Owners and grants are kept, so the runtime role still owns nothing.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import { BackupError } from '../errors.ts'
import { runToolText, startTool } from '../process.ts'
import {
  type DatabaseEngineDriver,
  type DrillCheck,
  type Dump,
  drillDatabaseName,
  type EngineContext,
  toolArgv,
} from './engine.ts'
import { requireToolForServer, withPgToolHint } from './pg-version.ts'
import type { DatabaseTarget } from './target.ts'

const TENANT_COLUMN = /^[a-z_][a-z0-9_]{0,62}$/

/**
 * The libpq environment for a target (the password only here, never in argv).
 *
 * @example
 * pgEnv(target).PGPASSWORD
 */
export function pgEnv(target: DatabaseTarget): Record<string, string> {
  const env: Record<string, string> = {
    PGCONNECT_TIMEOUT: '30',
    PGAPPNAME: 'strutvane-backup',
  }
  const host = target.socket ?? target.host
  if (host !== undefined) env['PGHOST'] = host
  if (target.port !== undefined) env['PGPORT'] = String(target.port)
  if (target.username !== undefined) env['PGUSER'] = target.username
  if (target.password !== undefined) env['PGPASSWORD'] = target.password
  if (target.sslMode !== undefined) env['PGSSLMODE'] = target.sslMode
  if (target.sslCaPath !== undefined) env['PGSSLROOTCERT'] = target.sslCaPath
  return env
}

function secretsOf(...targets: (DatabaseTarget | undefined)[]): string[] {
  return targets.flatMap((t) => (t?.password === undefined ? [] : [t.password]))
}

async function version(context: EngineContext, tool: string): Promise<string> {
  const text = await runToolText({
    argv: [...toolArgv(context.tools, tool), '--version'],
    env: {},
    secrets: [],
    signal: context.signal,
    parentEnv: context.parentEnv,
  })
  return text.trim().split('\n')[0]?.slice(0, 120) ?? tool
}

/**
 * The drill's check script: one row per fact, `kind|name|value`. Only fixed SQL and a validated
 * column name: identifiers from the dump never reach a query string (`format('%I')` quotes them
 * server-side).
 *
 * @example
 * checkScript('tenant_id')
 */
export function checkScript(tenantColumn: string): string {
  if (!TENANT_COLUMN.test(tenantColumn))
    throw new BackupError(
      'backup_invalid_config',
      'The tenant column name is not a plain identifier.',
    )
  return `SET row_security = off;
SELECT 'table|' || n.nspname || '.' || c.relname || '|' ||
  (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
ORDER BY 1;
SELECT 'unprotected|' || n.nspname || '.' || c.relname || '|'
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = '${tenantColumn}' AND NOT a.attisdropped
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
       OR NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid))
ORDER BY 1;
`
}

/**
 * What the drill role can reach, as `<privileged roles>|<databases it owns>` (counts):
 *
 * - roles it is, or is a member of (and so can `SET ROLE` to inside the dump's transaction) that
 *   are superusers, have `CREATEROLE`, or are the server-file and server-program roles (`COPY …
 *   TO PROGRAM` runs a program on the database host), `pg_signal_backend` (could end the app's
 *   connections) or `pg_create_subscription` (outbound connections);
 * - databases other than drill databases owned by it or a role it belongs to (an owner can
 *   `ALTER DATABASE` the app's database from inside a drill).
 */
export const ROLE_CHECK = `/* strutvane-backup: drill role check */
SELECT
  (SELECT count(*) FROM pg_roles r
     WHERE pg_has_role(current_user, r.oid, 'MEMBER')
       AND (r.rolsuper OR r.rolcreaterole
            OR r.rolname IN ('pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files',
                             'pg_signal_backend', 'pg_create_subscription')))::text
  || '|' ||
  (SELECT count(*) FROM pg_database d
     WHERE pg_has_role(current_user, d.datdba, 'MEMBER')
       AND d.datname NOT LIKE 'strutvane!_drill!_%' ESCAPE '!')::text;
`

async function* text(value: string): AsyncGenerator<Buffer> {
  yield Buffer.from(value, 'utf8')
}

/**
 * Turn the check script's output into drill checks.
 *
 * @example
 * parseChecks('table|public.posts|3\n', true)
 */
export function parseChecks(output: string, tenancy: boolean): DrillCheck[] {
  const tables: [string, number][] = []
  const unprotected: string[] = []
  for (const line of output.split('\n')) {
    const [kind, name = '', value = ''] = line.trim().split('|')
    if (kind === 'table') tables.push([name, Number(value)])
    else if (kind === 'unprotected') unprotected.push(name)
  }
  const rows = tables.reduce((sum, [, n]) => sum + (Number.isFinite(n) ? n : 0), 0)
  const checks: DrillCheck[] = [
    {
      name: 'tables',
      ok: tables.length > 0,
      detail: `${tables.length} table(s), ${rows} row(s)`,
    },
  ]
  if (tenancy)
    checks.push({
      name: 'row-level security',
      ok: unprotected.length === 0,
      detail:
        unprotected.length === 0
          ? 'every tenant table has RLS enabled, forced and a policy'
          : `not protected after restore: ${unprotected.slice(0, 10).join(', ')}`,
    })
  return checks
}

/** The PostgreSQL driver. */
export const pgsqlEngine: DatabaseEngineDriver = {
  async dump(context: EngineContext): Promise<Dump> {
    // A missing or too-old pg_dump is a setup problem with a known fix: say which version of the
    // client tools the server needs, before anything is written (#26).
    const major = await context.serverMajor?.().catch(() => undefined)
    const tool = await withPgToolHint('pg_dump', major, () => version(context, 'pg_dump'))
    requireToolForServer('pg_dump', tool, major)
    const target = context.target
    const running = startTool({
      argv: [
        ...toolArgv(context.tools, 'pg_dump'),
        '--format=custom',
        '--no-password',
        `--dbname=${target.database ?? ''}`,
      ],
      env: pgEnv(target),
      secrets: secretsOf(target),
      signal: context.signal,
      parentEnv: context.parentEnv,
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
    const maintenance = server.database ?? 'postgres'
    const common = {
      env: pgEnv(server),
      secrets: secretsOf(server, context.target),
      signal: context.signal,
      parentEnv: context.parentEnv,
    }
    const psql = [
      ...toolArgv(context.tools, 'psql'),
      '--no-password',
      '--no-psqlrc',
      '--quiet',
      '--tuples-only',
      '--no-align',
      '--set=ON_ERROR_STOP=1',
    ]
    if (context.checkDrillRole === true) {
      const role = await runToolText({
        ...common,
        argv: [...psql, `--dbname=${maintenance}`, '--file=-'],
        stdin: text(ROLE_CHECK),
      })
      const [privileged, owned] = role.trim().split('|')
      if (privileged !== '0' || owned !== '0')
        throw new BackupError(
          'backup_invalid_config',
          "In production the drill role must not be (or belong to) a superuser, a CREATEROLE role or pg_execute_server_program/pg_read_server_files/pg_write_server_files/pg_signal_backend/pg_create_subscription, and must own no database: the archive's SQL runs as that role. Set BACKUP_DRILL_DB_URL to a role with only CREATEDB and BYPASSRLS (README: Drills).",
        )
    }
    await runToolText({
      ...common,
      argv: [
        ...toolArgv(context.tools, 'createdb'),
        '--no-password',
        `--maintenance-db=${maintenance}`,
        name,
      ],
    })
    try {
      const restore = startTool({
        ...common,
        argv: [
          ...toolArgv(context.tools, 'pg_restore'),
          '--no-password',
          '--no-owner',
          '--no-privileges',
          '--single-transaction',
          '--exit-on-error',
          `--dbname=${name}`,
        ],
        stdin: body,
      })
      for await (const _ of restore.stdout) {
        // pg_restore prints nothing to stdout with --dbname; drain it anyway.
      }
      await restore.wait()
      const output = await runToolText({
        ...common,
        argv: [...psql, `--dbname=${name}`, '--file=-'],
        stdin: text(checkScript(context.tenancy.column)),
      })
      return [
        { name: 'restore', ok: true, detail: `pg_restore into ${name} succeeded` },
        ...parseChecks(output, context.tenancy.enabled),
      ]
    } finally {
      // Never leave a drill database behind, even after a failure or an abort.
      await runToolText({
        ...common,
        signal: AbortSignal.timeout(60_000),
        argv: [
          ...toolArgv(context.tools, 'dropdb'),
          '--no-password',
          '--if-exists',
          '--force',
          `--maintenance-db=${maintenance}`,
          name,
        ],
      }).catch(() => undefined)
    }
  },

  async restore(context, body): Promise<{ readonly detail: string }> {
    const target = context.target
    const running = startTool({
      argv: [
        ...toolArgv(context.tools, 'pg_restore'),
        '--no-password',
        '--clean',
        '--if-exists',
        '--single-transaction',
        '--exit-on-error',
        `--dbname=${target.database ?? ''}`,
      ],
      env: pgEnv(target),
      secrets: secretsOf(target),
      signal: context.signal,
      stdin: body,
      parentEnv: context.parentEnv,
    })
    for await (const _ of running.stdout) {
      // Drained: pg_restore writes to the database, not stdout.
    }
    await running.wait()
    return { detail: `pg_restore into ${target.database ?? ''} succeeded (one transaction)` }
  },
}
