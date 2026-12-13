# NEXT: `feat/backup-0.1`

Branch: `feat/backup-0.1` (from `origin/main`, which held only README and LICENSE).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- RFC.md: scope, config, the `.svbak` format (STREAM over AES-256-GCM, HKDF per archive, strict reader), keys and rotation, retention, drills and the guarded restore, processes and credentials, tenancy (ADR-0007), failure scenarios, framework gaps (§13), threat model (§14).
- Implementation: `backup:run`, `list`, `verify`, `clean`, `drill`, `restore`, `extract`, `monitor`; SQLite (`VACUUM INTO`), PostgreSQL (`pg_dump -Fc`), MySQL/MariaDB (`mysqldump`/`mariadb-dump`); storage paths through the framework disk API; provider (commands, schedule, `BackupManagerToken`), installer (generated `BACKUP_KEY` in `.env` only), README.
- Tests: SQLite end to end; PostgreSQL and MySQL code paths through a stand-in tool (`test/fixtures/fake-tool.mjs`); attack-style suites (tamper, truncation, reorder, wrong key, key-id spoof, zip-slip and Windows paths, link/folder/device entries, duplicates, lying manifests, decompression bomb, credentials in argv/env/logs, restore in production, interrupted runs, hung tools and their children); fuzzed parsers; type tests.
- Real servers in throwaway Docker containers (`BACKUP_TEST_DOCKER=1 npx vitest run test/servers.test.ts`): PostgreSQL 18.7 with FORCE RLS (pg_dump refuses as the owner, passes as a BYPASSRLS role; drill checks RLS; restore keeps owners and RLS), MySQL 8.4, MariaDB 11.4.

- Security review (security-reviewer agent, 2026-12-13): no critical. Every finding was fixed with a regression test (`test/hardening.test.ts`, `test/database.test.ts`, `test/servers.test.ts`): production drills only on a checked `BACKUP_DRILL_DB_URL` role, MySQL loads with `--binary-mode --local-infile=0`, archive ids carry the key id and folders the environment, later passes pinned to the verified header and checksums, future-dated and foreign names ignored, header check before `clean` deletes, restores only to configured storage paths, TLS rules for the package's own URLs, strict `status.json`, stderr scrubbed before cutting, extract only into a new folder, a production allow-list, SQLite swap rollback, spawn by resolved path, stricter disk and database names.
- Re-review (same agent): every fix confirmed; four new items, all fixed with tests: the drill role checks now cover role membership, server-program roles, database ownership (PostgreSQL) and roles, every visible database and definer privileges (MySQL); the archive id is authenticated with every chunk and `clean`/the monitor authenticate the first chunk of what they keep; a URL that names a host drops the app's socket and another user never gets the app's password; a failed `extract` removes its folder. README: staging drills, retired keys, uninstall.
- Third pass (same agent): fixed with tests: MySQL global privileges are an allow-list (`USAGE` only); PostgreSQL also refuses `pg_signal_backend` and `pg_create_subscription`; `clean` ignores (and reports) archives that fail authentication instead of refusing to clean; the app database may not use the `strutvane_drill_` prefix; README notes on URLs without a username. Gate 3x green: 230 passed / 3 skipped, coverage 95.88 / 90.47 / 94.46 / 97.13; Docker suite 3/3.

## Results (agent-reported until the coordinator re-runs them)
- Before the review: `npm run ci` 3x green, 201 passed / 3 skipped (the Docker suite), coverage 95.78 / 88.97 / 95.05 / 97.08.
- After the first round of fixes: `npm run ci` 3x green, 225 passed / 3 skipped, coverage 95.93 / 90.47 / 94.91 / 97.18.
- After the re-review fixes: `npm run ci` 3x green, 228 passed / 3 skipped, coverage 95.87 / 90.39 / 94.66 / 97.15; Docker suite 3/3 (including the new role refusals).
- Docker suite after the fixes: 3/3 passed (PostgreSQL 18.7, MySQL 8.4, MariaDB 11.4), including production drills (refused without a drill URL and with a superuser / app-visible user, passing with a limited role) and a crafted dump with `\!`. Negative control by hand: without `--binary-mode` the `\!` line creates the marker in both clients; with it, it doesn't. No `strutvane-backup-test-*` container left.

## Not done / follow-ups
- Add a `strutvane-backup` target to strutvane-tooling `manifest.json`.
- Port RFC.md to the hub; framework issues for RFC §13 gaps (public DB settings resolver, process-tree helper, `StorageDisk.visibility`, prefix-scoped listing, ranged reads).
- 0.2 ideas: a second (offsite) disk per run, `backup:rekey`, booting the app against the drill database (`migrate:status`), per-archive key ids in `backup:list`.
- MySQL restores are not transactional (documented).
- Outside production a PostgreSQL/MySQL drill still defaults to the app's own server (convenience); the role check only runs in production.
- A signing key separate from the encryption key (RFC §15.5).

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).
- Real servers: `BACKUP_TEST_DOCKER=1 npx vitest run test/servers.test.ts` (needs Docker; uses `postgres:18.7-alpine`, `mysql:8.4`, `mariadb:11.4`; removes its `strutvane-backup-test-*` containers).
