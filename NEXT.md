# NEXT: `feat/backup-0.1`

## 2026-12-23: brought up to framework 0.5.8 (`latest`)

- **Changed:** dev `@strutvane/framework` 0.4.2 → **0.5.8**; peer, `strutvane.framework` and `strutvane.compat` `^0.4.0` → `^0.4.0 || ^0.5.0`. The source needed no change: no type error, test failure or deprecation warning with 0.5.8. `^0.4.0` stays because the source is unchanged from the 0.4.2-gated branch. README, CLAUDE.md and RFC.md name the new range; `node strut install:backup` (the README's command) is a real command from framework 0.5.0 (on 0.4 it is `node strut add backup`).
- **RFC §13 gaps re-checked against 0.5.8:** none of the five exists yet (`databaseEnv` still internal, `killTree` still private, `StorageDisk` has no `visibility`, prefix-scoped streaming walk or ranged read). Nothing to swap. The 0.5.x database changes are pool tuning (`DB_STATEMENT_TIMEOUT_MS`, `DB_CLIENT_CHECK_INTERVAL_MS`, `DB_RELEASE_CEILING_MS`, `DB_QUERY_CANCEL`, `DB_MAX_CANCELS`); how host, user, password, URL and TLS are resolved is unchanged (`isLoopbackHost` moved file, same rule), so credential handling (§9) is untouched.
- **Lockfile:** every `resolved` is `https://registry.npmjs.org` (284 entries); no `file:`/`link:`.
- **Synced files:** identical to strutvane-tooling `origin/main` c7c8497 `canonical/`. tooling `manifest.json` has **no `backup` target yet** (not added here; tooling is out of scope for this branch).
- **Gate (2026-12-23, branch `feat/backup-0.1-fw058`):** `npm ci`, then `npm run ci` 3× in a row, exit 0 each: **230 passed / 3 skipped** (the Docker suite) every run, coverage 95.88 / 90.47 / 94.46 / 97.13 each run, build OK. `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- **Secrets scan (PR #1 failed `security`):** the CI secrets scan reads every commit of a PR, and this branch's history has example database URLs that were not marked. Every example credential in `src/` and `test/` (and one README line) now carries `trufflehog:ignore` on the same line; the PR is opened from a one-commit branch `feat/backup-0.1-fw058` (same tree, parent `main`), and #1 is closed in its favour. The full history stays on `feat/backup-0.1`.
- **Gate after marking (2026-12-23):** `npm ci`, then `npm run ci` 3× in a row, exit 0 each: **230 passed / 3 skipped** every run, coverage 95.88 / 90.47 / 94.46 / 97.13 each run; audit 0 vulnerabilities.
- **CI on PR #2 found a test that fails on GitHub's Windows runners (fixed):** `startTool` "gives the child only the minimal environment" asserted that the child's environment text contained no `AWS`, but the runner's `PATH` (which the child keeps) contains `AWSCLIV2`. The test now uses unique sentinel values and checks that `APP_KEY`, `BACKUP_KEY` and `AWS_SECRET_ACCESS_KEY` are absent; `childEnv` itself is unchanged (the minimal environment invariant holds). Pushed at the 03:20 deadline as `wip:` with local run 1 of 3 green (230 passed / 3 skipped, coverage unchanged); runs 2 and 3 were still running (laptop under load, ~9 min a run). GitHub CI is the other check. Note: on Windows, Node/libuv adds `HOMEDRIVE`, `HOMEPATH` and similar system variables to a child's environment; none is a secret.
- **Not run:** the real-server Docker suite (`test/servers.test.ts`): Docker Desktop's engine did not answer (`docker info` timed out after 40 s) and it is shared, so it was not restarted. Run it before the release.
- **Next:** the lead accepts the RFC (port RFC.md to the hub first) and sets up the npm trusted publisher; add the `backup` target to tooling `manifest.json`; run the Docker suite; then merge the PR, set `RELEASE_ENABLED`, then the version PR (never before).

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
