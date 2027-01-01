/**
 * What every database engine provides to the backup manager: a dump stream, a restore, and a
 * drill (a restore into a throwaway target plus checks), behind one interface, so the manager
 * never branches on the engine.
 *
 * @module
 */
import type { Manifest } from '../manifest.ts'
import type { DatabaseTarget } from './target.ts'

/**
 * What an engine needs for one operation.
 *
 * @example
 * const context: EngineContext = { target, tools: {}, signal, tempDir, tenancy: { enabled: false, column: 'tenant_id' } }
 */
export interface EngineContext {
  readonly target: DatabaseTarget
  /** `config/backup.ts` tool overrides. */
  readonly tools: Readonly<Record<string, readonly string[]>>
  /** Aborts (timeout, Ctrl+C) kill every tool started for this operation. */
  readonly signal: AbortSignal
  /** The run's private temp folder (0700), removed by the caller. */
  readonly tempDir: string
  readonly tenancy: { readonly enabled: boolean; readonly column: string }
  /** Where a drill restores to, when not the app's own server (`BACKUP_DRILL_DB_URL`). */
  readonly drillTarget?: DatabaseTarget | undefined
  /**
   * Production: before a drill loads an archive's SQL, prove the drill connection can't reach
   * beyond its throwaway database (not a superuser or `CREATEROLE` on PostgreSQL; no sight of
   * the app's database and no `SUPER`/`FILE` on MySQL). The archive's SQL is only as trusted as
   * whoever can write to the backup disk with the key.
   */
  readonly checkDrillRole?: boolean | undefined
  /** The parent environment tools are cut from (`process.env`; tests pass their own). */
  readonly parentEnv: Readonly<Record<string, string | undefined>>
  /**
   * The database server's major version, asked through the app's own connection (no client tool
   * needed), or `undefined` when unknown. PostgreSQL checks `pg_dump` against it (#26).
   */
  readonly serverMajor?: (() => Promise<number | undefined>) | undefined
}

/**
 * A database dump in progress.
 *
 * @example
 * for await (const bytes of dump.body) archive.write(bytes)
 * await dump.done()
 */
export interface Dump {
  readonly body: AsyncIterable<Uint8Array>
  /** The tool and its version, for the manifest. */
  readonly tool: string
  /** Exact row counts (SQLite), or `null`. Known once `body` was read to the end. */
  tables(): Readonly<Record<string, number>> | null
  /** Resolves when the tool exited successfully; rejects with its error otherwise. */
  done(): Promise<void>
}

/**
 * One drill check and its outcome.
 *
 * @example
 * const check: DrillCheck = { name: 'integrity', ok: true, detail: 'ok' }
 */
export interface DrillCheck {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

/**
 * A database engine.
 *
 * @example
 * const dump = await engine.dump(context)
 */
export interface DatabaseEngineDriver {
  /** Start a dump. */
  dump(context: EngineContext): Promise<Dump>
  /** Restore into a throwaway target and check it; never touches `context.target`'s data. */
  drill(
    context: EngineContext,
    body: AsyncIterable<Uint8Array>,
    manifest: Manifest,
  ): Promise<readonly DrillCheck[]>
  /** Replace the app's database with the dump. */
  restore(
    context: EngineContext,
    body: AsyncIterable<Uint8Array>,
  ): Promise<{ readonly detail: string }>
}

/**
 * The tool's argv: the `tools` override, else the plain program name.
 *
 * @example
 * toolArgv({ pg_dump: ['/opt/pg/bin/pg_dump'] }, 'pg_dump') // ['/opt/pg/bin/pg_dump']
 */
export function toolArgv(
  tools: Readonly<Record<string, readonly string[]>>,
  name: string,
): readonly string[] {
  return tools[name] ?? [name]
}

/**
 * A drill database name: generated, prefixed, never the app's.
 *
 * @example
 * drillDatabaseName(randomBytes(6)) // 'strutvane_drill_0a1b2c3d4e5f'
 */
export function drillDatabaseName(random: Buffer): string {
  return `strutvane_drill_${random.toString('hex')}`
}
