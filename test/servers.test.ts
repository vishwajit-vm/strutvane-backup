/**
 * Real servers: PostgreSQL 18 (with tenancy and FORCE ROW LEVEL SECURITY), MySQL 8.4 and
 * MariaDB 11.4, through their real client tools: backup, verify, drill and restore end to end.
 *
 * Runs only with `BACKUP_TEST_DOCKER=1`: throwaway containers named `strutvane-backup-test-*`
 * are started (and removed afterwards), and the client tools run inside them through a `tools`
 * override (`docker exec -i -e PGPASSWORD … <container> pg_dump`), which also proves that the
 * credentials travel only in the environment (`-e NAME` copies the value from docker's own
 * environment, never from its arguments). Without it every test here is skipped, with the reason.
 */

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { BackupManager } from '../src/manager.ts'
import { newArchiveId } from '../src/storage.ts'
import { backupApp, onCleanup, optionsOf } from './helpers/app.ts'
import { craft, honestManifest, innerBytes, testKeyring } from './helpers/craft.ts'

/** The same manager options in production (`APP_ENV=production`), with extra variables. */
function inProduction(
  options: ConstructorParameters<typeof BackupManager>[0],
  extra: Record<string, string>,
): BackupManager {
  return new BackupManager({
    ...options,
    environment: 'production',
    env: (n) => (n === 'APP_ENV' ? 'production' : (extra[n] ?? options.env(n))),
  })
}

const DOCKER = process.env['BACKUP_TEST_DOCKER'] === '1'
const REASON =
  'set BACKUP_TEST_DOCKER=1 to run the real-server suite in throwaway Docker containers'
const PG_ENV = [
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGPASSWORD',
  'PGSSLMODE',
  'PGCONNECT_TIMEOUT',
  'PGAPPNAME',
]

function docker(args: readonly string[], env: Record<string, string> = {}, input?: string): string {
  const result = spawnSync('docker', args, {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 180_000,
    ...(input === undefined ? {} : { input }),
  })
  if (result.status !== 0)
    throw new Error(
      `docker ${args.slice(0, 3).join(' ')} failed (${result.status}): ${result.stderr.slice(-500)}`,
    )
  return result.stdout
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 120; i += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error(`${what} did not become ready`)
}

function startContainer(name: string, image: string, env: Record<string, string>): void {
  spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8' })
  docker(['run', '-d', '--name', name, ...Object.keys(env).flatMap((k) => ['-e', k]), image], env)
  onCleanup(async () => {
    spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8' })
  })
}

function execTool(container: string, program: string, passEnv: readonly string[]): string[] {
  return ['docker', 'exec', '-i', ...passEnv.flatMap((k) => ['-e', k]), container, program]
}

