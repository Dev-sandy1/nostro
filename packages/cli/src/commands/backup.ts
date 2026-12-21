import { copyFileSync, existsSync, renameSync } from 'node:fs'
import { resolve } from 'node:path'
import { COMMON, database, positionals } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { CliError, UsageError } from '../errors.js'
import { write } from '../io.js'
import { openStore } from '../store.js'

export const backup: Command = {
  name: 'backup',
  summary: 'Create or restore a safe SQLite database copy',
  usage: '<create|restore> <file> [options]',
  help: `Create an integrity-checked backup or restore one into the configured SQLite file.
Restore keeps the current database, WAL and shared-memory files under a timestamped name.
Only SQLite files are supported; PostgreSQL and MySQL have native dump tools instead.
${COMMON_HELP}`,
  options: { ...COMMON },
  async run(args, io) {
    const [action, file] = positionals(args, 2)
    if (action !== 'create' && action !== 'restore') throw new UsageError('backup needs create or restore')
    if (file === undefined) throw new UsageError(`backup ${action} needs a file path`)
    const db = database(args, io)
    if (/^(postgres|postgresql|mysql):\/\//i.test(db)) {
      throw new CliError('backup supports SQLite files only; use pg_dump or mysqldump for remote stores.')
    }
    const live = resolve(io.cwd, db.startsWith('sqlite:') ? db.slice('sqlite:'.length) : db)
    const source = resolve(io.cwd, file)
    if (action === 'create') {
      const opened = await openStore(db, io, { create: false }, args)
      try {
        const store = opened.store as unknown as { backup?: (path: string) => Promise<void> }
        if (store.backup === undefined) throw new CliError('backup is only available for SQLite stores')
        await store.backup(source)
      } finally {
        await opened.store.close()
      }
      await write(io.stdout, `Created SQLite backup ${source}.\n`)
      return 0
    }
    if (!existsSync(source)) throw new CliError(`No backup at ${source}.`)
    const { SqliteStore } = await import('@nostro-labs/store-sqlite')
    const check = new SqliteStore({ filename: source })
    try {
      const version = await check.schemaVersion()
      if (version.current !== version.latest) throw new CliError(`Backup schema is ${version.current}; expected ${version.latest}.`)
    } finally {
      await check.close()
    }
    const staging = `${live}.restore-${Date.now()}`
    copyFileSync(source, staging)
    const archive = `${live}.pre-restore-${Date.now()}`
    if (existsSync(live)) renameSync(live, archive)
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${live}${suffix}`)) renameSync(`${live}${suffix}`, `${archive}${suffix}`)
    }
    renameSync(staging, live)
    await write(io.stdout, `Restored ${source}; previous database kept at ${archive}.\n`)
    return 0
  },
}
