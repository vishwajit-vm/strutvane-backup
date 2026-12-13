/**
 * One private temp folder per operation (RFC §9).
 *
 * `mkdtemp` creates it with mode 0700 on POSIX (only this user can list or open what is inside);
 * files in it are created 0600. The caller removes it in `finally`, on success, failure, timeout
 * or abort, so no snapshot or restore copy outlives the command. Only SQLite puts data here (its
 * snapshot, drill and restore copies); PostgreSQL and MySQL dumps stream straight into the cipher.
 *
 * @module
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The prefix of every temp folder this package makes (tests look for leftovers by it). */
export const TEMP_PREFIX = 'strutvane-backup-'

/**
 * A temp folder and its removal.
 *
 * @example
 * const temp = await privateTempDir(undefined)
 * try { … } finally { await temp.remove() }
 */
export interface TempDir {
  readonly path: string
  remove(): Promise<void>
}

/**
 * Make a private temp folder under `base` (default: the OS temp folder).
 *
 * @example
 * const temp = await privateTempDir('/var/tmp')
 */
export async function privateTempDir(base: string | undefined): Promise<TempDir> {
  const path = await mkdtemp(join(base ?? tmpdir(), TEMP_PREFIX))
  return {
    path,
    remove: () => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  }
}
