# RFC: `@strutvane/backup` 0.1

| | |
|---|---|
| Status | Draft (package-local; to be ported to the hub as an RFC once accepted) |
| Package | `@strutvane/backup` (repo `vishwajit-vm/strutvane-backup`) |
| Catalogue | hub `docs/research/2026-11-14-package-checklist.md` #25: "encrypted DB and storage backups with restore drills" |
| Model | spatie/laravel-backup (commands, retention, monitor), plus encryption at rest and restore drills |
| Needs | `@strutvane/framework` `^0.4.0 \|\| ^0.5.0` (peer; dev 0.5.8), nothing else at runtime |
| Date | 2026-12-13 |

## 1. Why

A Strutvane app keeps its data in one database (SQLite, PostgreSQL, MySQL or MariaDB) and its files on storage disks. Today nothing in the ecosystem makes a restorable copy of both, protects that copy, or proves that it can be restored. A backup that has never been restored is a hope, not a backup: so this package treats the **restore drill** as a first-class command, scheduled weekly by default, next to the backup itself.

## 2. Scope of 0.1

| Command | What it does |
|---|---|
| `node strut backup:run [--only=database\|storage]` | Dumps the database and the chosen storage paths into one **encrypted** archive on a storage disk. |
| `node strut backup:list` | The archives of this app, newest first: id, date, size. |
| `node strut backup:verify [<id>]` | Decrypts and checks every byte (authentication tags, per-entry SHA-256 against the manifest) without restoring anything. Default: the newest. |
| `node strut backup:clean [--dry-run]` | Deletes archives the retention policy no longer keeps (§7). Never the newest. |
| `node strut backup:drill [<id>]` | Restores into a **throwaway** target (a temp SQLite file, or a temp database) and runs sanity checks; never touches the app's database. |
| `node strut backup:restore <id> --force --confirm="restore <id>" [--only=…]` | The real restore. Refused in production unless `BACKUP_ALLOW_RESTORE=true`. |
| `node strut backup:extract <id> --to=<new folder>` | Decrypts an archive into a folder it creates (0700), for a manual recovery. |
| `node strut backup:monitor` | Exit 3 when the newest backup or drill is too old, or the last run failed (spatie's `backup:monitor`). |

Scheduling (`app.addSchedule`): `backup:run` daily 01:30, `backup:clean` daily 02:30, `backup:drill` weekly Sunday 03:30, all `onOneServer().withoutOverlapping()`; each cron is configurable or `false`.

**Not in 0.1:** incremental or differential backups, point-in-time recovery (WAL archiving / binlogs), backing up several connections at once (only the default connection), re-encrypting old archives with a new key (`backup:rekey`), a UI, notifications (apps listen to the events in §10 and use `@strutvane/framework` notifications or `@strutvane/health` themselves), per-tenant backups or restores.

## 3. Configuration

`config/backup.ts` (written by the installer; plain data so it can be cached). Every key is validated at boot; an unknown key or a wrong type stops the boot naming the setting, because a typo in a backup setting (`retension`) would otherwise quietly mean "no retention".

```ts
export default defineConfig((env) => ({
  enabled: true,
  name: env.string('APP_NAME', 'strutvane'), // folder name: <path>/<slug of name>/
  disk: env.string('BACKUP_DISK', 'local'),  // never a public disk (boot refuses)
  path: 'backups',
  database: true,                              // the default connection
  storage: { local: [] },                      // disk → key prefixes to include ([] = none, '' = whole disk)
  retention: { daily: 7, weekly: 4, monthly: 6 },
  schedule: { run: '30 1 * * *', clean: '30 2 * * *', drill: '30 3 * * 0' },
  timeoutMinutes: 60,
  monitor: { maxAgeHours: 26, maxDrillAgeDays: 8 },
  tools: {},                                   // override a dump tool: { pg_dump: ['/opt/pg18/bin/pg_dump'] }
  limits: { maxBytes: 100 * 1024 ** 3, maxEntries: 1_000_000 },
}))
```

**Secrets never enter the config tree** (it can be cached to disk by `config:cache`): the key and the database passwords are read with `app.env()` when a command runs.

| `.env` key | Meaning |
|---|---|
| `BACKUP_KEY` | The archive key: `base64:` + 32 random bytes (the installer generates one in `.env`; `.env.example` stays empty). **Must not equal `APP_KEY`** (refused). |
| `BACKUP_PREVIOUS_KEYS` | Retired keys, comma-separated: still accepted for reading, never for writing. |
| `BACKUP_DISK` | The disk archives go to. |
| `BACKUP_ALLOW_RESTORE` | `true` allows `backup:restore` in production. Anything else refuses. "Production" is every `APP_ENV` except `local`, `development`, `dev`, `testing`, `test` (fail closed: `staging`, `Production`, `live` and typos are guarded). |
| `BACKUP_DB_URL` or `BACKUP_DB_USERNAME` + `BACKUP_DB_PASSWORD` | Optional dedicated backup role. Default: `DB_MIGRATION_*` (the owner), else `DB_*`. |
| `BACKUP_DRILL_DB_URL` | Where PostgreSQL/MySQL drills create their throwaway database, with its own role. **Required in production** (§8, §14); elsewhere the default is the app's own server. |
| `BACKUP_DB_SSLMODE`, `BACKUP_DB_SSL_CA`, `BACKUP_DB_UNSAFE_NO_TLS`, and the same with `BACKUP_DRILL_DB_` | TLS for `BACKUP_DB_URL` / `BACKUP_DRILL_DB_URL`, checked by the framework's `databaseSettings()` under those prefixes, for each URL's own host; unset, the `DB_*` value applies (like `DB_MIGRATION_URL`). |

## 4. What a backup contains

| Engine | How | Why |
|---|---|---|
| SQLite | `VACUUM INTO ?` from a separate read connection (`node:sqlite`) into a private temp file, then `PRAGMA integrity_check` and per-table row counts on the copy | `VACUUM INTO` runs inside one read transaction, so the copy is a consistent snapshot even while the app writes (WAL or rollback journal). Copying the file bytes would not be. |
| PostgreSQL | `pg_dump --format=custom --no-password`, streamed from stdout | Custom format: compressed, and `pg_restore` can choose `--clean`, `--no-owner` at restore time. pg_dump runs in one repeatable-read snapshot. |
| MySQL / MariaDB | `mysqldump` / `mariadb-dump` `--single-transaction --quick --routines --triggers --events --hex-blob --no-tablespaces`, streamed | `--single-transaction` gives a consistent InnoDB snapshot without locking writers. |
| Storage | For each configured disk and prefix: `disk.list()` pages, `disk.get()` streams, through the framework's disk API (local or any driver `@strutvane/storage` adds) | Works for S3-compatible disks with no code change. The backup folder itself is always excluded. |

The settings come from the same places the app uses (`config/database.ts` over `DB_*`, framework 0.4.2 `foundation/database.ts`), then `BACKUP_DB_*` or `DB_MIGRATION_*` credentials over them (§9).

## 5. Archive format (`.svbak`, version 1)

Nothing in the format is new cryptography: it is the STREAM construction (Hoang, Reyhanitabar, Rogaway, Vizár 2015), as used by age and Tink, over AES-256-GCM, with HKDF-SHA256 key derivation.

```
header (56 bytes; header ‖ archive id (UTF-8) is the AAD of every chunk):
  "SVBACKUP" | version=1 (u8) | aead=1 AES-256-GCM (u8) | compression=1 gzip (u8) | reserved=0 (u8)
  | chunk size (u32 BE, 65 536) | key id (8 bytes) | salt (32 random bytes)
chunks: ciphertext of ≤ chunk size plaintext bytes + 16-byte GCM tag
  nonce = 11-byte big-endian chunk counter ‖ final flag (0x01 on the last chunk, else 0x00)
  file key = HKDF-SHA256(ikm = backup key, salt, info = "strutvane-backup:v1:archive")
```

- **Fresh key per archive** (random salt), so counter nonces never repeat under one key.
- **Truncation and reordering are detected:** the counter is in the nonce, the last chunk carries the final flag, and the reader refuses data after it. A file cut at a chunk boundary fails, because its new last chunk was sealed as non-final.
- **The header is authenticated** (AAD): flipping the compression byte or the key id fails the first chunk.
- **The name is authenticated too:** the archive id (its file name without `.svbak`) follows the header in every chunk's AAD, so a real archive copied or renamed under another name fails at chunk 0. Retention and the monitor rely on this (§7): they authenticate the first chunk of what they keep or report, which costs one 64 KiB read per archive.
- **Key id** = first 8 bytes of HMAC-SHA256(key, "strutvane-backup:key-id:v1"): it picks the key (§6) and reveals nothing about it.

The plaintext is gzip of a sequence of entries:

```
"SVBI" 0x01
entry:  'F' | path length (u16 BE) | path (UTF-8) | data chunks: (u32 BE length > 0, bytes)* | u32 0
end:    'E' | manifest length (u32 BE) | manifest JSON
```

Entries carry their length in chunks, so a dump of unknown size streams straight from `pg_dump` into the cipher: **no unencrypted dump is ever written to disk** for PostgreSQL and MySQL (SQLite needs its snapshot file, §9). The manifest is last, because it holds every entry's SHA-256:

```json
{ "format": "strutvane-backup", "version": 1, "id": "2026-12-13-013000-9f3a…", "createdAt": "…",
  "app": "shop", "environment": "production", "versions": { "backup": "0.1.0", "framework": "0.4.2", "node": "v24.21.0" },
  "database": { "engine": "pgsql", "entry": "database/dump.pgdump", "tool": "pg_dump (PostgreSQL) 18.1", "tables": null },
  "tenancy": { "enabled": true, "column": "tenant_id" },
  "entries": [ { "path": "database/dump.pgdump", "kind": "database", "size": 1234, "sha256": "…" },
               { "path": "storage/local/invoices/7.pdf", "kind": "file", "disk": "local", "key": "invoices/7.pdf",
                 "size": 99, "sha256": "…", "contentType": "application/pdf", "visibility": "private" } ] }
```

**Reading is strict** (verify, drill, restore, extract all use one reader): magic, version, algorithm and compression must be known; the key id must be in the keyring; every chunk must authenticate; entry paths must match `database/(database.sqlite|dump.pgdump|dump.sql)` or `storage/<disk>/<key>` with the framework's storage key rules (lowercase `[a-z0-9._=-]` segments, no `.`/`..`, no leading or trailing `/`, no backslash, no control character, ≤ 1024 bytes); an entry type other than `F` and `E` (a link, a directory, a device) is refused; no path twice; the manifest must list exactly the entries seen, with equal sizes and hashes, and its `id` must equal the archive's own id (an archive renamed over another is refused). **Limits** apply while streaming: `limits.maxBytes` for the archive object and for the decompressed total, `limits.maxEntries`, 1024-byte paths, a 64 MiB manifest: a decompression bomb stops at the limit, before anything is written.

## 6. Keys and rotation

`BACKUP_KEY` is separate from `APP_KEY` on purpose: rotating `APP_KEY` (sessions, signed URLs) must never make backups unreadable, and a leaked `APP_KEY` must not decrypt backups. Rotation:

1. Generate a new key; put the old one first in `BACKUP_PREVIOUS_KEYS`, the new one in `BACKUP_KEY`.
2. New archives use the new key; older ones still verify and restore with the previous key (the header's key id picks it).
3. Once every archive made with the old key has aged out of retention (`backup:verify <id>` shows an archive's key id), remove the old key.

**Keep a copy of the key away from the server** (a password manager, a vault): the archive is useless without it, and a lost server usually means a lost `.env`. The installer says so.

## 7. Where archives live; retention

Keys: `<path>/<name slug>/<environment>/<yyyy-mm-dd-hhmmss>-<key id>-<16 hex>.svbak` (UTC; the key id is the 16-hex id of the key that encrypted it; the random part makes two runs in one second distinct), written private through `disk.put()`. Only keys matching this exact pattern are ever read, listed or deleted: a foreign file in the folder is left alone. The header's key id must equal the name's (`backup_archive_mismatch`).

**Whose archives:** `list`, `clean`, the newest-archive pick of `verify`/`drill` and the monitor consider only archives whose key id is in the keyring (`BACKUP_KEY`, `BACKUP_PREVIOUS_KEYS`) and that are dated at most one hour ahead of the clock; the rest are ignored and logged as counts. With the environment in the folder, staging and production on one bucket never prune or monitor each other's archives, and a planted `2099-…` name can't fill every retention slot or keep the monitor green. An explicit id (`verify <id>`, `restore <id>`) is looked up among every archive-shaped key, so the reader can say *why* it can't be read.

**Before deleting anything**, `clean` reads the header of the newest archive it keeps and checks magic, version and key id: a junk file with a good name makes `clean` delete nothing (`backup_archive_invalid`).

Retention follows restic's `--keep-daily/weekly/monthly`: going from newest to oldest, keep the newest archive of each of the last `daily` days that have archives, of the last `weekly` ISO weeks, and of the last `monthly` months (UTC). An archive kept by any rule stays; the newest archive always stays, so `clean` can never delete the last backup. `--dry-run` lists what would go.

## 8. Verify, drill, restore, extract

- **verify** reads the whole archive with the strict reader and discards the data.
- **drill** = verify + restore into a throwaway target + checks:
  - SQLite: the database entry is written to a private temp file; `PRAGMA integrity_check` is `ok`, `PRAGMA foreign_key_check` is empty, and each table's row count equals the count recorded at backup time.
  - PostgreSQL: `createdb strutvane_drill_<hex>` (on `BACKUP_DRILL_DB_URL`'s server, else the app's), `pg_restore --no-owner --no-privileges --single-transaction --exit-on-error`, then a check query: tables exist; every table with the tenant column still has row-level security **enabled and forced with at least one policy** (ADR-0007); row counts per table. `dropdb --force` afterwards, whatever happened.
  - MySQL/MariaDB: `CREATE DATABASE` of a temp name, the dump through `mysql --binary-mode --local-infile=0` (no client commands such as `\!`, no `LOAD DATA LOCAL`), tables and row counts, `DROP DATABASE` afterwards.
  - **A dump is SQL and a drill runs it** with the drill connection's rights. In production a server drill therefore refuses to use the app's own connection (`BACKUP_DRILL_DB_URL` required, `backup_invalid_config`) and checks that role before loading anything: PostgreSQL, the role must not be or belong to (`pg_has_role … MEMBER`, since the dump can `SET ROLE`) a superuser, a `CREATEROLE` role, `pg_execute_server_program`, `pg_read_server_files`, `pg_write_server_files`, `pg_signal_backend` or `pg_create_subscription`, and must own (directly or through a role) no database except drill databases (an owner can `ALTER DATABASE` inside the dump's transaction); MySQL, `information_schema.APPLICABLE_ROLES` must be empty (the dump can `SET ROLE ALL`), `SCHEMATA` may show only `information_schema`, `performance_schema` and drill databases, and `USER_PRIVILEGES` may hold nothing but `USAGE` for the user (an allow-list: `SUPER`, `FILE`, `SHUTDOWN`, `SYSTEM_VARIABLES_ADMIN`, the definer privileges and any later global privilege are refused). The app's own database may not use the `strutvane_drill_` prefix, which both checks treat as throwaway. Outside production the app's server is the default, for convenience.
  - The drill target name is generated, starts with `strutvane_drill_`, and is compared with the app's database name before anything is written: equal names (impossible by construction) abort.
  - Storage entries are verified by hash, not written anywhere.
- **Verify, then act, on the same bytes:** restore, drill and extract read the archive twice. Every later pass is pinned to the first: the header bytes (key id and the random 32-byte salt, which is in every chunk's AAD) must be identical, so an archive replaced on the disk between passes fails at its header, before a single byte reaches a tool; and every entry must match the verified size and SHA-256 before its sink is ended, so a restore tool gets an error rather than a clean end of input, and rolls back.
- **restore** needs all of: `--force`; the phrase `restore <id>` typed at the prompt or passed as `--confirm`; and, in production, `BACKUP_ALLOW_RESTORE=true`. It is also a framework `destructive` command, so outside local/testing the CLI wants `--force --i-understand` too. It verifies the whole archive first (pass 1), then restores (pass 2), so a damaged archive changes nothing:
  - SQLite: the copy is written next to the database file, checked with `integrity_check`, the current file and its `-wal`/`-shm`/`-journal` are moved aside to `<file>.before-restore-<stamp>-<hex>` (kept: a restore can be undone; everything moved is put back if the final rename fails) and the copy renamed into place. The app must be stopped: a process holding the old file keeps writing to it.
  - PostgreSQL: `pg_restore --clean --if-exists --single-transaction --exit-on-error`: all or nothing. Owners and grants are kept, so the runtime role must exist on the target server (else it fails and nothing changes).
  - MySQL/MariaDB: the dump through `mysql`. Not transactional (DDL commits): a failure midway leaves a partly restored database; the README says to restore into an empty database first when in doubt.
  - Storage: only to the `(disk, prefix)` pairs of `config/backup.ts` `storage`, never into the backup folder; the manifest is checked against them after pass 1, so an archive holding anything else is refused (`backup_restore_refused`) before the database is touched. Content types are kept when they are plain MIME types; a file is restored public only onto a disk `config/filesystems.ts` marks public (an archive never makes a private disk's file world-readable). Files the backup doesn't have are kept.
  - The archive's SQL is trusted on a restore as on a drill: whoever holds `BACKUP_KEY` and can write to the backup disk can choose what a restore runs. The README says so.
- **extract** writes entries into a folder it creates (non-recursive `mkdir`, 0700; parents may be created): an existing folder, even an empty one, is refused, since it may belong to someone else or hold a link planted after any check. Each path is resolved and must stay inside it, folders are created by us, files are opened with `wx` (never following an existing link), and nothing but regular files is ever created. On any failure the folder is removed again, so no partial plaintext stays behind.

## 9. Processes, credentials, temp files

- **Credentials never reach a command line** (`ps` shows arguments to every user): PostgreSQL tools get `PGPASSWORD` (and `PGHOST`, `PGPORT`, `PGUSER`, `PGSSLMODE`, `PGSSLROOTCERT`) in the child's environment; MySQL tools get `MYSQL_PWD`. Database names, hosts and users are arguments (not secrets). A `DB_URL` is taken apart; its password goes to the environment. The child's environment is minimal (`PATH`, `SYSTEMROOT`/`TEMP` on Windows, the tool's own keys), not a copy of ours, so `APP_KEY` and `BACKUP_KEY` never reach a dump tool.
- **No shell:** tools are started with an argument array. A tool override in `tools` is an array too.
- **Timeouts:** the whole run has `timeoutMinutes`; on expiry, or Ctrl+C, the tool and **everything it started** are killed: on POSIX the child leads its own process group (`kill(-pid)`: SIGTERM, then SIGKILL after 5 s); on Windows `taskkill /T /F`.
- **Errors are bounded and scrubbed:** at most the last 4 KB of a tool's stderr is shown, with the password value (and URL credentials) replaced by `***` before it reaches an error or a log. The buffer keeps the tail plus the longest secret, scrubs it whole, and only then cuts; once bytes were dropped, the first secret-length characters are never shown (they may end a secret whose start was dropped).
- **Programs by path:** a tool is spawned by the absolute path `findProgram()` found, never by its bare name (on Windows a bare name is looked up in the current folder first).
- **Database names** a tool would misread are refused (`backup_invalid_config`): a leading `-` (an option to the MySQL tools), `=` or a `postgres://` prefix (a libpq connection string overriding the host and credentials), control characters.
- **Temp files:** one private folder per run (`mkdtemp`, mode 0700; files 0600), removed in `finally` on success, failure, timeout or abort. Only SQLite uses it for data (the `VACUUM INTO` snapshot; restore and drill copies). A run that fails after it started writing deletes its partial archive from the disk.
- **TLS:** `DB_URL` and `DB_MIGRATION_URL` use the mode the framework decided for each one's own host. `BACKUP_DB_URL` and `BACKUP_DRILL_DB_URL` go through the framework's `databaseSettings()` too, under their own prefixes, so a remote server in production gets `verify-full` by default and `disable`/`prefer` are refused unless `…_UNSAFE_NO_TLS=true`. A `BACKUP_DB_URL` without a host is refused (it would borrow the app's host while being judged as local).
- **Which role dumps:** `BACKUP_DB_*`, else `DB_MIGRATION_*` (the owner), else `DB_*`. On PostgreSQL with tenancy, tables have `FORCE ROW LEVEL SECURITY`, which binds the owner too; `pg_dump` then **fails** ("query would be affected by row-level security policy") instead of writing a partial dump. The fix is a dedicated read-only role with `BYPASSRLS` (README shows the SQL). A backup that silently holds one tenant's rows is the failure this design refuses.

## 10. Events, logs, health

Domain events on the app's `EventBusToken` (integration map: domain events), payloads without secrets:

| Event | Payload |
|---|---|
| `backup.succeeded` | `{ id, disk, key, bytes, durationMs, database, files }` |
| `backup.failed` | `{ code, message, durationMs }` |
| `backup.cleaned` | `{ deleted: string[], kept: number }` |
| `backup.drill.succeeded` / `backup.drill.failed` | `{ id, checks }` / `{ id, code, message }` |
| `backup.restored` | `{ id, database, files }` |

Logs go through the framework logger (`module: backup`): start, finish, failures with a code; never keys, passwords, URLs with credentials, or file contents. The last outcome of `run` and `drill` is kept in `<path>/<name>/<environment>/status.json` (timestamps and codes only). It lives on a disk others may write to, so it is read as untrusted input: unknown fields, a non-boolean `ok`, an unparsable date, an id that is not an archive id or a malformed code make it "unreadable", which the monitor reports as a problem, as it does a future-dated entry. `BackupManager.health()` (and `backup:monitor`) reads it with the listing (a listing that fails, e.g. without `BACKUP_KEY`, is a problem too, not a crash), so an app can register a `@strutvane/health` check in its own provider without this package depending on that one.

## 11. Tenancy (ADR-0007)

A backup is of the **whole** database and the whole disk prefixes: every tenant. A restore restores every tenant; there is no per-tenant restore in 0.1 (README says so in bold). Isolation is never weakened by a restore:

- `pg_dump` includes `ENABLE`/`FORCE ROW LEVEL SECURITY` and every policy; the PostgreSQL drill checks that each tenant table still has them after the restore.
- The real PostgreSQL restore keeps owners and grants (no `--no-owner`), so the runtime role still owns nothing.
- Tenant files keep their `tenants/<id>/` keys.

## 12. Failure scenarios

| Scenario | Behaviour |
|---|---|
| `BACKUP_KEY` missing, malformed, short or equal to `APP_KEY` | Every command refuses (`list` and `clean` too: they need the key ids to know which archives are this app's); `backup:monitor` reports it (`backup_key_missing` / `backup_key_invalid` / `backup_key_reuses_app_key`). Boot is not blocked (an app must start without its backup tooling). |
| Disk unknown or public | Boot fails (`backup_invalid_config`). |
| Dump tool missing | `backup_tool_missing`, naming the tool and the `tools` override. |
| Tool fails / times out / Ctrl+C | `backup_tool_failed` (exit code + scrubbed stderr tail) / `backup_timeout` / `backup_aborted`; the process tree is killed, the partial archive deleted, temp files removed. |
| Disk write fails | `backup_storage_failed`; temp files removed. |
| Archive tampered, truncated, swapped (also between the verify and the restore pass) | `backup_archive_tampered` / `backup_archive_mismatch`, before any byte is restored. |
| Archive names a file outside the configured storage paths | `backup_restore_refused`, before anything is restored. |
| Production drill without `BACKUP_DRILL_DB_URL`, or with a privileged drill role | `backup_invalid_config`, before any SQL is loaded. |
| Planted, foreign-key or future-dated archive names | Ignored by list, clean and the monitor (logged as counts); `clean` deletes nothing when the newest kept archive is not a real one. |
| Key not available | `backup_key_unknown`, naming the key id and `BACKUP_PREVIOUS_KEYS`. |
| Archive over a limit | `backup_archive_too_large`. |
| Restore in production without `BACKUP_ALLOW_RESTORE=true` | `backup_restore_refused`. |

## 13. Framework gaps (0.4.2; re-checked against 0.5.8)

Re-checked on 2026-12-23 against framework 0.5.8: none of items 1–5 has been added. `databaseEnv` is still internal (only `databaseSettings(env, root)` is public, as in 0.4.2), the scheduler's `killTree` is still private, and `StorageDisk` (contract and local driver) is unchanged since 0.4.2 apart from multipart uploads. The 0.5.x database changes (`DB_STATEMENT_TIMEOUT_MS`, `DB_CLIENT_CHECK_INTERVAL_MS`, `DB_RELEASE_CEILING_MS`, `DB_QUERY_CANCEL`, `DB_MAX_CANCELS`) tune the app's pools and do not change how host, user, password, URL or TLS mode are resolved, so this package's credential handling (§9) is unchanged.


1. **No public resolver for the app's database settings** (`databaseEnv` in `foundation/database.ts` is internal): this package repeats its mapping of `config/database.ts` keys over `DB_*`. Ask: export `appDatabaseSettings(app)`.
2. **No public process-tree helper**: the scheduler's tree kill (`timeout()`) is internal; this package has its own (`src/process.ts`). Ask: export it from `/console` or `/schedule`.
3. **`StorageDisk` has no visibility of its own**: whether a disk is public is read from `config/filesystems.ts`, so a disk added by a provider with `extend()` can't be checked. Ask: `StorageDisk.visibility`.
4. **Local `disk.list()` walks the whole disk for every page** and sorts in memory: fine for thousands of files, slow for millions. Ask: a streaming, prefix-scoped walk.
5. **No ranged read** on `StorageDisk` (`get(key, { start, end })`): showing each archive's key id in `backup:list` would download every archive from the start; 0.1 shows it in `backup:verify` only.
6. **Model events / schema version:** none needed in 0.1.

## 14. Threat model

| Threat | Mitigation | Test |
|---|---|---|
| Stolen archive (bucket leak) | AES-256-GCM with a key that is not on the disk and not `APP_KEY` | `crypto.test.ts`, `run.test.ts` (no plaintext in the bytes) |
| Tampered, truncated, reordered or swapped archive | STREAM construction, authenticated header, manifest hashes, manifest id = archive id | `crypto.test.ts`, `archive.test.ts` |
| Malicious archive made with a stolen key: zip-slip, symlinks, devices, duplicate paths, decompression bomb | Strict path grammar, `F`/`E` entries only, extract into a new folder with containment checks and `wx`, streaming limits | `archive.test.ts` (fuzzed), `restore.test.ts` |
| Credentials in `ps`, logs or errors | Environment-only credentials, minimal child env, scrubbed stderr, no secret in the config tree | `process.test.ts`, `database.test.ts`, `servers.test.ts` |
| Restore of the wrong data into production | `--force` + typed phrase + `BACKUP_ALLOW_RESTORE` in production (allow-list of non-production names) + framework destructive guard; verify before restore, later passes pinned to the verified header and checksums; SQLite file kept aside | `restore.test.ts`, `hardening.test.ts` |
| Archive replaced on the disk between verify and restore (storage write access, no key) | Header (salt) pinned across passes; entries checked against the verified manifest before the sink ends | `hardening.test.ts` |
| A drill that touches production | Generated `strutvane_drill_` name, compared with the app's database first; SQLite drills only write temp files | `restore.test.ts`, `database.test.ts`, `servers.test.ts` |
| A crafted archive (key + bucket write access) whose SQL runs during a scheduled drill: writes to the app database, role changes, client shell commands, reading host files | Production drills only on `BACKUP_DRILL_DB_URL` with a checked role (PG: no membership in a superuser/`CREATEROLE`/server-program role, owns no database; MySQL: no roles, sees only drill databases, no global privilege but `USAGE`); `mysql --binary-mode --local-infile=0`; future-dated names ignored, so a planted archive is not "the newest" | `database.test.ts`, `servers.test.ts` (a crafted dump with `\!`), `hardening.test.ts` |
| A crafted archive that restores files elsewhere (other disks, public disks, the backup folder) or makes private files public | Restore only to the configured `(disk, prefix)` pairs, never the backup folder; public only on public disks | `hardening.test.ts` |
| Two apps/environments on one bucket pruning or monitoring each other | Environment folder; key id in the name; only own keys considered | `hardening.test.ts` |
| Downgraded TLS on the backup or drill connection | Framework `databaseSettings()` under the package's prefixes: `verify-full` for remote servers in production | `hardening.test.ts` |
| Forged `status.json` hiding failures | Strict field checks; malformed or future-dated status is a monitor problem | `hardening.test.ts` |
| Partial backups that look complete (RLS) | pg_dump fails under RLS instead of filtering; documented `BYPASSRLS` role | `servers.test.ts` (Docker), README |
| Hung dump tool, orphaned children | Timeout + process-group / `taskkill /T` kill | `process.test.ts` |
| Plaintext left behind | One 0700 temp folder removed in `finally`; partial archive deleted | `run.test.ts` |
| Deleting backups that are not ours / the last one | Exact key pattern with a held key id, not future-dated; the newest is always kept; every archive retention would keep authenticates its first chunk under its own name before any delete; one that fails is ignored (no slot, never deleted, reported), a storage error deletes nothing | `settings.test.ts` (property test), `provider.test.ts`, `hardening.test.ts` |

## 15. Open questions

1. Should `backup:run` also back up `.env`? spatie does not; a `.env` holds the backup key, so storing it inside the archive defeats the purpose. Proposed: no.
2. A second "offsite" disk (copy each archive to two disks) like spatie's `destination.disks`: 0.2?
3. Should the drill also boot the app against the restored database and run `migrate:status`? Proposed for 0.2 (needs the framework to boot against a different connection).
4. Per-tenant export is `@strutvane/privacy`'s job; per-tenant restore is not planned.
5. Archives are authenticated with the key that also reads them, so anyone who can restore can also forge an archive (and with write access to the disk, plant one). A separate signing key (Ed25519; the private half only where `backup:run` runs, the public half wherever drills and restores run) would let those hosts read without being able to forge. Proposed for a later version, with a format version 2.
