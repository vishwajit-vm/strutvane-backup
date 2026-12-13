# CLAUDE.md: Strutvane Backup (`@strutvane/backup`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Encrypted backups for Strutvane apps (spatie/laravel-backup): the default database (SQLite snapshot, `pg_dump`, `mysqldump`/`mariadb-dump`) and chosen storage paths, streamed into one AES-256-GCM archive (STREAM construction, `BACKUP_KEY`, never `APP_KEY`) on a framework storage disk; retention, verify, restore drills, a guarded restore, extract and a monitor. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.4.0`) through its public subpaths, never on another add-on. Design: `RFC.md` (to be ported to the hub).

## Status

- 0.1 in development on `feat/backup-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Code map

See `NEXT.md` (kept current while 0.1 is built) and the module docs at the top of each `src/` file.

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. SQLite suites always run (`node:sqlite`). PostgreSQL/MySQL suites need the dump tools on `PATH`, or `BACKUP_TEST_DOCKER=1` (throwaway containers named `strutvane-backup-test-*`); otherwise they skip and say why.

## Gotchas

- Secrets (`BACKUP_KEY`, DB passwords) are read with `app.env()` when a command runs, never put in the config tree (it can be cached to disk).
- Credentials reach dump tools only through the child's environment (`PGPASSWORD`, `MYSQL_PWD`), never argv; the child env is minimal (no `APP_KEY`).
- Every read of an archive goes through the one strict reader (`src/archive.ts`): never parse entries anywhere else.
- Only keys matching the exact archive pattern are listed or deleted.
- Never log tool stderr unscrubbed, a URL with credentials, or any key.

## Boundaries (non-negotiable)

- Connections used: container tokens (`StorageManagerToken`, `EventBusToken`, `LoggerToken`, `ClockToken`), domain events (`backup.*`), console commands and schedules (`app.addCommand`, `app.addSchedule`), the installer.
