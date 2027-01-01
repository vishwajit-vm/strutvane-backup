# @strutvane/backup

## 0.1.4

### Patch Changes

- 6723c5e: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.
- 839cfca: The `config/backup.ts` stub names the cloud-disk add-on by its new name, `@strutvane/storage` (it was `@strutvane/files`, never released). README and RFC too.

## 0.1.3

### Patch Changes

- a2fea28: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.
- a76ef9a: A missing or too-old database client tool is now a setup problem with a fix, not a crash (#26). `backup:run` on PostgreSQL asks the server its major version through the app's own connection and refuses a missing `pg_dump`, or one older than the server (PostgreSQL 18 needs `pg_dump` 18), before anything is written, naming the tools and version to install and how (including the `create-strutvane` Docker app's app container, where Debian's own client is too old). Every backup failure reaches `node strut` as a normal error with its message and hint and an exit code by kind (2 usage, 3 setup, 1 a failed run), instead of "Unexpected error … report the bug".
  
  The installer now prints the prerequisites of the first backup: the client tools and their version, a `BYPASSRLS` backup role for PostgreSQL with teams, and `node strut schedule:table` for the scheduled tasks' locks. The README has the same checklist under "Prerequisites".

## 0.1.2

### Patch Changes

- 317b3c0: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.4.0 || ^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.1

### Patch Changes

- ff24d42: `node strut backup:run` (and every other `backup:*` command) no longer answers "Unknown command". The CLI only finds package commands through `strutvane.commands` in package.json, which was missing, so the documented commands and the scheduled nightly `backup:run`, `backup:clean` and `backup:drill` all failed. The package now ships that module; each command boots the app it runs in and shuts it down afterwards. A test compares the commands with every one the README, the code and the schedule name, so they can't drift apart again.
- 67f351a: Help-text fixes. The archive ids in the `backup:verify`, `backup:restore` and `backup:extract` examples now have the real shape (`<yyyy-mm-dd-hhmmss>-<key id>-<16 hex>`; the old examples left out the key id, so the id check refused them), and a test checks every example id against the parser. `backup:run` now says archives go under an `APP_ENV` folder (`<path>/<name>/<environment>/<id>.svbak`). `backup:extract` and the `backup_extract_refused` hint no longer say an empty folder is fine: `--to` must name a folder that doesn't exist yet, as the code has always required. The README's restore guard now says plainly that an unset `APP_ENV` counts as production.

## 0.1.0

### Minor Changes

- 093b83d: First release of `@strutvane/backup`: encrypted backups of a Strutvane app's database (SQLite snapshot, `pg_dump`, `mysqldump`/`mariadb-dump`) and chosen storage paths, in the spirit of spatie/laravel-backup. Archives are streamed through AES-256-GCM (STREAM construction, a key separate from `APP_KEY`, rotation through `BACKUP_PREVIOUS_KEYS`) onto any framework storage disk, with a manifest of SHA-256 checksums. Commands: `backup:run`, `backup:list`, `backup:verify`, `backup:clean` (daily/weekly/monthly retention), `backup:drill` (restores into a throwaway target and runs sanity checks, including row-level security on PostgreSQL), `backup:restore` (guarded: `--force`, a typed phrase, and `BACKUP_ALLOW_RESTORE=true` in production), `backup:extract` and `backup:monitor`. In production, PostgreSQL/MySQL drills run only on a separate `BACKUP_DRILL_DB_URL` connection whose role is checked first. Archives live in a folder per app and environment and carry their key id in their name, so apps sharing a bucket never manage each other's backups. Runs, cleans and drills are scheduled; outcomes are domain events and logs. `node strut install:backup` writes the config, a generated `BACKUP_KEY` and the provider.
