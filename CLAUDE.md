# CLAUDE.md: Strutvane Backup (`@strutvane/backup`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Encrypted backups for Strutvane apps (spatie/laravel-backup): the default database (SQLite snapshot, `pg_dump`, `mysqldump`/`mariadb-dump`) and chosen storage paths, streamed into one AES-256-GCM archive (STREAM construction, `BACKUP_KEY`, never `APP_KEY`) on a framework storage disk; retention, verify, restore drills, a guarded restore, extract and a monitor. An **add-on**: depends only on `@strutvane/framework` (peer `^0.4.0 || ^0.5.0`, dev 0.5.8) through its public subpaths, never on another add-on. Design: `RFC.md` (to be ported to the hub).

## Status

- 0.1 in development on `feat/backup-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Code map

| Path | What |
|---|---|
| `src/settings.ts` | `config/backup.ts` validation (unknown keys refused) |
| `src/keys.ts` | `BACKUP_KEY` / `BACKUP_PREVIOUS_KEYS`, key ids, refusal of `APP_KEY` reuse |
| `src/crypto.ts` | Outer layer: header, STREAM over AES-256-GCM, HKDF per archive |
| `src/archive.ts` | Inner layer: entry framing, gzip, the one strict reader |
| `src/manifest.ts` | Manifest type and validation, the entry path grammar |
| `src/process.ts` | Tools: no shell, minimal env, scrubbed errors, tree kill |
| `src/channel.ts` | Push → pull hand-off with backpressure (reader → restore tool) |
| `src/database/*` | `target.ts` (which database, which credentials), `sqlite.ts`, `pgsql.ts`, `mysql.ts`; `pg-version.ts` (a missing or older `pg_dump` than the server: the version to install, #26) |
| `src/storage.ts` | Archive keys and ids, listing, storage entries |
| `src/retention.ts` | restic-style daily/weekly/monthly selection |
| `src/manager.ts` | run, list, verify, clean, drill, restore, extract, status, health |
| `src/commands.ts` | the `backup:*` commands |
| `src/cli.ts` | the `strutvane.commands` module: the same commands, each booting the app, so `node strut` finds them (A-14); `BackupError` → `CliError` with an exit code by kind (`BACKUP_EXIT`, #26) |
| `src/provider.ts` | settings, commands, schedule, `BackupManagerToken` |
| `src/installer.ts`, `src/install/*` | `node strut install:backup` |

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. SQLite suites always run (`node:sqlite`); the PostgreSQL/MySQL code paths run against a stand-in tool (`test/fixtures/fake-tool.mjs`). The real-server suite (`test/servers.test.ts`: PostgreSQL 18, MySQL 8.4, MariaDB 11.4) runs only with `BACKUP_TEST_DOCKER=1` (throwaway containers named `strutvane-backup-test-*`, removed afterwards); otherwise it skips and says why.

## Gotchas

- Secrets (`BACKUP_KEY`, DB passwords) are read with `app.env()` when a command runs, never put in the config tree (it can be cached to disk).
- Credentials reach dump tools only through the child's environment (`PGPASSWORD`, `MYSQL_PWD`), never argv; the child env is minimal (no `APP_KEY`).
- Every read of an archive goes through the one strict reader (`src/archive.ts`): never parse entries anywhere else.
- Only keys matching the exact archive pattern are listed or deleted.
- Never log tool stderr unscrubbed, a URL with credentials, or any key.
- Archive ids are `<stamp>-<key id>-<random>`; folders are `<path>/<name>/<environment>`. Only archives with a held key id, not future-dated, are "ours" (`ownArchives`); everything that picks, deletes or monitors goes through that.
- Verify-then-act operations pass the first pass (`#verifyPass`) to every later read (`pass`): same header bytes, same checksums. Never read an archive twice without it.
- A dump is SQL: drills in production need `BACKUP_DRILL_DB_URL` and the engine's role check (`checkDrillRole`); MySQL loads always use `LOAD_FLAGS`.
- `status.json` and archive names on the disk are untrusted input (`parseStatus`, `ownArchives`).
- "Production" is an allow-list of non-production names (`isProduction`): fail closed.
- `test/hardening.test.ts` holds the regression tests of the 0.1 security review, one block per class.

## Boundaries (non-negotiable)

- Connections used: container tokens (`StorageManagerToken`, `EventBusToken`, `LoggerToken`, `ClockToken`), domain events (`backup.*`), console commands and schedules (`app.addCommand`, `app.addSchedule`), the installer.
