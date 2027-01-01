// A stand-in for pg_dump, pg_restore, psql, createdb, dropdb, mysqldump and mysql, so the
// PostgreSQL and MySQL code paths run without servers. Started through a `tools` override:
//   [process.execPath, 'fake-tool.mjs', <record file>, <tool name>, <mode>, ...real arguments]
// It appends what it saw (arguments, environment, stdin size) to the record file as JSON lines.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'

const [record, tool, mode, ...args] = process.argv.slice(2)

async function readStdin() {
  const chunks = []
  if (process.stdin.isTTY) return Buffer.alloc(0)
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function log(extra) {
  appendFileSync(
    record,
    `${JSON.stringify({ tool, mode, args, env: process.env, pid: process.pid, ...extra })}\n`,
  )
}

if (args.includes('--version')) {
  log({})
  const versions = {
    // mode v15: Debian 12's own postgresql-client, older than a PostgreSQL 18 server (#26).
    pg_dump:
      mode === 'v15'
        ? 'pg_dump (PostgreSQL) 15.10 (Debian 15.10-0+deb12u1)'
        : 'pg_dump (PostgreSQL) 18.1',
    mysqldump:
      mode === 'mariadb'
        ? 'mysqldump from 11.4.4-MariaDB, client 10.19'
        : 'mysqldump  Ver 8.4.3 for Linux on x86_64',
    'mariadb-dump': 'mariadb-dump from 11.4.4-MariaDB, client 10.19',
  }
  process.stdout.write(`${versions[tool] ?? tool}\n`)
  process.exit(0)
}

if (mode === 'hang') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  log({ grandchild: child.pid })
  setInterval(() => {}, 1000)
} else if (mode === 'fail') {
  const stdin = tool === 'pg_restore' || tool === 'mysql' ? await readStdin() : Buffer.alloc(0)
  log({ stdin: stdin.length })
  const password = process.env.PGPASSWORD ?? process.env.MYSQL_PWD ?? ''
  process.stderr.write(
    `FATAL: password authentication failed for user "backup" (password was ${password}) at postgres://backup:${password}@db/shop\n`, // trufflehog:ignore
  )
  process.exit(2)
} else if (tool === 'pg_dump' || tool === 'mysqldump' || tool === 'mariadb-dump') {
  log({})
  const body = Buffer.alloc(300_000)
  for (let i = 0; i < body.length; i += 1) body[i] = (i * 7) % 251
  process.stdout.write(body)
  process.stdout.write(Buffer.from(`-- dump of ${tool}\n`))
} else if (tool === 'psql') {
  const script = (await readStdin()).toString()
  log({ stdin: script.length, script })
  if (script.includes('drill role check')) {
    process.stdout.write(mode === 'privileged' ? '1|0\n' : '0|0\n')
    process.exit(0)
  }
  process.stdout.write('table|public.posts|3\ntable|public.users|2\n')
  if (mode === 'unprotected') process.stdout.write('unprotected|public.posts|\n')
} else if (tool === 'mysql' || tool === 'mariadb') {
  const stdin = await readStdin()
  const text = stdin.toString()
  log({
    stdin: stdin.length,
    sha256: createHash('sha256').update(stdin).digest('hex'),
    text: text.length < 2000 ? text : '',
  })
  if (text.includes('drill role check'))
    process.stdout.write(mode === 'privileged' ? '0\t1\t0\n' : '0\t0\t0\n')
  else if (text.includes('information_schema')) process.stdout.write('posts\nusers\n')
  else if (text.includes('COUNT(*)')) process.stdout.write('3\n2\n')
} else if (tool === 'pg_restore') {
  const stdin = await readStdin()
  log({ stdin: stdin.length, sha256: createHash('sha256').update(stdin).digest('hex') })
} else {
  log({})
}