describe.skipIf(!DOCKER)(`PostgreSQL 18 in Docker (${DOCKER ? 'running' : REASON})`, () => {
  it('backs up a tenancy database, refuses a filtered dump, drills with RLS checks and restores', async () => {
    const name = 'strutvane-backup-test-pg'
    const superPassword = randomBytes(12).toString('hex')
    const backupPassword = randomBytes(12).toString('hex')
    startContainer(name, 'postgres:18.7-alpine', {
      POSTGRES_PASSWORD: superPassword,
      POSTGRES_DB: 'shop',
    })
    await waitFor(
      () =>
        spawnSync('docker', ['exec', name, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1'])
          .status === 0,
      'PostgreSQL',
    )
    const psql = (sql: string): string =>
      docker(
        [
          'exec',
          '-i',
          '-e',
          'PGPASSWORD',
          name,
          'psql',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          'shop',
          '-v',
          'ON_ERROR_STOP=1',
          '-At',
        ],
        { PGPASSWORD: superPassword },
        sql,
      )
    psql(`
        CREATE ROLE app_owner LOGIN PASSWORD '${backupPassword}';
        CREATE ROLE app_runtime NOLOGIN;
        CREATE ROLE shop_backup LOGIN PASSWORD '${backupPassword}' BYPASSRLS CREATEDB;
        CREATE ROLE strutvane_drill LOGIN PASSWORD '${backupPassword}' CREATEDB BYPASSRLS;
        GRANT pg_read_all_data TO shop_backup;
        GRANT ALL ON SCHEMA public TO app_owner;
        SET ROLE app_owner;
        CREATE TABLE posts (id serial PRIMARY KEY, tenant_id uuid NOT NULL, title text NOT NULL);
        ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
        ALTER TABLE posts FORCE ROW LEVEL SECURITY;
        CREATE POLICY tenant_isolation ON posts AS RESTRICTIVE USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
        CREATE POLICY tenant_all ON posts USING (true);
        CREATE TABLE countries (code text PRIMARY KEY);
        GRANT SELECT, INSERT, UPDATE, DELETE ON posts, countries TO app_runtime;
        RESET ROLE;
        INSERT INTO posts (tenant_id, title) SELECT CASE WHEN g % 2 = 0 THEN '01937e2a-0000-7000-8000-00000000000a'::uuid ELSE '01937e2a-0000-7000-8000-00000000000b'::uuid END, 'post ' || g FROM generate_series(1, 50) g;
        INSERT INTO countries VALUES ('IN'), ('DE');
      `)
    const tools = Object.fromEntries(
      ['pg_dump', 'pg_restore', 'psql', 'createdb', 'dropdb'].map((tool) => [
        tool,
        execTool(name, tool, PG_ENV),
      ]),
    )
    const fx = await backupApp({
      seed: false,
      env: {
        DB_CONNECTION: 'pgsql',
        DB_HOST: '127.0.0.1',
        DB_PORT: '5432',
        DB_DATABASE: 'shop',
        DB_USERNAME: 'app_runtime',
        DB_SSLMODE: 'disable',
        BACKUP_DB_USERNAME: 'shop_backup',
        BACKUP_DB_PASSWORD: backupPassword,
      },
      settings: { tools },
      tenancy: { enabled: true, column: 'tenant_id' },
    })
    const options = { ...optionsOf(fx), tenancy: { enabled: true, column: 'tenant_id' } }
    const manager = new BackupManager(options)

    // The table owner is bound by FORCE RLS: pg_dump refuses instead of writing a partial dump.
    const owner = new BackupManager({
      ...options,
      env: (n) => (n === 'BACKUP_DB_USERNAME' ? 'app_owner' : fx.app.env(n)),
    })
    const refused = await owner.run().catch((e: unknown) => e)
    expect(refused).toMatchObject({ code: 'backup_tool_failed' })
    expect((refused as Error).message).toMatch(/row-level security/i)
    expect((refused as Error).message).not.toContain(backupPassword)

    const run = await manager.run()
    expect(run.manifest.database?.tool).toMatch(/^pg_dump \(PostgreSQL\) 18\./)
    await manager.verify(run.archive.id)

    const drill = await manager.drill(run.archive.id)
    expect(drill.ok).toBe(true)
    expect(drill.checks.find((c) => c.name === 'tables')?.detail).toBe('2 table(s), 52 row(s)')
    expect(drill.checks.find((c) => c.name === 'row-level security')?.ok).toBe(true)
    expect(
      psql("SELECT count(*) FROM pg_database WHERE datname LIKE 'strutvane_drill_%'").trim(),
    ).toBe('0')

    // Production: the drill needs its own connection, and a superuser one is refused.
    const drillUrl = (user: string, password: string): string =>
      `postgres://${user}:${password}@127.0.0.1:5432/postgres?sslmode=disable` // trufflehog:ignore
    const prodBackup = inProduction(options, {})
    const prodRun = await prodBackup.run()
    await expect(prodBackup.drill(prodRun.archive.id)).rejects.toMatchObject({
      code: 'backup_invalid_config',
    })
    await expect(
      inProduction(options, {
        BACKUP_DRILL_DB_URL: drillUrl('postgres', superPassword),
      }).drill(prodRun.archive.id),
    ).rejects.toMatchObject({ code: 'backup_invalid_config', message: /superuser/ })
    // Reach through roles counts too: a member of a superuser role (SET ROLE inside the dump),
    // of pg_execute_server_program (COPY … TO PROGRAM), or the owner of another database.
    psql(`
        CREATE ROLE boss SUPERUSER NOLOGIN;
        CREATE ROLE drill_member LOGIN PASSWORD '${backupPassword}' CREATEDB BYPASSRLS IN ROLE boss;
        CREATE ROLE drill_program LOGIN PASSWORD '${backupPassword}' CREATEDB BYPASSRLS;
        GRANT pg_execute_server_program TO drill_program;
        CREATE ROLE drill_owner LOGIN PASSWORD '${backupPassword}' CREATEDB BYPASSRLS;
        CREATE DATABASE other_app OWNER drill_owner;
        CREATE ROLE drill_signal LOGIN PASSWORD '${backupPassword}' CREATEDB BYPASSRLS;
        GRANT pg_signal_backend TO drill_signal;
      `)
    for (const user of ['drill_member', 'drill_program', 'drill_owner', 'drill_signal'])
      await expect(
        inProduction(options, {
          BACKUP_DRILL_DB_URL: drillUrl(user, backupPassword),
        }).drill(prodRun.archive.id),
        user,
      ).rejects.toMatchObject({ code: 'backup_invalid_config', message: /must own no database/ })
    const limited = await inProduction(options, {
      BACKUP_DRILL_DB_URL: drillUrl('strutvane_drill', backupPassword),
    }).drill(prodRun.archive.id)
    expect(limited.ok).toBe(true)
    expect(limited.checks.find((c) => c.name === 'row-level security')?.ok).toBe(true)
    expect(
      psql("SELECT count(*) FROM pg_database WHERE datname LIKE 'strutvane_drill_%'").trim(),
    ).toBe('0')

    psql('DELETE FROM posts WHERE id > 10; DROP TABLE countries;')
    const superuser = new BackupManager({
      ...options,
      env: (n) =>
        n === 'BACKUP_DB_USERNAME'
          ? 'postgres'
          : n === 'BACKUP_DB_PASSWORD'
            ? superPassword
            : fx.app.env(n),
    })
    await superuser.restore(run.archive.id, {
      force: true,
      confirmation: `restore ${run.archive.id}`,
    })
    expect(psql('SELECT count(*) FROM posts').trim()).toBe('50')
    expect(psql('SELECT count(*) FROM countries').trim()).toBe('2')
    expect(
      psql(
        "SELECT relrowsecurity::text || relforcerowsecurity::text FROM pg_class WHERE relname = 'posts'",
      ).trim(),
    ).toBe('truetrue')
    expect(
      psql("SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 'posts'").trim(),
    ).toBe('app_owner')
    expect(fx.logger.text()).not.toContain(backupPassword)
  }, 300_000)
})

for (const flavour of [
  {
    engine: 'mysql' as const,
    image: 'mysql:8.4',
    dump: 'mysqldump',
    client: 'mysql',
    root: 'MYSQL_ROOT_PASSWORD',
  },
  {
    engine: 'mariadb' as const,
    image: 'mariadb:11.4',
    dump: 'mariadb-dump',
    client: 'mariadb',
    root: 'MARIADB_ROOT_PASSWORD',
  },
])
  describe.skipIf(!DOCKER)(`${flavour.image} in Docker (${DOCKER ? 'running' : REASON})`, () => {
    it('backs up, verifies, drills and restores', async () => {
      const name = `strutvane-backup-test-${flavour.engine}`
      const password = randomBytes(12).toString('hex')
      startContainer(name, flavour.image, {
        [flavour.root]: password,
        MYSQL_DATABASE: 'shop',
        MARIADB_DATABASE: 'shop',
      })
      const sql = (statement: string, database = 'shop'): string =>
        docker(
          [
            'exec',
            '-i',
            '-e',
            'MYSQL_PWD',
            name,
            flavour.client,
            '-h',
            '127.0.0.1',
            '--protocol=TCP',
            '-uroot',
            '-N',
            '-B',
            database,
          ],
          { MYSQL_PWD: password },
          statement,
        )
      await waitFor(() => {
        try {
          sql('SELECT 1;')
          return true
        } catch {
          return false
        }
      }, flavour.image)
      sql(`
          CREATE TABLE posts (id INT AUTO_INCREMENT PRIMARY KEY, title VARCHAR(100) NOT NULL, body BLOB);
          INSERT INTO posts (title, body) VALUES ('one', X'00FF10'), ('two', NULL), ('three', 'x');
          CREATE TABLE tags (name VARCHAR(20) PRIMARY KEY);
          INSERT INTO tags VALUES ('a'), ('b');
        `)
      const tools = {
        [flavour.dump]: execTool(name, flavour.dump, ['MYSQL_PWD']),
        [flavour.client]: execTool(name, flavour.client, ['MYSQL_PWD']),
      }
      const fx = await backupApp({
        seed: false,
        env: {
          DB_CONNECTION: flavour.engine,
          DB_HOST: '127.0.0.1',
          DB_PORT: '3306',
          DB_DATABASE: 'shop',
          DB_USERNAME: 'root',
          DB_PASSWORD: password,
          DB_SSLMODE: 'disable',
        },
        settings: { tools },
      })
      const manager = new BackupManager(optionsOf(fx))
      const run = await manager.run()
      expect(run.manifest.database?.engine).toBe(flavour.engine)
      const drill = await manager.drill(run.archive.id)
      expect(drill.ok).toBe(true)
      expect(drill.checks.find((c) => c.name === 'tables')?.detail).toBe('2 table(s), 5 row(s)')
      expect(
        sql(
          "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name LIKE 'strutvane_drill_%';",
        ).trim(),
      ).toBe('0')
      sql('DELETE FROM posts; DROP TABLE tags;')
      await manager.restore(run.archive.id, {
        force: true,
        confirmation: `restore ${run.archive.id}`,
      })
      expect(sql('SELECT COUNT(*) FROM posts;').trim()).toBe('3')
      expect(sql("SELECT HEX(body) FROM posts WHERE title = 'one';").trim()).toBe('00FF10')
      expect(sql('SELECT COUNT(*) FROM tags;').trim()).toBe('2')

      // Production: a drill user that can see the app database is refused; one limited to
      // strutvane\_drill\_% databases passes.
      sql(`CREATE USER 'drill'@'%' IDENTIFIED BY '${password}';
           GRANT ALL ON \`strutvane\\_drill\\_%\`.* TO 'drill'@'%';`)
      const drillUrl = (user: string): string =>
        `${flavour.engine}://${user}:${password}@127.0.0.1:3306/`
      const prodBackup = inProduction(optionsOf(fx), {})
      const prodRun = await prodBackup.run()
      await expect(
        inProduction(optionsOf(fx), { BACKUP_DRILL_DB_URL: drillUrl('root') }).drill(
          prodRun.archive.id,
        ),
      ).rejects.toMatchObject({ code: 'backup_invalid_config' })
      // A role granted but not active (the dump could SET ROLE ALL), or a definer privilege (a
      // DEFINER=root routine would run as root), is refused too.
      const definer = flavour.engine === 'mariadb' ? 'SET USER' : 'SET_ANY_DEFINER'
      sql(`CREATE ROLE drill_extra;
           GRANT ALL ON shop.* TO drill_extra;
           CREATE USER 'drill_role'@'%' IDENTIFIED BY '${password}';
           GRANT ALL ON \`strutvane\\_drill\\_%\`.* TO 'drill_role'@'%';
           GRANT drill_extra TO 'drill_role'@'%';
           CREATE USER 'drill_definer'@'%' IDENTIFIED BY '${password}';
           GRANT ALL ON \`strutvane\\_drill\\_%\`.* TO 'drill_definer'@'%';
           GRANT ${definer} ON *.* TO 'drill_definer'@'%';
           CREATE USER 'drill_shutdown'@'%' IDENTIFIED BY '${password}';
           GRANT ALL ON \`strutvane\\_drill\\_%\`.* TO 'drill_shutdown'@'%';
           GRANT SHUTDOWN, RELOAD ON *.* TO 'drill_shutdown'@'%';`)
      for (const user of ['drill_role', 'drill_definer', 'drill_shutdown'])
        await expect(
          inProduction(optionsOf(fx), { BACKUP_DRILL_DB_URL: drillUrl(user) }).drill(
            prodRun.archive.id,
          ),
          user,
        ).rejects.toMatchObject({ code: 'backup_invalid_config', message: /must have no roles/ })
      const limited = await inProduction(optionsOf(fx), {
        BACKUP_DRILL_DB_URL: drillUrl('drill'),
      }).drill(prodRun.archive.id)
      expect(limited.ok).toBe(true)

      // A crafted dump with a client shell command: --binary-mode keeps the client from running it.
      const { keyring, value } = testKeyring()
      const crafted = await backupApp({
        seed: false,
        env: { ...fx.env, BACKUP_KEY: value },
        settings: { tools },
      })
      const marker = '/tmp/strutvane-backup-marker'
      const dump = Buffer.from(
        `CREATE TABLE t (id INT);\n\\! touch ${marker}\nsystem touch ${marker}\nINSERT INTO t VALUES (1);\n`,
      )
      const id = newArchiveId(new Date(crafted.clock.now()), keyring.current.id.toString('hex'))
      const entries = [{ path: 'database/dump.sql', data: dump }]
      const manifest = {
        ...honestManifest(id, entries),
        database: { engine: flavour.engine, entry: 'database/dump.sql', tool: 'x', tables: null },
      }
      await crafted
        .disk()
        .put(
          `${crafted.manager.folder}/${id}.svbak`,
          await craft(keyring, innerBytes(entries, manifest), id),
        )
      await new BackupManager(optionsOf(crafted)).drill(id).catch(() => undefined)
      expect(spawnSync('docker', ['exec', name, 'test', '-e', marker]).status).not.toBe(0)
      expect(
        sql(
          "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name LIKE 'strutvane_drill_%';",
        ).trim(),
      ).toBe('0')
      expect(fx.logger.text()).not.toContain(password)
    }, 300_000)
  })
