/**
 * Running dump and restore tools safely (RFC §9).
 *
 * - **No shell:** an argument array, always. A `tools` override is an array too.
 * - **Credentials never in argv:** callers put them in `env` (`PGPASSWORD`, `MYSQL_PWD`); `ps`
 *   shows every process's arguments to every user, but another user can't read its environment.
 * - **Minimal environment:** the child gets `PATH` (and Windows' `SYSTEMROOT`, `TEMP`, `TMP`)
 *   plus the tool's own keys, never a copy of ours, so `APP_KEY`, `BACKUP_KEY` and the app's other
 *   secrets never reach a third-party program.
 * - **Timeouts and Ctrl+C kill the whole tree:** on POSIX the child leads its own process group
 *   and gets SIGTERM, then SIGKILL after {@link KILL_GRACE_MS}; on Windows `taskkill /T /F`.
 * - **Bounded, scrubbed errors:** at most the last {@link STDERR_TAIL_BYTES} of stderr is kept,
 *   with every secret value and any URL credentials replaced by `***`, before it reaches an error.
 *
 * Framework gap (RFC §13.2): the scheduler's own tree kill is internal in 0.4.2.
 *
 * @module
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { pipeline, Readable } from 'node:stream'
import { BackupError } from './errors.ts'

/** Bytes of stderr kept for an error message. */
export const STDERR_TAIL_BYTES = 4096
/** Time between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 5000

/**
 * Replace secrets in tool output: each given value, URL credentials and `password=` pairs.
 *
 * @example
 * scrub('FATAL: bad password "s3cret"', ['s3cret']) // 'FATAL: bad password "***"'
 */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) if (secret.length > 0) out = out.split(secret).join('***')
  return out
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi, '$1***@')
    .replace(/\b(password|passwd|pwd)\s*=\s*\S+/gi, '$1=***')
}

/**
 * The environment a tool starts with: the platform's essentials and `extra`, nothing else.
 *
 * @example
 * childEnv(process.env, { PGPASSWORD: password })
 */
export function childEnv(
  parent: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const keep =
    platform === 'win32'
      ? ['PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'WINDIR']
      : ['PATH', 'TMPDIR']
  const env: Record<string, string> = {}
  for (const name of keep) {
    const value = parent[name]
    if (value !== undefined) env[name] = value
  }
  if (platform !== 'win32') env['LC_ALL'] = 'C'
  return { ...env, ...extra }
}

/**
 * Where a program is, searching `PATH` (and `PATHEXT` on Windows) like the OS would, or
 * `undefined`. An absolute path is checked as given.
 *
 * @example
 * findProgram('pg_dump') // '/usr/bin/pg_dump'
 */
export function findProgram(
  file: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const isFile = (path: string): boolean => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  }
  if (isAbsolute(file)) return isFile(file) ? file : undefined
  const path = env['PATH'] ?? env['Path'] ?? ''
  const extensions =
    platform === 'win32' ? ['', ...(env['PATHEXT'] ?? '.EXE;.CMD;.BAT').split(';')] : ['']
  for (const dir of path.split(platform === 'win32' ? ';' : delimiter)) {
    if (dir === '') continue
    for (const extension of extensions) {
      const candidate = join(dir, file + extension.toLowerCase())
      if (isFile(candidate)) return candidate
      const upper = join(dir, file + extension)
      if (upper !== candidate && isFile(upper)) return upper
    }
  }
  return undefined
}

/**
 * Options for {@link startTool}.
 *
 * @example
 * startTool({ argv: ['pg_dump', '--format=custom'], env: { PGPASSWORD: pw }, secrets: [pw], signal })
 */
export interface StartToolOptions {
  /** Program and arguments. Never a secret in here. */
  readonly argv: readonly string[]
  /** The tool's own variables (added to the minimal environment). */
  readonly env: Readonly<Record<string, string>>
  /** Values to scrub from stderr. */
  readonly secrets: readonly string[]
  /** Aborting kills the process tree (a timeout reason gives `backup_timeout`). */
  readonly signal: AbortSignal
  /** Bytes to write to the tool's stdin (a restore). */
  readonly stdin?: AsyncIterable<Uint8Array>
  /** The parent environment the minimal one is cut from (tests). Default `process.env`. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>
}

/**
 * A started tool: its stdout, and `wait()`, which resolves on exit code 0.
 *
 * @example
 * const tool = startTool(options)
 * for await (const bytes of tool.stdout) archive.write(bytes)
 * await tool.wait()
 */
export interface RunningTool {
  readonly stdout: AsyncIterable<Buffer>
  /** Resolves when the tool exits with code 0; otherwise rejects with a `BackupError`. */
  wait(): Promise<void>
  /** Kill the process tree now (idempotent). */
  kill(): void
}

/**
 * Kill a child and everything it started (see the module docs). Each branch falls back to a plain
 * kill of the child when the platform's tree kill is unavailable.
 *
 * @example
 * killTree(child)
 */
export function killTree(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  const pid = child.pid
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (platform === 'win32') {
    const taskkill = join(process.env['SYSTEMROOT'] ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    const killer = spawn(
      existsSync(taskkill) ? taskkill : 'taskkill',
      ['/pid', String(pid), '/T', '/F'],
      {
        stdio: 'ignore',
        windowsHide: true,
      },
    )
    killer.on('error', () => child.kill('SIGKILL'))
    killer.on('exit', (code) => {
      if (code !== 0) child.kill('SIGKILL')
    })
    return
  }
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal)
    } catch {
      child.kill(signal)
    }
  }
  signalGroup('SIGTERM')
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signalGroup('SIGKILL')
  }, KILL_GRACE_MS)
  timer.unref()
  child.once('exit', () => clearTimeout(timer))
}

