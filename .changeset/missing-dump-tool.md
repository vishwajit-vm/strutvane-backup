---
"@strutvane/backup": patch
---

A missing or too-old database client tool is now a setup problem with a fix, not a crash (#26). `backup:run` on PostgreSQL asks the server its major version through the app's own connection and refuses a missing `pg_dump`, or one older than the server (PostgreSQL 18 needs `pg_dump` 18), before anything is written, naming the tools and version to install and how (including the `create-strutvane` Docker app's app container, where Debian's own client is too old). Every backup failure reaches `node strut` as a normal error with its message and hint and an exit code by kind (2 usage, 3 setup, 1 a failed run), instead of "Unexpected error … report the bug".

The installer now prints the prerequisites of the first backup: the client tools and their version, a `BYPASSRLS` backup role for PostgreSQL with teams, and `node strut schedule:table` for the scheduled tasks' locks. The README has the same checklist under "Prerequisites".
