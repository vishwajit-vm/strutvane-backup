/**
 * Reading PostgreSQL versions for the pg_dump check (#26): the tool's `--version` line and the
 * server's `server_version_num`, including the shapes Debian, Homebrew and old servers print.
 */
import { describe, expect, it } from 'vitest'
import {
  missingPgTool,
  requireToolForServer,
  serverMajor,
  toolMajor,
} from '../src/database/pg-version.ts'

describe('PostgreSQL versions', () => {
  it('reads the major version of a client tool', () => {
    expect(toolMajor('pg_dump (PostgreSQL) 18.1')).toBe(18)
    expect(toolMajor('pg_dump (PostgreSQL) 15.10 (Debian 15.10-0+deb12u1)')).toBe(15)
    expect(toolMajor('pg_dump (PostgreSQL) 17.2 (Homebrew)')).toBe(17)
    expect(toolMajor('pg_dump (PostgreSQL) 19devel')).toBeUndefined()
    expect(toolMajor('mysqldump  Ver 8.4.3 for Linux on x86_64')).toBeUndefined()
    expect(toolMajor('')).toBeUndefined()
  })

  it('reads the major version of a server', () => {
    expect(serverMajor('180001')).toBe(18)
    expect(serverMajor(150010)).toBe(15)
    expect(serverMajor('90624')).toBe(9)
    for (const bad of ['', '18', 'abc', null, undefined, '1800010000', {}])
      expect(serverMajor(bad)).toBeUndefined()
  })

  it('passes a tool of the same or a newer major, and unknown versions on either side', () => {
    for (const [line, server] of [
      ['pg_dump (PostgreSQL) 18.1', 18],
      ['pg_dump (PostgreSQL) 18.1', 16],
      ['pg_dump (PostgreSQL) 15.10', undefined],
      ['something else', 18],
    ] as const)
      expect(() => requireToolForServer('pg_dump', line, server)).not.toThrow()
  })

  it('refuses an older tool, naming both versions and the package to install', () => {
    let error: unknown
    try {
      requireToolForServer('pg_dump', 'pg_dump (PostgreSQL) 15.10', 18)
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ code: 'backup_tool_missing' })
    expect((error as Error).message).toContain('pg_dump 15 is older than the PostgreSQL 18 server')
    expect((error as Error).message).toContain('postgresql-client-18')
  })

  it('says what to install when the server version is unknown', () => {
    const error = missingPgTool('pg_dump', undefined)
    expect(error.code).toBe('backup_tool_missing')
    expect(error.message).toContain("version your server's major version or newer")
    expect(error.message).not.toContain('The database server runs')
  })
})
