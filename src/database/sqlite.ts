/**
 * SQLite: a consistent snapshot, a checked drill, and a restore that can be undone (RFC §4, §8).
 *
 * - **Snapshot:** `VACUUM INTO ?` from a separate read-only connection. It runs inside one read
 *   transaction, so the copy is consistent even while the app writes (WAL or rollback journal);
 *   copying the file's bytes would not be. The copy lands in the run's private temp folder (0600)
 *   and is checked (`integrity_check`) and counted (exact rows per table) before it is archived.
 * - **Drill:** the entry is written to a temp file; `integrity_check` must say `ok`,
 *   `foreign_key_check` must be empty, and every table's row count must equal the manifest's.
 * - **Restore:** the copy is written next to the database (same folder, so the final rename is
 *   atomic), checked, the current file and its `-wal`/`-shm` are moved aside to
 *   `<file>.before-restore-<stamp>-<hex>`, then the copy is renamed into place (everything moved
 *   is put back if that fails). The old file is kept. Stop the app first: a process that still
 *   has the old file open keeps writing to it, not to the restored one.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BackupError } from '../errors.ts'
import type { Manifest } from '../manifest.ts'
import type { DatabaseEngineDriver, DrillCheck, Dump, EngineContext } from './engine.ts'

/** How long a statement waits for a lock held by the app before giving up. */
const BUSY_TIMEOUT_MS = 10_000

/**
 * Write a byte stream to a new file (mode 0600; an existing file is never overwritten).
 *
 * @example
 * await writeNewFile(join(tempDir, 'copy.sqlite'), body)
 */
export async function writeNewFile(path: string, body: AsyncIterable<Uint8Array>): Promise<void> {
  await pipeline(Readable.from(body), createWriteStream(path, { flags: 'wx', mode: 0o600 }))
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/**
 * Exact row counts of every table (internal `sqlite_` tables excluded).
 *
 * @example
 * tableCounts(db) // { posts: 3, users: 1 }
 */
export function tableCounts(db: DatabaseSync): Record<string, number> {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
    )
    .all() as { name: string }[]
  const counts: Record<string, number> = {}
  for (const { name } of tables) {
    const row = db.prepare(`SELECT count(*) AS n FROM ${quoteIdentifier(name)}`).get() as
      | { n: number | bigint }
      | undefined
    counts[name] = Number(row?.n ?? 0)
  }
  return counts
}

function integrity(db: DatabaseSync): string {
  const rows = db.prepare('PRAGMA integrity_check').all() as Record<string, unknown>[]
  return rows.map((row) => String(Object.values(row)[0])).join('; ')
}

function openReadOnly(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS })
}

function sqliteFailure(
  code: 'backup_tool_failed' | 'backup_restore_failed',
  what: string,
  error: unknown,
): BackupError {
  // SQLite messages can quote data (a constraint value): keep only the error's code.
  const detail =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'error'
  return new BackupError(code, `${what} failed (${detail}).`, { cause: error })
}

/** The SQLite driver. */
export const sqliteEngine: DatabaseEngineDriver = {
  async dump(context: EngineContext): Promise<Dump> {
    const filename = context.target.filename
    if (filename === undefined || !existsSync(filename))
      throw new BackupError(
        'backup_database_unsupported',
        'The SQLite database file does not exist yet (run node strut migrate first).',
      )
    const copy = join(context.tempDir, 'snapshot.sqlite')
    let counts: Record<string, number>
    try {
      const source = openReadOnly(filename)
      try {
        source.prepare('VACUUM INTO ?').run(copy)
      } finally {
        source.close()
      }
      const snapshot = openReadOnly(copy)
      try {
        const check = integrity(snapshot)
        if (check !== 'ok')
          throw new BackupError(
            'backup_tool_failed',
            `The SQLite snapshot is damaged: ${check.slice(0, 200)}`,
          )
        counts = tableCounts(snapshot)
      } finally {
        snapshot.close()
      }
    } catch (error) {
      if (error instanceof BackupError) throw error
      throw sqliteFailure('backup_tool_failed', 'The SQLite snapshot', error)
    }
    return {
      body: createReadStream(copy),
      tool: `node:sqlite ${process.versions['sqlite'] ?? ''}`.trim(),
      tables: () => counts,
      done: async () => undefined,
    }
  },

  async drill(context, body, manifest: Manifest): Promise<readonly DrillCheck[]> {
    const path = join(context.tempDir, `drill-${randomBytes(6).toString('hex')}.sqlite`)
    await writeNewFile(path, body)
    const checks: DrillCheck[] = []
    let db: DatabaseSync
    try {
      db = openReadOnly(path)
    } catch (error) {
      throw sqliteFailure('backup_tool_failed', 'Opening the restored SQLite copy', error)
    }
    try {
      const check = integrity(db)
      checks.push({ name: 'integrity', ok: check === 'ok', detail: check.slice(0, 200) })
      const keys = db.prepare('PRAGMA foreign_key_check').all()
      checks.push({
        name: 'foreign keys',
        ok: keys.length === 0,
        detail: keys.length === 0 ? 'no violations' : `${keys.length} violation(s)`,
      })
      const counts = tableCounts(db)
      const expected = manifest.database?.tables ?? {}
      const names = new Set([...Object.keys(expected), ...Object.keys(counts)])
      const wrong = [...names].sort().filter((name) => counts[name] !== expected[name])
      checks.push({
        name: 'row counts',
        ok: wrong.length === 0,
        detail:
          wrong.length === 0
            ? `${names.size} table(s), ${Object.values(counts).reduce((a, b) => a + b, 0)} row(s), as recorded`
            : `differ for ${wrong.slice(0, 10).join(', ')}`,
      })
    } finally {
      db.close()
    }
    return checks
  },

  async restore(context, body): Promise<{ readonly detail: string }> {
    const filename = context.target.filename
    if (filename === undefined)
      throw new BackupError('backup_database_unsupported', 'The SQLite database has no file.')
    const folder = dirname(filename)
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z')
    const incoming = join(folder, `${basename(filename)}.restore-${randomBytes(6).toString('hex')}`)
    try {
      await writeNewFile(incoming, body)
      const db = openReadOnly(incoming)
      try {
        const check = integrity(db)
        if (check !== 'ok')
          throw new BackupError(
            'backup_restore_failed',
            `The restored copy is damaged: ${check.slice(0, 200)}`,
          )
      } finally {
        db.close()
      }
      // Unique, so two restores in the same second never overwrite the first one's saved copy.
      const aside = `${filename}.before-restore-${stamp}-${randomBytes(3).toString('hex')}`
      const moved: (readonly [string, string])[] = []
      try {
        if (existsSync(filename))
          for (const suffix of ['', '-wal', '-shm', '-journal'])
            if (existsSync(filename + suffix)) {
              await rename(filename + suffix, aside + suffix)
              moved.push([filename + suffix, aside + suffix])
            }
        await rename(incoming, filename)
      } catch (error) {
        // Put everything back that was moved: a failed restore must leave the app as it was.
        for (const [from, to] of moved.reverse())
          if (!existsSync(from)) await rename(to, from).catch(() => undefined)
        throw error
      }
      return {
        detail: existsSync(aside)
          ? `the previous database was kept as ${basename(aside)}`
          : 'there was no previous database',
      }
    } catch (error) {
      await rm(incoming, { force: true })
      if (error instanceof BackupError) throw error
      throw sqliteFailure('backup_restore_failed', 'Replacing the SQLite database', error)
    }
  },
}
