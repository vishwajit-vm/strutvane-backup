---
"@strutvane/backup": patch
---

Help-text fixes. The archive ids in the `backup:verify`, `backup:restore` and `backup:extract` examples now have the real shape (`<yyyy-mm-dd-hhmmss>-<key id>-<16 hex>`; the old examples left out the key id, so the id check refused them), and a test checks every example id against the parser. `backup:run` now says archives go under an `APP_ENV` folder (`<path>/<name>/<environment>/<id>.svbak`). `backup:extract` and the `backup_extract_refused` hint no longer say an empty folder is fine: `--to` must name a folder that doesn't exist yet, as the code has always required. The README's restore guard now says plainly that an unset `APP_ENV` counts as production.
