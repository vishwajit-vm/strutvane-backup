---
"@strutvane/backup": patch
---

`node strut backup:run` (and every other `backup:*` command) no longer answers "Unknown command". The CLI only finds package commands through `strutvane.commands` in package.json, which was missing, so the documented commands and the scheduled nightly `backup:run`, `backup:clean` and `backup:drill` all failed. The package now ships that module; each command boots the app it runs in and shuts it down afterwards. A test compares the commands with every one the README, the code and the schedule name, so they can't drift apart again.
