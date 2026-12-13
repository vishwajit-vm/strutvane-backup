# NEXT: `feat/backup-0.1`

Branch: `feat/backup-0.1` (from `origin/main`, which held only README and LICENSE).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- RFC.md: scope, config, the `.svbak` format (STREAM over AES-256-GCM, HKDF per archive, strict reader), keys and rotation, retention, drills and the guarded restore, processes and credentials, tenancy (ADR-0007), failure scenarios, framework gaps (§13), threat model (§14).
- Implementation: `backup:run`, `list`, `verify`, `clean`, `drill`, `restore`, `extract`, `monitor`; SQLite (`VACUUM INTO`), PostgreSQL (`pg_dump -Fc`), MySQL/MariaDB (`mysqldump`/`mariadb-dump`); storage paths through the framework disk API; provider (commands, schedule, `BackupManagerToken`), installer (generated `BACKUP_KEY` in `.env` only), README.
- Tests: SQLite end to end; PostgreSQL and MySQL code paths through a stand-in tool (`test/fixtures/fake-tool.mjs`); attack-style suites (tamper, truncation, reorder, wrong key, key-id spoof, zip-slip and Windows paths, link/folder/device entries, duplicates, lying manifests, decompression bomb, credentials in argv/env/logs, restore in production, interrupted runs, hung tools and their children); fuzzed parsers; type tests.
- Real servers in throwaway Docker containers (`BACKUP_TEST_DOCKER=1 npx vitest run test/servers.test.ts`): PostgreSQL 18.7 with FORCE RLS (pg_dump refuses as the owner, passes as a BYPASSRLS role; drill checks RLS; restore keeps owners and RLS), MySQL 8.4, MariaDB 11.4.

## Results
See the final section of this file once the gates and the security review are done.

## Not done / follow-ups
- Add a `strutvane-backup` target to strutvane-tooling `manifest.json`.
- Port RFC.md to the hub; framework issues for RFC §13 gaps (public DB settings resolver, process-tree helper, `StorageDisk.visibility`, prefix-scoped listing, ranged reads).
- 0.2 ideas: a second (offsite) disk per run, `backup:rekey`, booting the app against the drill database (`migrate:status`), per-archive key ids in `backup:list`.
- MySQL restores are not transactional (documented).

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).
- Real servers: `BACKUP_TEST_DOCKER=1 npx vitest run test/servers.test.ts` (needs Docker; uses `postgres:18.7-alpine`, `mysql:8.4`, `mariadb:11.4`; removes its `strutvane-backup-test-*` containers).
