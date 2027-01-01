# @strutvane/backup

[![npm](https://img.shields.io/npm/v/@strutvane/backup)](https://www.npmjs.com/package/@strutvane/backup)

**npm:** [`@strutvane/backup`](https://www.npmjs.com/package/@strutvane/backup) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Docs:** [strutvane-docs.vercel.app](https://strutvane-docs.vercel.app/)

Encrypted backups for a [Strutvane](https://github.com/vishwajit-vm/strutvane) app: the database and the storage paths you choose, in one archive encrypted with a key of its own, on any storage disk, with retention, verification and **restore drills** that prove a backup actually restores. In the spirit of [spatie/laravel-backup](https://github.com/spatie/laravel-backup).

| | |
|---|---|
| Package | `@strutvane/backup` (0.1.0 on npm) |
| Needs | `@strutvane/framework` `^0.4.0 \|\| ^0.5.0 \|\| ^0.6.0 \|\| ^0.7.0 \|\| ^0.8.0` (peer; `node strut install:backup` needs 0.5.0 or later, on 0.4 use `node strut add backup`); the database's client tools for PostgreSQL or MySQL/MariaDB |
| Design | [`RFC.md`](./RFC.md) (archive format in §5, threat model in §14) |
| License | MIT © Vishwajit Mall |

## Install

```bash
npm install @strutvane/backup
node strut install:backup      # config/backup.ts, a generated BACKUP_KEY in .env, the provider
```

The installer writes `config/backup.ts`, adds `BACKUP_KEY` (a fresh key, in `.env` only), `BACKUP_PREVIOUS_KEYS`, `BACKUP_DISK` and `BACKUP_ALLOW_RESTORE=false`, and the optional `BACKUP_DB_URL` and `BACKUP_DRILL_DB_URL` (empty), and lists `BackupServiceProvider` in `bootstrap/providers.ts`. Running it twice changes nothing, and it never replaces an existing `BACKUP_KEY`. Uninstalling removes `BACKUP_DISK`, `BACKUP_ALLOW_RESTORE`, `BACKUP_DB_URL` and `BACKUP_DRILL_DB_URL` from `.env` (note them first if you set the URLs), and keeps `BACKUP_KEY`, `BACKUP_PREVIOUS_KEYS`, the config file and every archive.

### Prerequisites

The installer prints this checklist too. Each item, if missing, stops the first backup:

1. **The database client tools, of the server's major version or newer**, on the machine that runs `node strut` (see "What is backed up" for the list per engine). `pg_dump` can only dump a server of its own major version or older, so a PostgreSQL 18 server needs `pg_dump` 18: `backup:run` asks the server its version and refuses a missing or older `pg_dump` with the version to install (exit code 3, `backup_tool_missing`). Check with `pg_dump --version`.
   - **In a `create-strutvane` Docker app** the tools go in the **app container** (where `node strut` runs), not the database container. The `node:24` image (Debian 12) has none, and Debian's own `postgresql-client` is version 15, too old for `postgres:18`. Add the PostgreSQL apt repository (apt.postgresql.org; the steps are on postgresql.org under Download → Linux → Debian) and install the matching client as root in the app container, for example `apt-get install -y postgresql-client-18`. An installation inside a running container is lost when it is recreated: put it in your image, or point `tools` at a client elsewhere.
   - macOS: `brew install libpq` (then put its `bin` on `PATH`, or use `tools`). Windows: the PostgreSQL installer's "Command Line Tools".
2. **PostgreSQL with teams:** a read-only backup role with `BYPASSRLS` (below, "PostgreSQL with tenancy: a backup role"). Without it `pg_dump` refuses the tenant tables.
3. **The schedule's lock table:** the scheduled tasks use `withoutOverlapping()`, so run `node strut schedule:table` and `node strut migrate` once; otherwise `schedule:run` stops with `schedule_locks_unavailable`.

> **Copy `BACKUP_KEY` somewhere safe, away from this server, now** (a password manager or a vault). Every archive is encrypted with it; without it no backup can be restored, and the day you need a backup is usually the day the server and its `.env` are gone.

## Use

```bash
node strut backup:run                 # back up now (also scheduled daily at 01:30)
node strut backup:list                # this app's archives, newest first
node strut backup:verify              # decrypt and check every byte of the newest archive
node strut backup:drill               # restore the newest archive into a throwaway copy and check it
node strut backup:clean --dry-run     # what retention would delete
node strut backup:monitor             # exit 3 when backups are too old or failing
node strut backup:restore <id> --force          # the real thing (see "Restoring")
node strut backup:extract <id> --to=recovery    # decrypt into a new folder, for a manual recovery
```

Scheduled by default (`node strut schedule:run` from cron, as for every Strutvane schedule): `backup:run` daily 01:30, `backup:clean` daily 02:30, `backup:drill` Sundays 03:30, each `onOneServer().withoutOverlapping()`.

## What is backed up

| Database | How | Needs |
|---|---|---|
| SQLite | `VACUUM INTO` a consistent snapshot (safe while the app writes), checked with `integrity_check` | nothing |
| PostgreSQL | `pg_dump --format=custom`, streamed | `pg_dump`, and for drills `pg_restore`, `psql`, `createdb`, `dropdb` (the PostgreSQL client tools, same or newer major version than the server) |
| MySQL / MariaDB | `mysqldump` / `mariadb-dump --single-transaction`, streamed | the client tools (`mysqldump`/`mysql` or `mariadb-dump`/`mariadb`) |

Plus every file under the storage prefixes you list (`storage: { local: ['invoices', 'avatars'] }`; `''` is the whole disk), read through the framework's disk API, so S3-compatible disks from `@strutvane/storage` work too. The backup folder itself is always left out. Tools that are not on `PATH` are configured as an argument array, never a shell string: `tools: { pg_dump: ['/usr/lib/postgresql/18/bin/pg_dump'] }`.

## Configuration

`config/backup.ts` (every key is checked at boot; a typo stops the boot with the setting's name):

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false`: no commands, no schedule |
| `name` | `APP_NAME` | folder name under `path` (slugged). Archives go to `<path>/<name>/<APP_ENV>/`, so environments sharing a bucket never mix |
| `disk` | `BACKUP_DISK` or `local` | where archives go. **Never a public disk** (the boot refuses). Prefer a disk on another machine |
| `path` | `backups` | key prefix on the disk |
| `database` | `true` | include the default connection |
| `storage` | `{}` | disk → key prefixes to include |
| `retention` | `{ daily: 7, weekly: 4, monthly: 6 }` | see below |
| `schedule` | `{ run: '30 1 * * *', clean: '30 2 * * *', drill: '30 3 * * 0' }` | cron per task, or `false` |
| `timeoutMinutes` | `60` | one operation's limit; tools are killed (with everything they started) when it passes |
| `monitor` | `{ maxAgeHours: 26, maxDrillAgeDays: 8 }` | what `backup:monitor` calls healthy (`maxDrillAgeDays: 0` skips drills) |
| `tools` | `{}` | program overrides (arrays) |
| `limits` | `{ maxBytes: 100 GiB, maxEntries: 1 000 000 }` | the largest archive read or written |
| `tempDirectory` | the OS temp folder | where private 0700 working folders are made |

| `.env` | Meaning |
|---|---|
| `BACKUP_KEY` | `base64:` + 32 random bytes. Never the same as `APP_KEY` (refused) |
| `BACKUP_PREVIOUS_KEYS` | retired keys, comma-separated, read-only |
| `BACKUP_DISK` | the backup disk |
| `BACKUP_ALLOW_RESTORE` | `true` allows `backup:restore` in production |
| `BACKUP_DB_URL`, or `BACKUP_DB_USERNAME` + `BACKUP_DB_PASSWORD` | a dedicated backup role (default: `DB_MIGRATION_*`, else `DB_*`) |
| `BACKUP_DRILL_DB_URL` | where PostgreSQL/MySQL drills create their throwaway database. **Required in production** (see "Drills"); elsewhere the default is the app's own server |
| `BACKUP_DB_SSLMODE`, `BACKUP_DB_SSL_CA`, `BACKUP_DB_UNSAFE_NO_TLS` (and the same with `BACKUP_DRILL_DB_`) | TLS for those two URLs, by the framework's rules for `DB_SSLMODE`; unset, the `DB_*` value applies. A server on another machine in production gets `verify-full`, and plaintext is refused unless `…_UNSAFE_NO_TLS=true` |

"Production" here means every `APP_ENV` except `local`, `development`, `dev`, `testing` and `test` (so `staging` is guarded like production).

Generate a key yourself with `node -e "console.log('base64:' + require('node:crypto').randomBytes(32).toString('base64'))"`.

### Retention

Like restic's `--keep-daily/--keep-weekly/--keep-monthly`: from newest to oldest, the newest archive of each of the last `daily` days that have archives is kept, and likewise for ISO weeks and months (UTC). An archive kept by any rule stays, and **the newest archive is always kept**, so `backup:clean` can never delete your last backup.

Only files named exactly like archives of **this** app are considered: `<time>-<key id>-<random>.svbak`, where the key id is that of `BACKUP_KEY` or a key in `BACKUP_PREVIOUS_KEYS`, dated no more than an hour ahead. Archives made with another key (another app or environment sharing the bucket) and future-dated names are ignored by `list`, `clean` and the monitor, and logged as a count. Each archive's name is authenticated with its content (the id is part of every chunk's authenticated data), so a copy of a real archive stored under another name fails at its first chunk. Before deleting anything, `clean` authenticates the start of every archive it would keep. One that fails (a planted file, a renamed copy) is ignored: it takes no retention slot, is never deleted, and is reported (`Ignored <id>` and a warning log), so it can neither push real archives out nor stop retention. If an archive can't be read at all (a storage error), nothing is deleted. The monitor authenticates the newest archive too and reports a failure as a problem; `drill` and `verify` without an id would fail on such a file, which is what you want to hear about.

Archives made with a key that is no longer in `BACKUP_KEY` or `BACKUP_PREVIOUS_KEYS` count as another app's: they are never listed or cleaned (only a warning with their count is logged). Remove a retired key only after its archives have aged out, or delete those archives by hand.

### PostgreSQL with tenancy: a backup role

With teams on, tenant tables have `FORCE ROW LEVEL SECURITY` (ADR-0007), which binds even their owner. `pg_dump` then **fails** rather than write a dump that silently holds one tenant's rows (or none). Give backups a read-only role that bypasses RLS:

```sql
CREATE ROLE shop_backup LOGIN PASSWORD '…' BYPASSRLS;
GRANT pg_read_all_data TO shop_backup;   -- PostgreSQL 14+
-- For drills on the same server: ALTER ROLE shop_backup CREATEDB;
```

and set `BACKUP_DB_USERNAME=shop_backup` / `BACKUP_DB_PASSWORD=…`. The drill checks that every table with the tenant column still has row-level security enabled, forced and a policy after the restore.

## Drills

A drill restores an archive into a throwaway target and checks it: a temp file for SQLite, a generated `strutvane_drill_<hex>` database for PostgreSQL and MySQL, dropped afterwards whatever happened.

**A dump is SQL, and a drill runs it.** Anyone who has `BACKUP_KEY` *and* write access to the backup disk can make an archive whose SQL runs with the drill's credentials (and with the restore's, on a restore). So in production a PostgreSQL/MySQL drill never runs on the app's own connection: it needs `BACKUP_DRILL_DB_URL`, and before loading anything it checks that role:

- **PostgreSQL:** the role must not be, or be a member of, a superuser or a `CREATEROLE` role, or `pg_execute_server_program`, `pg_read_server_files`, `pg_write_server_files`, `pg_signal_backend` or `pg_create_subscription` (the dump could `SET ROLE` to any role it belongs to; roles are cluster-wide, and those roles can run programs on or read the database host). It must own no database other than drill databases (an owner can alter the app's database from inside a drill), so never reuse the migration owner. It needs `CREATEDB`, and `BYPASSRLS` so the checks can count rows of tables with forced row-level security (the role owns nothing in the app's database, so this gives it nothing there):

  ```sql
  CREATE ROLE strutvane_drill LOGIN PASSWORD '…' CREATEDB BYPASSRLS;
  ```

  A separate server is better still: `BACKUP_DRILL_DB_URL=postgres://strutvane_drill:…@drill-db:5432/postgres`. <!-- trufflehog:ignore -->
- **MySQL/MariaDB:** the drill user must have no roles granted (the dump could `SET ROLE ALL`), must see no database except drill databases, and must hold no global privilege at all (only `USAGE`): `SUPER`, `FILE`, `SHUTDOWN`, `SYSTEM_VARIABLES_ADMIN`, the definer privileges (a `DEFINER=root` routine would run as root) and every other global grant reach beyond the drill database. One MySQL connection can write to every database it has rights on:

  ```sql
  CREATE USER 'strutvane_drill'@'%' IDENTIFIED BY '…';
  GRANT ALL ON `strutvane\_drill\_%`.* TO 'strutvane_drill'@'%';
  ```

This applies in every environment the package treats as production, `staging` included: a staging drill needs `BACKUP_DRILL_DB_URL` too. In `local`, `development` and `testing` a drill uses the app's own connection.

Every dump is loaded with `--binary-mode --local-infile=0`, so the `mysql`/`mariadb` client runs no client commands (`\!`, `system`, `\T`) and `LOAD DATA LOCAL` can't read files of the app's host. Keep `BACKUP_KEY` as secret as the database password.

## Restoring

A restore replaces **the whole database and the backed-up files for every tenant**; there is no per-tenant restore. It needs all of:

1. `--force`;
2. the phrase `restore <id>`, typed at the prompt or passed as `--confirm="restore <id>"`;
3. in production (any `APP_ENV` but `local`, `development`, `dev`, `testing` and `test`; unset counts as production), `BACKUP_ALLOW_RESTORE=true` in the environment, for the duration of the restore only;
4. outside local/testing, the framework's own `--i-understand` for destructive commands.

The archive is verified completely first, so a damaged or tampered archive changes nothing. Then:

- **SQLite:** the copy is checked, the current database (and its `-wal`/`-shm`) is moved aside to `database.sqlite.before-restore-<time>-<hex>` (kept: you can undo; put back if the swap fails), and the copy takes its place. **Stop the app first** (`node strut down`): a process that still has the old file open keeps writing to it.
- **PostgreSQL:** `pg_restore --clean --if-exists --single-transaction`: all or nothing. Owners and grants are restored as they were, so the app's runtime role must exist on the target server.
- **MySQL/MariaDB:** the dump through the client. DDL is not transactional on MySQL: if it fails midway the database is partly restored. When in doubt, restore into an empty database first (`BACKUP_DB_URL` pointing at it).
- **Files:** only to the disks and prefixes `config/backup.ts` `storage` lists (never into the backup folder): an archive holding anything else is refused before anything is restored. Content types are kept; a file is restored public only onto a disk that `config/filesystems.ts` marks public, otherwise private. Files created after the backup are left alone.

The archive is read twice (verify, then restore), and the second read must be the very same archive (same header, same checksums): one replaced on the disk in between fails before its database entry is complete, so the restore tool rolls back. **A restore trusts the archive's SQL** like a drill does (see "Drills").

Without a working app, `backup:extract <id> --to=<new folder>` (on any machine with the package and the key) writes the decrypted entries as plain files: `database/dump.pgdump` for `pg_restore`, `database/dump.sql` for `mysql`, `database/database.sqlite`, and `storage/<disk>/<key>`. The folder must not exist yet: it is created private (0700; on Windows it inherits the parent folder's permissions, so pick a private parent). If the extraction fails, the folder is removed again. The files are **not encrypted**; delete them when done.

## Keys and rotation

`BACKUP_KEY` is separate from `APP_KEY` so that rotating `APP_KEY` never breaks backups and a leaked `APP_KEY` doesn't open them. To rotate: put the old key first in `BACKUP_PREVIOUS_KEYS`, a new one in `BACKUP_KEY`. New archives use the new key; old ones still verify and restore (`backup:verify` shows each archive's key id). Remove the old key once every archive made with it has aged out of retention.

## Monitoring and events

`backup:monitor` exits 3 when the newest backup is older than `monitor.maxAgeHours`, the last run failed, or no drill passed within `monitor.maxDrillAgeDays`. From code, `app.make(BackupManagerToken).health()` returns the same report, for example in your own `@strutvane/health` check:

```ts
import { defineCheck, HealthToken, Result } from '@strutvane/health'
import { BackupManagerToken } from '@strutvane/backup'

app.make(HealthToken).register(
  defineCheck({
    name: 'backups',
    label: 'Backups',
    async run({ make }) {
      const report = await make(BackupManagerToken).health()
      return report.ok ? Result.ok(`${report.archives} archives`) : Result.failed(report.problems.join('; '))
    },
  }),
)
```

Events on the app's event bus (no keys, passwords or contents in any payload): `backup.succeeded`, `backup.failed`, `backup.cleaned`, `backup.drill.succeeded`, `backup.drill.failed`, `backup.restored`. Listen to `backup.failed` to send a notification with the framework's notifications.

## Security

- **Encryption at rest:** AES-256-GCM in the STREAM construction (as in age): a fresh key per archive (HKDF with a random salt), an authenticated header, numbered chunks and a final-chunk flag, so any changed, reordered, cut or appended byte is detected before any of it is used. A manifest of SHA-256 checksums is checked too, and its id must match the archive's name.
- **Credentials never on a command line** (`ps` would show them): `PGPASSWORD` / `MYSQL_PWD` in the tool's environment only, and that environment holds nothing else of the app's (no `APP_KEY`, no `BACKUP_KEY`). Tool errors are scrubbed of passwords before they reach a log or a message.
- **No plaintext left behind:** PostgreSQL and MySQL dumps stream straight into the cipher. SQLite's snapshot lives in a private 0700 folder that is removed on success, failure, timeout or Ctrl+C; a failed run deletes its partial archive.
- **Strict reading:** only plain-file entries with paths of the framework's storage-key grammar (no `..`, no absolute or Windows paths, no links, folders or devices), no duplicates, limits on size and entry count while streaming (a decompression bomb stops at the limit). An archive's name must name the key in its header. `extract` writes only into a folder it creates (0700) and never overwrites or follows an existing file.
- **Verify, then act, on the same bytes:** restore, drill and extract pin the second read to the first one's header and checksums.
- **Names bound to content:** the archive id is authenticated with every chunk, so an archive can't be renamed or copied under another name (to game retention or the monitor) without failing.
- **Connections:** a `BACKUP_DB_URL`/`BACKUP_DRILL_DB_URL` that names a host goes to that host (the app's `DB_SOCKET` is not used), and the app's password is only reused for the same user. A `BACKUP_DB_URL` without a username keeps the app's user and password, even for another host: put the user in the URL if that host should get other credentials.
- **Reserved names:** the app's database may not start with `strutvane_drill_` (the prefix of throwaway drill databases).
- **Drills never touch your data:** SQLite drills use temp files; PostgreSQL/MySQL drills use a generated `strutvane_drill_*` database that is dropped afterwards, whatever happened, and in production a separate, checked drill role (see "Drills").
- **Untrusted disk contents:** `status.json` is checked field by field (a malformed or future-dated one is a monitor problem), and planted archive names are ignored (see "Retention").

## Not in 0.1

Incremental backups and point-in-time recovery, several connections at once, a second (offsite) disk per run, re-encrypting old archives, per-tenant backup or restore, a UI. See `RFC.md` §15.

## Development

```bash
npm ci
npm run ci     # Biome → tsc → Vitest with coverage → tsdown
```

SQLite suites always run. PostgreSQL and MySQL paths are covered by a stand-in tool (`test/fixtures/fake-tool.mjs`); the real-server suite (`test/servers.test.ts`: PostgreSQL 18, MySQL 8.4, MariaDB 11.4) runs with `BACKUP_TEST_DOCKER=1` (throwaway containers named `strutvane-backup-test-*`, the client tools run inside them), and otherwise skips with the reason.

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
