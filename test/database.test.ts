/**
 * The PostgreSQL and MySQL paths without servers, through a stand-in tool (fixtures/fake-tool.mjs
 * started via the `tools` override), and attack-style checks on what reaches a child process:
 * passwords never in argv, only in the child's environment; the child's environment never holds
 * APP_KEY, BACKUP_KEY or other app secrets; failing tools' output is scrubbed; drill databases are
 * generated, never the app's, and always dropped. Plus the SQLite drill's own comparisons, and
 * which credentials a backup uses (resolveTarget).
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  LOAD_FLAGS,
  ROLE_CHECK as MYSQL_ROLE_CHECK,
  mysqlConnection,
  programs,
} from '../src/database/mysql.ts'
import { checkScript, parseChecks, pgEnv, ROLE_CHECK } from '../src/database/pgsql.ts'
import { sqliteEngine } from '../src/database/sqlite.ts'
import { describeTarget, resolveTarget } from '../src/database/target.ts'
import { BackupManager } from '../src/manager.ts'
import type { Manifest } from '../src/manifest.ts'
import { backupApp, optionsOf, seedSqlite, tempDir } from './helpers/app.ts'

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-tool.mjs')
const PASSWORD = 'pw-Zq8+/=;$(rm -rf)'
const APP_SECRETS = {
  APP_KEY: 'base64:APPKEYSECRETVALUE',
  BACKUP_KEY: 'base64:BACKUPKEYSECRET',
  STRIPE_SECRET: 'sk_live_SECRET',
}

interface Call {
  tool: string
  mode: string
  args: string[]
  env: Record<string, string>
  stdin?: number
  sha256?: string
  script?: string
  text?: string
  grandchild?: number
  pid: number
}

function tools(record: string, modes: Record<string, string> = {}): Record<string, string[]> {
  const names = [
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
  return Object.fromEntries(
    names.map((n) => [n, [process.execPath, FAKE, record, n, modes[n] ?? 'ok']]),
  )
}

function calls(record: string): Call[] {
  try {
    return readFileSync(record, 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as Call)
  } catch {
    return []
  }
}

async function serverApp(
  engine: 'pgsql' | 'mysql' | 'mariadb',
  modes: Record<string, string> = {},
  extraEnv: Record<string, string> = {},
) {
  const record = join(tempDir('backup-record-'), 'calls.jsonl')
  writeFileSync(record, '')
  const fx = await backupApp({
    seed: false,
    env: {
      DB_CONNECTION: engine,
      DB_HOST: '127.0.0.1',
      DB_PORT: engine === 'pgsql' ? '5432' : '3306',
      DB_DATABASE: 'shop',
      DB_USERNAME: 'shop_app',
      DB_PASSWORD: 'runtime-password',
      BACKUP_DB_USERNAME: 'shop_backup',
      BACKUP_DB_PASSWORD: PASSWORD,
      ...extraEnv,
    },
    settings: { tools: tools(record, modes) },
    tenancy: { enabled: true, column: 'tenant_id' },
  })
  const options: ConstructorParameters<typeof BackupManager>[0] = {
    ...optionsOf(fx),
    settings: fx.manager.settings,
    tenancy: { enabled: true, column: 'tenant_id' },
    parentEnv: { ...process.env, ...APP_SECRETS },
  }
  const manager = new BackupManager(options)
  optionsByManager.set(manager, options)
  return { fx, manager, record }
}

function assertNoLeak(all: Call[]): void {
  for (const call of all) {
    expect(call.args.join(' ')).not.toContain(PASSWORD)
    expect(call.args.join(' ')).not.toContain('runtime-password')
    for (const secret of Object.values(APP_SECRETS))
      expect(JSON.stringify(call.env)).not.toContain(secret)
    expect(call.env['APP_KEY']).toBeUndefined()
    expect(call.env['BACKUP_KEY']).toBeUndefined()
  }
}

describe('PostgreSQL (stand-in tools)', () => {
  it('dumps with pg_dump: custom format, credentials only in the environment', async () => {
    const { manager, record } = await serverApp('pgsql')
    const run = await manager.run()
    expect(run.manifest.database).toMatchObject({
      engine: 'pgsql',
      entry: 'database/dump.pgdump',
      tool: 'pg_dump (PostgreSQL) 18.1',
      tables: null,
    })
    const dump = calls(record).find((c) => c.tool === 'pg_dump' && !c.args.includes('--version'))
    expect(dump?.args).toEqual(['--format=custom', '--no-password', '--dbname=shop'])
    expect(dump?.env).toMatchObject({
      PGHOST: '127.0.0.1',
      PGPORT: '5432',
      PGUSER: 'shop_backup',
      PGPASSWORD: PASSWORD,
    })
    assertNoLeak(calls(record))
  })

  it('drills into a generated database, checks RLS, and always drops it', async () => {
    const { manager, record } = await serverApp('pgsql')
    const { archive } = await manager.run()
    const result = await manager.drill(archive.id)
    expect(result.ok).toBe(true)
    expect(result.checks.map((c) => c.name)).toEqual([
      'archive',
      'restore',
      'tables',
      'row-level security',
    ])
    const seen = calls(record)
    const created = seen.find((c) => c.tool === 'createdb')
    const name = created?.args.at(-1) as string
    expect(name).toMatch(/^strutvane_drill_[0-9a-f]{12}$/)
    expect(name).not.toBe('shop')
    const restore = seen.find((c) => c.tool === 'pg_restore')
    expect(restore?.args).toEqual(
      expect.arrayContaining([
        '--no-owner',
        '--no-privileges',
        '--single-transaction',
        '--exit-on-error',
        `--dbname=${name}`,
      ]),
    )
    expect(restore?.stdin).toBeGreaterThan(300_000)
    expect(seen.find((c) => c.tool === 'psql')?.script).toContain("a.attname = 'tenant_id'")
    expect(seen.find((c) => c.tool === 'dropdb')?.args).toEqual(
      expect.arrayContaining(['--force', '--if-exists', name]),
    )
    assertNoLeak(seen)
  })

  it('fails the drill when a tenant table lost row-level security', async () => {
    const { manager } = await serverApp('pgsql', { psql: 'unprotected' })
    await manager.run()
    const result = await manager.drill()
    expect(result.ok).toBe(false)
    expect(result.checks.find((c) => c.name === 'row-level security')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('public.posts'),
    })
  })

  it('drops the drill database even when the restore fails, and scrubs the error', async () => {
    const { manager, record } = await serverApp('pgsql')
    await manager.run()
    const failing = new BackupManager({
      ...optionsOfManager(manager),
      settings: { ...manager.settings, tools: tools(record, { pg_restore: 'fail' }) },
    })
    const error = await failing.drill().catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'backup_tool_failed' })
    const message = (error as Error).message
    expect(message).not.toContain(PASSWORD)
    expect(message).toContain('***')
    expect(calls(record).filter((c) => c.tool === 'dropdb')).toHaveLength(1)
  })

  it('restores with pg_restore --clean in one transaction, owners kept', async () => {
    const { manager, record } = await serverApp('pgsql')
    const { archive } = await manager.run()
    const result = await manager.restore(archive.id, {
      force: true,
      confirmation: `restore ${archive.id}`,
    })
    expect(result.database).toContain('one transaction')
    const restore = calls(record).find((c) => c.tool === 'pg_restore')
    expect(restore?.args).toEqual([
      '--no-password',
      '--clean',
      '--if-exists',
      '--single-transaction',
      '--exit-on-error',
      '--dbname=shop',
    ])
    expect(restore?.args).not.toContain('--no-owner')
    const dump = readDumpHash()
    expect(restore?.sha256).toBe(dump)
  })

  it('names the client tools and the version the server needs when pg_dump is missing (#26)', async () => {
    const { manager } = await serverApp('pgsql')
    const base = optionsByManager.get(manager)
    if (base === undefined) throw new Error('no options')
    const missing = new BackupManager({
      ...base,
      settings: {
        ...base.settings,
        tools: { ...base.settings.tools, pg_dump: ['strutvane-no-such-pg-dump'] },
      },
      serverMajor: async () => 18,
    })
    const error = await missing.run().catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'backup_tool_missing' })
    const message = (error as Error).message
    expect(message).toContain('strutvane-no-such-pg-dump was not found on PATH')
    expect(message).toContain('The database server runs PostgreSQL 18.')
    expect(message).toContain('version 18 or newer')
    expect(message).toContain('postgresql-client-18')
    expect(await missing.list()).toEqual([])
  })

  it('refuses a pg_dump older than the server before dumping, with the version to install (#26)', async () => {
    const { manager, record } = await serverApp('pgsql', { pg_dump: 'v15' })
    const base = optionsByManager.get(manager)
    if (base === undefined) throw new Error('no options')
    const old = new BackupManager({ ...base, serverMajor: async () => 18 })
    const error = await old.run().catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'backup_tool_missing' })
    expect((error as Error).message).toMatch(
      /^pg_dump 15 is older than the PostgreSQL 18 server it must dump/,
    )
    // Only --version ran: nothing was dumped, nothing was written.
    expect(
      calls(record)
        .filter((c) => c.tool === 'pg_dump')
        .map((c) => c.args),
    ).toEqual([['--version']])
    expect(await old.list()).toEqual([])
    // A server of the tool's own version (or an unknown one) is fine.
    const same = new BackupManager({ ...base, serverMajor: async () => 15 })
    expect((await same.run()).manifest.database).toMatchObject({ engine: 'pgsql' })
    const unknown = new BackupManager({
      ...base,
      serverMajor: async () => {
        throw new Error('no connection')
      },
    })
    expect((await unknown.run()).manifest.database).toMatchObject({ engine: 'pgsql' })
  })

  it('fails the run on a pg_dump error: scrubbed message, no archive', async () => {
    const { manager, fx } = await serverApp('pgsql', { pg_dump: 'fail' })
    const error = await manager.run().catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'backup_tool_failed' })
    expect((error as Error).message).toContain('exited with code 2')
    expect((error as Error).message).not.toContain(PASSWORD)
    expect(await manager.list()).toEqual([])
    expect(fx.logger.text()).not.toContain(PASSWORD)
  })

  it('kills a hung pg_dump and everything it started at the timeout', async () => {
    const { manager, record } = await serverApp('pgsql', { pg_dump: 'hang' })
    const controller = new AbortController()
    const running = manager.run({ signal: controller.signal })
    // Wait for the stand-in to start its grandchild, then interrupt.
    for (let i = 0; i < 100 && !calls(record).some((c) => c.grandchild !== undefined); i += 1)
      await new Promise((r) => setTimeout(r, 50))
    const hung = calls(record).find((c) => c.grandchild !== undefined) as Call
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'backup_aborted' })
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    for (let i = 0; i < 100 && (alive(hung.pid) || alive(hung.grandchild as number)); i += 1)
      await new Promise((r) => setTimeout(r, 50))
    expect(alive(hung.pid)).toBe(false)
    expect(alive(hung.grandchild as number)).toBe(false)
  })

  it('uses BACKUP_DRILL_DB_URL for the drill server, password from the URL kept out of argv', async () => {
    const { manager, record } = await serverApp(
      'pgsql',
      {},
      {
        BACKUP_DRILL_DB_URL: `postgres://drill_user:${encodeURIComponent('drill-pass')}@drill.internal:6543/postgres?sslmode=require`, // trufflehog:ignore
      },
    )
    await manager.run()
    await manager.drill()
    const createdb = calls(record).find((c) => c.tool === 'createdb')
    expect(createdb?.env).toMatchObject({
      PGHOST: 'drill.internal',
      PGPORT: '6543',
      PGUSER: 'drill_user',
      PGPASSWORD: 'drill-pass',
      PGSSLMODE: 'require',
    })
    expect(createdb?.args).toContain('--maintenance-db=postgres')
    expect(JSON.stringify(calls(record).map((c) => c.args))).not.toContain('drill-pass')
  })

  it('production: a drill needs BACKUP_DRILL_DB_URL with a role that is not a superuser', async () => {
    const { manager, record } = await serverApp('pgsql')
    await production(manager).run()
    await expect(production(manager).drill()).rejects.toMatchObject({
      code: 'backup_invalid_config',
      message: expect.stringContaining('BACKUP_DRILL_DB_URL'),
    })
    expect(calls(record).some((c) => c.tool === 'createdb')).toBe(false)

    const drillUrl = 'postgres://drill:drill-pass@drill.internal:5432/postgres' // trufflehog:ignore
    const superuser = await serverApp(
      'pgsql',
      { psql: 'privileged' },
      { BACKUP_DRILL_DB_URL: drillUrl },
    )
    await production(superuser.manager).run()
    await expect(production(superuser.manager).drill()).rejects.toMatchObject({
      code: 'backup_invalid_config',
      message: expect.stringContaining('must own no database'),
    })
    expect(calls(superuser.record).some((c) => c.tool === 'createdb')).toBe(false)
    expect(calls(superuser.record).find((c) => c.tool === 'psql')?.script).toBe(ROLE_CHECK)

    const limited = await serverApp('pgsql', {}, { BACKUP_DRILL_DB_URL: drillUrl })
    await production(limited.manager).run()
    expect((await production(limited.manager).drill()).ok).toBe(true)
    const order = calls(limited.record)
      .filter((c) => c.tool === 'psql' || c.tool === 'createdb')
      .map((c) => c.tool)
    expect(order.slice(0, 2)).toEqual(['psql', 'createdb'])
    // A remote drill server in production gets verify-full when nothing says otherwise.
    expect(calls(limited.record).find((c) => c.tool === 'createdb')?.env['PGSSLMODE']).toBe(
      'verify-full',
    )
  })

  it('refuses to drill a PostgreSQL archive on an app that uses another engine', async () => {
    const { manager, fx } = await serverApp('pgsql')
    await manager.run()
    const sqliteManager = new BackupManager({
      ...optionsOfManager(manager),
      env: (name) =>
        name === 'DB_CONNECTION'
          ? 'sqlite'
          : name === 'DB_DATABASE'
            ? fx.database
            : fx.app.env(name),
    })
    await expect(sqliteManager.drill()).rejects.toMatchObject({ code: 'backup_drill_failed' })
  })

  it('builds a check script with only a validated column name', () => {
    expect(checkScript('tenant_id')).toContain("'tenant_id'")
    expect(() => checkScript("x' OR '1'='1")).toThrow(/plain identifier/)
    expect(parseChecks('table|public.a|2\ntable|public.b|x\nnoise\n', false)).toEqual([
      { name: 'tables', ok: true, detail: '2 table(s), 2 row(s)' },
    ])
    expect(parseChecks('', true)[0]).toMatchObject({ ok: false })
  })
})

describe('MySQL / MariaDB (stand-in tools)', () => {
  it('dumps with mysqldump --single-transaction, password only in MYSQL_PWD', async () => {
    const { manager, record } = await serverApp('mysql')
    const run = await manager.run()
    expect(run.manifest.database).toMatchObject({ engine: 'mysql', entry: 'database/dump.sql' })
    const dump = calls(record).find((c) => c.tool === 'mysqldump' && !c.args.includes('--version'))
    expect(dump?.args).toEqual(
      expect.arrayContaining([
        '--host=127.0.0.1',
        '--port=3306',
        '--protocol=TCP',
        '--user=shop_backup',
        '--single-transaction',
        '--set-gtid-purged=OFF',
        'shop',
      ]),
    )
    expect(dump?.env['MYSQL_PWD']).toBe(PASSWORD)
    assertNoLeak(calls(record))
  })

  it('uses mariadb-dump without MySQL-only flags for MariaDB', async () => {
    const { manager, record } = await serverApp('mariadb')
    await manager.run()
    const dump = calls(record).find(
      (c) => c.tool === 'mariadb-dump' && !c.args.includes('--version'),
    )
    expect(dump?.args).not.toContain('--set-gtid-purged=OFF')
  })

  it('drills into a generated database with exact counts, then drops it', async () => {
    const { manager, record } = await serverApp('mysql')
    await manager.run()
    const result = await manager.drill()
    expect(result.ok).toBe(true)
    expect(result.checks.find((c) => c.name === 'tables')?.detail).toBe('2 table(s), 5 row(s)')
    const statements = calls(record)
      .filter((c) => c.tool === 'mysql')
      .map((c) => c.text ?? '')
    expect(statements[0]).toMatch(/^CREATE DATABASE `strutvane_drill_[0-9a-f]{12}`/)
    expect(
      statements.some((s) =>
        s.includes('SELECT COUNT(*) FROM `posts` UNION ALL SELECT COUNT(*) FROM `users`'),
      ),
    ).toBe(true)
    expect(statements.at(-1)).toMatch(/^DROP DATABASE IF EXISTS `strutvane_drill_[0-9a-f]{12}`;$/)
    assertNoLeak(calls(record))
  })

  it('restores through the mysql client into the app database', async () => {
    const { manager, record } = await serverApp('mysql')
    const { archive } = await manager.run()
    await manager.restore(archive.id, { force: true, confirmation: `restore ${archive.id}` })
    const restore = calls(record)
      .filter((c) => c.tool === 'mysql')
      .at(-1)
    expect(restore?.args.at(-1)).toBe('shop')
    expect(restore?.stdin).toBeGreaterThan(300_000)
  })

  it('loads every dump with client commands and LOCAL INFILE off (drill and restore)', async () => {
    const { manager, record } = await serverApp('mysql')
    const { archive } = await manager.run()
    await manager.drill()
    await manager.restore(archive.id, { force: true, confirmation: `restore ${archive.id}` })
    const loads = calls(record).filter((c) => c.tool === 'mysql' && (c.stdin ?? 0) > 300_000)
    expect(loads).toHaveLength(2)
    for (const load of loads) expect(load.args).toEqual(expect.arrayContaining([...LOAD_FLAGS]))
    expect(LOAD_FLAGS).toEqual(['--binary-mode', '--local-infile=0'])
  })

  it('production: a drill needs BACKUP_DRILL_DB_URL, and its user must not reach the app database', async () => {
    const { manager, record } = await serverApp('mysql')
    await production(manager).run()
    await expect(production(manager).drill()).rejects.toMatchObject({
      code: 'backup_invalid_config',
      message: expect.stringContaining('BACKUP_DRILL_DB_URL'),
    })
    expect(calls(record).some((c) => (c.text ?? '').startsWith('CREATE DATABASE'))).toBe(false)

    const drillUrl = 'mysql://drill:drill-pass@drill.internal:3306/' // trufflehog:ignore
    const privileged = await serverApp(
      'mysql',
      { mysql: 'privileged' },
      { BACKUP_DRILL_DB_URL: drillUrl },
    )
    await production(privileged.manager).run()
    await expect(production(privileged.manager).drill()).rejects.toMatchObject({
      code: 'backup_invalid_config',
      message: expect.stringContaining('see no database but drill databases'),
    })
    const seen = calls(privileged.record).filter((c) => c.tool === 'mysql')
    expect(seen.map((c) => c.text ?? '').some((t) => t.startsWith('CREATE DATABASE'))).toBe(false)
    expect(seen[0]?.text).toBe(MYSQL_ROLE_CHECK)

    const limited = await serverApp('mysql', {}, { BACKUP_DRILL_DB_URL: drillUrl })
    await production(limited.manager).run()
    expect((await production(limited.manager).drill()).ok).toBe(true)
  })

  it('maps TLS modes to each client', () => {
    const target = {
      engine: 'mysql' as const,
      host: 'db',
      port: 3306,
      username: 'u',
      sslMode: 'verify-full',
      sslCaPath: '/ca.pem',
      password: 'p',
    }
    expect(mysqlConnection(target, false).args).toEqual(
      expect.arrayContaining(['--ssl-mode=VERIFY_IDENTITY', '--ssl-ca=/ca.pem']),
    )
    expect(mysqlConnection({ ...target, sslMode: 'require' }, false).args).toContain(
      '--ssl-mode=REQUIRED',
    )
    expect(mysqlConnection({ ...target, sslMode: 'verify-ca' }, true).args).toEqual(
      expect.arrayContaining(['--ssl', '--ssl-verify-server-cert']),
    )
    expect(
      mysqlConnection({ ...target, socket: '/run/mysqld.sock', sslMode: 'disable' }, false).args,
    ).toEqual(['--socket=/run/mysqld.sock', '--user=u'])
    expect(mysqlConnection(target, false).env).toEqual({ MYSQL_PWD: 'p' })
  })
})

describe('tool settings', () => {
  it('builds the libpq environment from a target', () => {
    expect(pgEnv({ engine: 'pgsql' })).toEqual({
      PGCONNECT_TIMEOUT: '30',
      PGAPPNAME: 'strutvane-backup',
    })
    expect(
      pgEnv({
        engine: 'pgsql',
        socket: '/run/pg',
        host: 'ignored',
        port: 5432,
        username: 'u',
        password: 'p',
        sslMode: 'verify-full',
        sslCaPath: '/ca',
      }),
    ).toMatchObject({
      PGHOST: '/run/pg',
      PGPORT: '5432',
      PGUSER: 'u',
      PGPASSWORD: 'p',
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: '/ca',
    })
  })

  it('picks the MySQL-family programs: override, then what is installed, then the default name', () => {
    const none = { PATH: '' }
    expect(programs({ tools: {}, parentEnv: none, target: { engine: 'mariadb' } })).toEqual({
      dump: ['mariadb-dump'],
      client: ['mariadb'],
    })
    expect(programs({ tools: {}, parentEnv: none, target: { engine: 'mysql' } })).toEqual({
      dump: ['mysqldump'],
      client: ['mysql'],
    })
    expect(
      programs({
        tools: { mysqldump: ['/opt/mysqldump'], mysql: ['/opt/mysql'] },
        parentEnv: none,
        target: { engine: 'mariadb' },
      }),
    ).toEqual({
      dump: ['/opt/mysqldump'],
      client: ['/opt/mysql'],
    })
    const dir = tempDir()
    writeFileSync(join(dir, process.platform === 'win32' ? 'mysqldump.exe' : 'mysqldump'), '')
    expect(
      programs({ tools: {}, parentEnv: { PATH: dir, Path: dir }, target: { engine: 'mariadb' } })
        .dump,
    ).toEqual(['mysqldump'])
  })
})

describe('SQLite drill checks', () => {
  it('fails when row counts differ from the manifest, or the copy is damaged', async () => {
    const dir = tempDir()
    const file = join(dir, 'db.sqlite')
    seedSqlite(file)
    const body = async function* () {
      yield readFileSync(file)
    }
    const manifest = (tables: Record<string, number>): Manifest => ({
      format: 'strutvane-backup',
      version: 1,
      id: 'x',
      createdAt: '',
      app: 'a',
      environment: 'testing',
      versions: {},
      database: { engine: 'sqlite', entry: 'database/database.sqlite', tool: 't', tables },
      tenancy: { enabled: false, column: 'tenant_id' },
      entries: [],
    })
    const context = {
      target: { engine: 'sqlite' as const },
      tools: {},
      signal: new AbortController().signal,
      tempDir: dir,
      tenancy: { enabled: false, column: 'tenant_id' },
      parentEnv: process.env,
    }
    const good = await sqliteEngine.drill(
      context,
      body(),
      manifest({ migrations: 1, posts: 3, users: 3 }),
    )
    expect(good.every((c) => c.ok)).toBe(true)
    const wrong = await sqliteEngine.drill(context, body(), manifest({ posts: 4, users: 3 }))
    expect(wrong.find((c) => c.name === 'row counts')).toMatchObject({
      ok: false,
      detail: 'differ for migrations, posts',
    })
    const damaged = async function* () {
      const bytes = Buffer.from(readFileSync(file))
      bytes.fill(0x41, 4096, 8192)
      yield bytes
    }
    const checks = await sqliteEngine
      .drill(context, damaged(), manifest({}))
      .catch(() => [{ name: 'opened', ok: false, detail: '' }])
    expect(checks.some((c) => !c.ok)).toBe(true)
  })
})

describe('resolveTarget (which credentials a backup uses)', () => {
  const base = { basePath: process.cwd(), config: () => undefined }
  const env = (values: Record<string, string>) => (name: string) => values[name]
  const pg = {
    APP_ENV: 'local',
    DB_CONNECTION: 'pgsql',
    DB_HOST: '127.0.0.1',
    DB_DATABASE: 'shop',
    DB_USERNAME: 'app',
    DB_PASSWORD: 'runtime',
  }

  it('prefers BACKUP_DB_*, then DB_MIGRATION_*, then DB_*', () => {
    expect(resolveTarget({ ...base, env: env(pg) })).toMatchObject({
      username: 'app',
      password: 'runtime',
    })
    expect(
      resolveTarget({
        ...base,
        env: env({ ...pg, DB_MIGRATION_USERNAME: 'owner', DB_MIGRATION_PASSWORD: 'own' }),
      }),
    ).toMatchObject({ username: 'owner', password: 'own' })
    const backup = resolveTarget({
      ...base,
      env: env({
        ...pg,
        DB_MIGRATION_USERNAME: 'owner',
        BACKUP_DB_USERNAME: 'bk',
        BACKUP_DB_PASSWORD: 'bkp',
      }),
    })
    expect(backup).toMatchObject({ username: 'bk', password: 'bkp' })
    const url = resolveTarget({
      ...base,
      env: env({
        ...pg,
        BACKUP_DB_URL: 'postgres://u%40x:p%2Fw@10.0.0.5:6000/other?sslmode=verify-full', // trufflehog:ignore
      }),
    })
    expect(url).toMatchObject({
      host: '10.0.0.5',
      port: 6000,
      database: 'other',
      username: 'u@x',
      password: 'p/w',
      sslMode: 'verify-full',
    })
    expect(describeTarget(url)).toBe('pgsql other on 10.0.0.5:6000 as u@x')
    expect(describeTarget(url)).not.toContain('p/w')
  })

  it('lets config/database.ts win over DB_* (like the app), and reports bad settings by key', () => {
    const target = resolveTarget({
      ...base,
      env: env(pg),
      config: (path) =>
        path === 'database.database' ? 'from_config' : path === 'database.port' ? 6432 : undefined,
    })
    expect(target).toMatchObject({ database: 'from_config', port: 6432 })
    expect(() => resolveTarget({ ...base, env: env({ ...pg, DB_PORT: 'eighty' }) })).toThrow(
      /DB_PORT/,
    )
    expect(() =>
      resolveTarget({ ...base, env: env({ ...pg, BACKUP_DB_URL: 'not a url' }) }),
    ).toThrow(/BACKUP_DB_URL/)
  })
})

let lastDump = ''
function readDumpHash(): string {
  if (lastDump !== '') return lastDump
  const body = Buffer.alloc(300_000)
  for (let i = 0; i < body.length; i += 1) body[i] = (i * 7) % 251
  lastDump = createHash('sha256')
    .update(Buffer.concat([body, Buffer.from('-- dump of pg_dump\n')]))
    .digest('hex')
  return lastDump
}

const optionsByManager = new WeakMap<
  BackupManager,
  ConstructorParameters<typeof BackupManager>[0]
>()

/** The same manager, in production (`APP_ENV=production`). */
function production(manager: BackupManager): BackupManager {
  const options = optionsOfManager(manager)
  return new BackupManager({
    ...options,
    environment: 'production',
    env: (name) => (name === 'APP_ENV' ? 'production' : options.env(name)),
  })
}

function optionsOfManager(manager: BackupManager): ConstructorParameters<typeof BackupManager>[0] {
  const options = optionsByManager.get(manager)
  if (options === undefined) throw new Error('not a test manager')
  return options
}
