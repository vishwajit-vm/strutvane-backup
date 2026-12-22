/**
 * Running tools: no shell, a minimal environment, scrubbed and bounded errors, timeouts and
 * aborts that kill the process, stdin hand-off with backpressure, missing programs.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Channel } from '../src/channel.ts'
import {
  childEnv,
  findProgram,
  killTree,
  runToolText,
  STDERR_TAIL_BYTES,
  scrub,
  startTool,
} from '../src/process.ts'
import { tempDir } from './helpers/app.ts'

const node = process.execPath
const never = new AbortController().signal

async function* text(value: string): AsyncGenerator<Buffer> {
  yield Buffer.from(value)
}

describe('scrub', () => {
  it('replaces secrets, URL credentials and password pairs', () => {
    expect(scrub('auth failed for s3cr3t and s3cr3t', ['s3cr3t', ''])).toBe(
      'auth failed for *** and ***',
    )
    const withUrls = 'at postgres://user:pa55@db:5432/x and mysql://root@h' // trufflehog:ignore
    expect(scrub(withUrls, [])).toBe('at postgres://***@db:5432/x and mysql://***@h')
    expect(scrub('PASSWORD=abc pwd = def passwd=ghi', [])).toBe('PASSWORD=*** pwd=*** passwd=***') // trufflehog:ignore
  })
})

describe('childEnv', () => {
  it('keeps only the platform essentials plus the tool keys', () => {
    const parent = {
      PATH: '/bin',
      TMPDIR: '/tmp',
      APP_KEY: 'k',
      BACKUP_KEY: 'b',
      DB_PASSWORD: 'p',
      HOME: '/root',
    }
    expect(childEnv(parent, { PGPASSWORD: 'x' }, 'linux')).toEqual({
      PATH: '/bin',
      TMPDIR: '/tmp',
      LC_ALL: 'C',
      PGPASSWORD: 'x',
    })
    const windows = childEnv(
      { Path: 'C:\\bin', SYSTEMROOT: 'C:\\Windows', APP_KEY: 'k' },
      {},
      'win32',
    )
    expect(windows).toEqual({ Path: 'C:\\bin', SYSTEMROOT: 'C:\\Windows' })
  })
})

describe('findProgram', () => {
  it('finds programs on PATH and absolute paths, and nothing else', () => {
    expect(findProgram(node)).toBe(node)
    expect(findProgram(join(process.cwd(), 'nope.exe'))).toBeUndefined()
    expect(findProgram('strutvane-no-such-program-xyz')).toBeUndefined()
    expect(findProgram('node', { PATH: '' })).toBeUndefined()
  })
})

describe('findProgram on each platform', () => {
  it('searches PATH, and PATHEXT on Windows', () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dir, 'bin', 'pg_dump.exe'), '')
    writeFileSync(join(dir, 'bin', 'mysqldump'), '')
    mkdirSync(join(dir, 'bin', 'folder.exe'))
    const bin = join(dir, 'bin')
    expect(findProgram('pg_dump', { PATH: `;${bin}`, PATHEXT: '.COM;.EXE' }, 'win32')).toBe(
      join(bin, 'pg_dump.exe'),
    )
    expect(findProgram('pg_dump', { Path: bin }, 'win32')).toBe(join(bin, 'pg_dump.exe'))
    expect(findProgram('folder', { Path: bin }, 'win32')).toBeUndefined()
    expect(findProgram('mysqldump', { PATH: bin }, 'linux')).toBe(join(bin, 'mysqldump'))
    expect(findProgram('pg_dump', { PATH: bin }, 'linux')).toBeUndefined()
    expect(findProgram('pg_dump', {}, 'linux')).toBeUndefined()
  })
})

describe('killTree', () => {
  it.each(['linux', 'win32'] as const)(
    'kills a running child with the %s strategy',
    async (platform) => {
      const child = spawn(node, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        detached: process.platform !== 'win32',
      })
      const exited = new Promise((resolve) => child.once('exit', resolve))
      await new Promise((r) => setTimeout(r, 100))
      killTree(child, platform)
      await exited
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
      killTree(child, platform) // already gone: a no-op
    },
  )
})

describe('startTool', () => {
  it('passes arguments without a shell (metacharacters stay literal)', async () => {
    const out = await runToolText({
      argv: [
        node,
        '-e',
        'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
        '$(whoami)',
        '; rm -rf /',
        '&& echo',
        '`id`',
      ],
      env: {},
      secrets: [],
      signal: never,
    })
    expect(JSON.parse(out)).toEqual(['$(whoami)', '; rm -rf /', '&& echo', '`id`'])
  })

  it('gives the child only the minimal environment plus its own keys', async () => {
    const out = await runToolText({
      argv: [node, '-e', 'process.stdout.write(JSON.stringify(process.env))'],
      env: { PGPASSWORD: 'tool-secret' },
      secrets: [],
      signal: never,
      parentEnv: {
        ...process.env,
        APP_KEY: 'app-key-sentinel-4b1d',
        BACKUP_KEY: 'backup-key-sentinel-9c2e',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-sentinel-7f3a',
      },
    })
    const env = JSON.parse(out) as Record<string, string>
    expect(env['PGPASSWORD']).toBe('tool-secret')
    for (const name of ['APP_KEY', 'BACKUP_KEY', 'AWS_SECRET_ACCESS_KEY']) {
      expect(env[name]).toBeUndefined()
    }
    // Sentinel values, not words like "AWS": a CI runner's PATH can contain "AWSCLIV2".
    for (const value of [
      'app-key-sentinel-4b1d',
      'backup-key-sentinel-9c2e',
      'aws-secret-sentinel-7f3a',
    ]) {
      expect(out).not.toContain(value)
    }
  })

  it('reports a failure with a scrubbed, bounded stderr tail', async () => {
    const error = await runToolText({
      argv: [
        node,
        '-e',
        `process.stderr.write('x'.repeat(20000) + ' password hunter2 at postgres://u:hunter2@h/db \\u001b[31m'); process.exit(3)`, // trufflehog:ignore
      ],
      env: {},
      secrets: ['hunter2'],
      signal: never,
    }).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'backup_tool_failed' })
    const message = (error as Error).message
    expect(message).toContain('exited with code 3')
    expect(message).not.toContain('hunter2')
    expect(message).not.toContain('\u001b')
    expect(message.length).toBeLessThan(STDERR_TAIL_BYTES + 200)
  })

  it('refuses a missing program before starting anything', () => {
    expect(() =>
      startTool({ argv: ['strutvane-no-such-program-xyz'], env: {}, secrets: [], signal: never }),
    ).toThrow(expect.objectContaining({ code: 'backup_tool_missing' }))
    expect(() => startTool({ argv: [], env: {}, secrets: [], signal: never })).toThrow(
      expect.objectContaining({ code: 'backup_tool_missing' }),
    )
  })

  it('stops a hung tool at the timeout (backup_timeout) and an aborted one (backup_aborted)', async () => {
    const started = Date.now()
    await expect(
      runToolText({
        argv: [node, '-e', 'setInterval(() => {}, 1000)'],
        env: {},
        secrets: [],
        signal: AbortSignal.timeout(300),
      }),
    ).rejects.toMatchObject({ code: 'backup_timeout' })
    expect(Date.now() - started).toBeLessThan(10_000)
    const controller = new AbortController()
    const running = runToolText({
      argv: [node, '-e', 'setInterval(() => {}, 1000)'],
      env: {},
      secrets: [],
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    await expect(running).rejects.toMatchObject({ code: 'backup_aborted' })
    const aborted = new AbortController()
    aborted.abort()
    expect(() =>
      startTool({ argv: [node, '-e', ''], env: {}, secrets: [], signal: aborted.signal }),
    ).toThrow(expect.objectContaining({ code: 'backup_aborted' }))
  })

  it('refuses output larger than expected', async () => {
    await expect(
      runToolText({
        argv: [node, '-e', "process.stdout.write('y'.repeat(5000))"],
        env: {},
        secrets: [],
        signal: never,
        maxBytes: 100,
      }),
    ).rejects.toMatchObject({
      code: 'backup_tool_failed',
      message: expect.stringContaining('printed more'),
    })
  })

  it('feeds stdin, and survives a tool that stops reading early', async () => {
    const echoed = await runToolText({
      argv: [
        node,
        '-e',
        'let n=0;process.stdin.on("data",c=>n+=c.length).on("end",()=>process.stdout.write(String(n)))',
      ],
      env: {},
      secrets: [],
      signal: never,
      stdin: text('a'.repeat(100_000)),
    })
    expect(echoed).toBe('100000')
    async function* endless(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 10_000; i += 1) yield Buffer.alloc(65_536)
    }
    await expect(
      runToolText({
        argv: [node, '-e', 'process.exit(4)'],
        env: {},
        secrets: [],
        signal: never,
        stdin: endless(),
      }),
    ).rejects.toMatchObject({
      code: 'backup_tool_failed',
      message: expect.stringContaining('code 4'),
    })
  })

  it('kills the tool when its input fails, reporting the input error', async () => {
    async function* broken(): AsyncGenerator<Buffer> {
      yield Buffer.from('start')
      throw Object.assign(new Error('boom'), { name: 'BoomError' })
    }
    await expect(
      runToolText({
        argv: [node, '-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'],
        env: {},
        secrets: [],
        signal: never,
        stdin: broken(),
      }),
    ).rejects.toMatchObject({
      code: 'backup_tool_failed',
      message: expect.stringContaining('BoomError'),
    })
  })
})

describe('Channel', () => {
  it('hands bytes over with backpressure and rejects writes once the reader is gone', async () => {
    const channel = new Channel()
    const pending: Promise<void>[] = []
    for (let i = 0; i < 8; i += 1) pending.push(channel.write(Buffer.from([i])))
    const got: number[] = []
    const reading = (async () => {
      for await (const chunk of channel) {
        got.push(chunk[0] ?? -1)
        if (got.length === 3) break
      }
    })()
    await reading
    await expect(channel.write(Buffer.from([9]))).rejects.toMatchObject({ code: 'backup_aborted' })
    await expect(Promise.allSettled(pending)).resolves.toHaveLength(8)
    expect(got).toEqual([0, 1, 2])

    const failing = new Channel()
    failing.fail(new Error('reader failed'))
    await expect(
      (async () => {
        for await (const _ of failing) {
          // nothing
        }
      })(),
    ).rejects.toThrow('reader failed')
    const abandoned = new Channel()
    abandoned.abandon()
    await expect(abandoned.write(Buffer.from('x'))).rejects.toMatchObject({
      code: 'backup_aborted',
    })
  })
})