/**
 * Start a tool (see the module docs). The program must exist (`findProgram`), else
 * `backup_tool_missing`.
 *
 * @example
 * const tool = startTool({ argv: ['mysqldump', 'shop'], env: { MYSQL_PWD: pw }, secrets: [pw], signal })
 */
export function startTool(options: StartToolOptions): RunningTool {
  const [file, ...args] = options.argv
  const parentEnv = options.parentEnv ?? process.env
  const program = file === undefined ? undefined : findProgram(file, parentEnv)
  if (file === undefined || program === undefined)
    throw new BackupError('backup_tool_missing', `${file ?? '(none)'} was not found on PATH.`)
  if (options.signal.aborted) throw abortError(options.signal, file)
  // The path found above, not the bare name: on Windows a bare name is looked up in the current
  // folder first, so a planted pg_dump.exe there would run instead.
  const child = spawn(program, args, {
    env: childEnv(parentEnv, options.env),
    stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    // POSIX: lead a process group, so a kill reaches everything the tool started.
    detached: process.platform !== 'win32',
  })
  // Keep the tail plus the longest secret, so a secret is scrubbed whole before the tail is cut;
  // once bytes were dropped, the first `longest` characters may hold the end of a secret whose
  // start was dropped, so they are never shown.
  const longest = Math.max(0, ...options.secrets.map((secret) => Buffer.byteLength(secret)))
  const keep = STDERR_TAIL_BYTES + longest
  let stderr = Buffer.alloc(0)
  let dropped = false
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = Buffer.concat([stderr, chunk])
    if (stderr.length > keep * 2) {
      stderr = stderr.subarray(-keep)
      dropped = true
    }
  })
  let spawnError: Error | undefined
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', (error) => {
      spawnError = error
      resolve(null)
    })
    child.once('close', (code) => resolve(code))
  })
  const onAbort = (): void => killTree(child)
  options.signal.addEventListener('abort', onAbort, { once: true })
  let stdinError: Error | undefined
  if (options.stdin !== undefined && child.stdin !== null)
    pipeline(Readable.from(options.stdin), child.stdin, (error) => {
      // The tool closing its stdin early (it failed) surfaces as EPIPE: its exit code says why.
      if (error && (error as NodeJS.ErrnoException).code !== 'EPIPE') {
        stdinError = error
        killTree(child)
      }
    })
  const stdout = child.stdout as Readable
  return {
    stdout,
    kill: () => killTree(child),
    async wait() {
      const code = await exited
      options.signal.removeEventListener('abort', onAbort)
      if (options.signal.aborted) throw abortError(options.signal, file)
      if (stdinError !== undefined) {
        if (stdinError instanceof BackupError) throw stdinError
        throw new BackupError(
          'backup_tool_failed',
          `${file}: its input failed (${stdinError.name}).`,
          {
            cause: stdinError,
          },
        )
      }
      if (spawnError !== undefined)
        throw new BackupError(
          'backup_tool_failed',
          `${file} could not be started (${(spawnError as NodeJS.ErrnoException).code ?? spawnError.name}).`,
        )
      if (code !== 0) {
        const tail = stderrTail(stderr, dropped ? longest : 0, options.secrets)
        throw new BackupError(
          'backup_tool_failed',
          `${file} exited with code ${code ?? 'unknown'}${tail === '' ? '.' : `:\n${tail}`}`,
        )
      }
    },
  }
}

/**
 * What of a tool's stderr may be shown: scrubbed whole first, then (when the start was dropped)
 * without its first `skip` characters, then the last {@link STDERR_TAIL_BYTES} characters, as
 * printable ASCII.
 *
 * @example
 * stderrTail(Buffer.from('FATAL: password authentication failed'), 0, [password])
 */
export function stderrTail(stderr: Buffer, skip: number, secrets: readonly string[]): string {
  return scrub(stderr.toString('utf8'), secrets)
    .slice(skip)
    .slice(-STDERR_TAIL_BYTES)
    .replace(/[^\x20-\x7e\n\t]/g, '?')
    .trim()
}

function abortError(signal: AbortSignal, file: string): BackupError {
  const reason: unknown = signal.reason
  const timeout = reason instanceof Error && reason.name === 'TimeoutError'
  return timeout
    ? new BackupError('backup_timeout', `${file} did not finish in time and was stopped.`)
    : new BackupError('backup_aborted', `${file} was stopped: the run was interrupted.`)
}

/**
 * Run a tool to completion and return its stdout as text (version checks, drill queries).
 * Output above `maxBytes` is an error rather than a silently cut answer.
 *
 * @example
 * const version = await runToolText({ argv: ['pg_dump', '--version'], env: {}, secrets: [], signal })
 */
export async function runToolText(
  options: StartToolOptions & { readonly maxBytes?: number },
): Promise<string> {
  const tool = startTool(options)
  const limit = options.maxBytes ?? 4 * 1_048_576
  const parts: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of tool.stdout) {
      size += chunk.length
      if (size > limit) {
        tool.kill()
        throw new BackupError(
          'backup_tool_failed',
          `${options.argv[0]} printed more than expected.`,
        )
      }
      parts.push(chunk)
    }
  } catch (error) {
    tool.kill()
    await tool.wait().catch(() => undefined)
    throw error
  }
  await tool.wait()
  return Buffer.concat(parts).toString('utf8')
}
