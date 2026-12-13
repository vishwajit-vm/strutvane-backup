# @strutvane/backup

Encrypted backups for a [Strutvane](https://github.com/vishwajit-vm/strutvane) app: the database and the storage paths you choose, in one archive encrypted with a key of its own, on any storage disk, with retention, verification and **restore drills** that prove a backup actually restores. In the spirit of [spatie/laravel-backup](https://github.com/spatie/laravel-backup).

| | |
|---|---|
| Package | `@strutvane/backup` (0.1 in development, not on npm yet) |
| Needs | `@strutvane/framework` `^0.4.0` (peer); the database's client tools for PostgreSQL or MySQL/MariaDB |
| Design | [`RFC.md`](./RFC.md) (archive format in §5, threat model in §14) |
| License | MIT |

## Install

```bash
npm install @strutvane/backup
node strut install:backup      # config/backup.ts, a generated BACKUP_KEY in .env, the provider
```

The installer writes `config/backup.ts`, adds `BACKUP_KEY` (a fresh key, in `.env` only), `BACKUP_PREVIOUS_KEYS`, `BACKUP_DISK` and `BACKUP_ALLOW_RESTORE=false`, and lists `BackupServiceProvider` in `bootstrap/providers.ts`. Running it twice changes nothing, and it never replaces an existing `BACKUP_KEY`.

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

Plus every file under the storage prefixes you list (`storage: { local: ['invoices', 'avatars'] }`; `''` is the whole disk), read through the framework's disk API, so S3-compatible disks from `@strutvane/files` work too. The backup folder itself is always left out. Tools that are not on `PATH` are configured as an argument array, never a shell string: `tools: { pg_dump: ['/usr/lib/postgresql/18/bin/pg_dump'] }`.

## Configuration

`config/backup.ts` (every key is checked at boot; a typo stops the boot with the setting's name):

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false`: no commands, no schedule |
| `name` | `APP_NAME` | folder name under `path` (slugged) |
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
| `BACKUP_DRILL_DB_URL` | a server for PostgreSQL/MySQL drills (default: a temporary database on the app's server) |

Generate a key yourself with `node -e "console.log('base64:' + require('node:crypto').randomBytes(32).toString('base64'))"`.

### Retention

Like restic's `--keep-daily/--keep-weekly/--keep-monthly`: from newest to oldest, the newest archive of each of the last `daily` days that have archives is kept, and likewise for ISO weeks and months (UTC). An archive kept by any rule stays, and **the newest archive is always kept**, so `backup:clean` can never delete your last backup. Only files named exactly like archives are ever deleted.

### PostgreSQL with tenancy: a backup role

With teams on, tenant tables have `FORCE ROW LEVEL SECURITY` (ADR-0007), which binds even their owner. `pg_dump` then **fails** rather than write a dump that silently holds one tenant's rows (or none). Give backups a read-only role that bypasses RLS:

```sql
CREATE ROLE shop_backup LOGIN PASSWORD '…' BYPASSRLS;
GRANT pg_read_all_data TO shop_backup;   -- PostgreSQL 14+
-- For drills on the same server: ALTER ROLE shop_backup CREATEDB;
```

and set `BACKUP_DB_USERNAME=shop_backup` / `BACKUP_DB_PASSWORD=…`. The drill checks that every table with the tenant column still has row-level security enabled, forced and a policy after the restore.

## Restoring

A restore replaces **the whole database and the backed-up files for every tenant**; there is no per-tenant restore. It needs all of:

1. `--force`;
2. the phrase `restore <id>`, typed at the prompt or passed as `--confirm="restore <id>"`;
3. in production (or with `APP_ENV` unset), `BACKUP_ALLOW_RESTORE=true` in the environment, for the duration of the restore only;
4. outside local/testing, the framework's own `--i-understand` for destructive commands.

The archive is verified completely first, so a damaged or tampered archive changes nothing. Then:

- **SQLite:** the copy is checked, the current database (and its `-wal`/`-shm`) is moved aside to `database.sqlite.before-restore-<time>` (kept: you can undo), and the copy takes its place. Stop the app first (`node strut down`).
- **PostgreSQL:** `pg_restore --clean --if-exists --single-transaction`: all or nothing. Owners and grants are restored as they were, so the app's runtime role must exist on the target server.
- **MySQL/MariaDB:** the dump through the client. DDL is not transactional on MySQL: if it fails midway the database is partly restored. When in doubt, restore into an empty database first (`BACKUP_DB_URL` pointing at it).
- **Files:** written back with their content type and visibility. Files created after the backup are left alone.

Without a working app, `backup:extract <id> --to=<new folder>` (on any machine with the package and the key) writes the decrypted entries as plain files: `database/dump.pgdump` for `pg_restore`, `database/dump.sql` for `mysql`, `database/database.sqlite`, and `storage/<disk>/<key>`. They are **not encrypted**; delete them when done.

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
- **Strict reading:** only plain-file entries with paths of the framework's storage-key grammar (no `..`, no absolute or Windows paths, no links, folders or devices), no duplicates, limits on size and entry count while streaming (a decompression bomb stops at the limit). `extract` writes only into a new or empty folder and never overwrites or follows an existing file.
- **Drills never touch your data:** SQLite drills use temp files; PostgreSQL/MySQL drills use a generated `strutvane_drill_*` database that is dropped afterwards, whatever happened.

## Not in 0.1

Incremental backups and point-in-time recovery, several connections at once, a second (offsite) disk per run, re-encrypting old archives, per-tenant backup or restore, a UI. See `RFC.md` §15.

## Development

```bash
npm ci
npm run ci     # Biome → tsc → Vitest with coverage → tsdown
```

SQLite suites always run. PostgreSQL and MySQL paths are covered by a stand-in tool (`test/fixtures/fake-tool.mjs`); the real-server suite (`test/servers.test.ts`: PostgreSQL 18, MySQL 8.4, MariaDB 11.4) runs with `BACKUP_TEST_DOCKER=1` (throwaway containers named `strutvane-backup-test-*`, the client tools run inside them), and otherwise skips with the reason.
