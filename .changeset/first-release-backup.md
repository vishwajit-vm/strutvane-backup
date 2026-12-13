---
"@strutvane/backup": minor
---

First release of `@strutvane/backup`: encrypted backups of a Strutvane app's database (SQLite snapshot, `pg_dump`, `mysqldump`/`mariadb-dump`) and chosen storage paths, in the spirit of spatie/laravel-backup. Archives are streamed through AES-256-GCM (STREAM construction, a key separate from `APP_KEY`, rotation through `BACKUP_PREVIOUS_KEYS`) onto any framework storage disk, with a manifest of SHA-256 checksums. Commands: `backup:run`, `backup:list`, `backup:verify`, `backup:clean` (daily/weekly/monthly retention), `backup:drill` (restores into a throwaway target and runs sanity checks, including row-level security on PostgreSQL), `backup:restore` (guarded: `--force`, a typed phrase, and `BACKUP_ALLOW_RESTORE=true` in production), `backup:extract` and `backup:monitor`. Runs, cleans and drills are scheduled; outcomes are domain events and logs. `node strut install:backup` writes the config, a generated `BACKUP_KEY` and the provider.
