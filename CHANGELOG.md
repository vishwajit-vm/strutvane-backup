# @strutvane/backup

## 0.1.0

### Minor Changes

- 093b83d: First release of `@strutvane/backup`: encrypted backups of a Strutvane app's database (SQLite snapshot, `pg_dump`, `mysqldump`/`mariadb-dump`) and chosen storage paths, in the spirit of spatie/laravel-backup. Archives are streamed through AES-256-GCM (STREAM construction, a key separate from `APP_KEY`, rotation through `BACKUP_PREVIOUS_KEYS`) onto any framework storage disk, with a manifest of SHA-256 checksums. Commands: `backup:run`, `backup:list`, `backup:verify`, `backup:clean` (daily/weekly/monthly retention), `backup:drill` (restores into a throwaway target and runs sanity checks, including row-level security on PostgreSQL), `backup:restore` (guarded: `--force`, a typed phrase, and `BACKUP_ALLOW_RESTORE=true` in production), `backup:extract` and `backup:monitor`. In production, PostgreSQL/MySQL drills run only on a separate `BACKUP_DRILL_DB_URL` connection whose role is checked first. Archives live in a folder per app and environment and carry their key id in their name, so apps sharing a bucket never manage each other's backups. Runs, cleans and drills are scheduled; outcomes are domain events and logs. `node strut install:backup` writes the config, a generated `BACKUP_KEY` and the provider.
