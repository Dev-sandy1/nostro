#!/usr/bin/env node
/**
 * Run examples/invoicing as a user would, from the packed packages.
 *
 *   pnpm build
 *   node scripts/check-invoicing-example.mjs
 *
 * Packs the packages the example uses, copies the example into an empty
 * directory, and installs the tarballs there. Then it runs the
 * README's commands as written, in order: `npm install`, `npm start` (in the
 * background, until it is ready), every command in the "Try it" blocks, and
 * `npm test`. It also runs the `nostro resolve` commands the app suggests, and
 * checks that the invoice they settle is updated by webhook. Finally it stops
 * `npm start` with SIGINT, as Ctrl-C would. A block preceded by
 * `<!-- not run in CI ... -->` is skipped (it needs a funded testnet account).
 * Exits non-zero on any failure.
 */
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const example = join(root, 'examples', 'invoicing')
const PACKAGES = ['core', 'store-sqlite', 'store-postgres', 'store-mysql', 'server', 'client', 'cli']
const work = mkdtempSync(join(tmpdir(), 'nostro-invoicing-'))
const dir = join(work, 'invoicing')
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const sh = (line) => execFileSync('bash', ['-euo', 'pipefail', '-c', line], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
let failed = false
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  failed ||= !ok
}

/** The README's fenced `sh` blocks, in order, as lists of commands. */
function readmeBlocks(markdown) {
  const blocks = []
  const re = /(<!--[^>]*-->\s*\n)?```sh\n([\s\S]*?)```/g
  let m
  while ((m = re.exec(markdown)) !== null) {
    const skip = m[1] !== undefined && /not run in CI/.test(m[1])
    blocks.push({ skip, commands: m[2].split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#')) })
  }
  return blocks
}

let server
try {
  // Pack, and point the copied example at the tarballs.
  const tarballs = {}
  for (const pkg of PACKAGES) {
    const pkgDir = join(root, 'packages', pkg)
    const name = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).name
    tarballs[name] = run('pnpm', ['pack', '--pack-destination', work], pkgDir).trim().split('\n').pop()
  }
  cpSync(example, dir, { recursive: true, filter: (src) => !/[/\\](node_modules|data)([/\\]|$)/.test(src) })
  // As scripts/check-packages.mjs does: install the tarballs, which become the example's dependencies.
  run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', ...Object.values(tarballs)], dir)
  check(true, 'npm installed the packed packages into a copy of the example')

  const blocks = readmeBlocks(readFileSync(join(dir, 'README.md'), 'utf8'))
  const commands = blocks.filter((b) => !b.skip).flatMap((b) => b.commands)
  check(blocks.some((b) => b.skip) && commands.includes('npm start') && commands.includes('npm test'), `the README has ${commands.length} commands to run`)

  for (const command of commands) {
    if (command === 'npm start') {
      let output = ''
      server = spawn('npm', ['start'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
      server.stdout.on('data', (c) => (output += c))
      server.stderr.on('data', (c) => (output += c))
      const until = Date.now() + 60_000
      while (!output.includes('Ready.') && server.exitCode === null && Date.now() < until) await new Promise((r) => setTimeout(r, 200))
      check(output.includes('Ready.'), 'npm start: the Horizon stand-in, nostro serve and the app are up')
      if (!output.includes('Ready.')) throw new Error(output)
      server.output = () => output
      continue
    }
    if (command === 'npm test') {
      // The smoke test starts its own copy on free ports; leave the README's running meanwhile.
      const out = sh(command)
      check(out.includes('smoke test passed'), 'npm test: the smoke test passes')
      continue
    }
    sh(command)
    check(true, command.length > 100 ? `${command.slice(0, 97)}...` : command)
  }

  // The resolve commands the app suggests run as given. The account's starting balance matches no
  // invoice, so the app leaves its reference to a person; the README says to ignore it.
  const invoices = () => JSON.parse(sh('curl -sf http://127.0.0.1:3001/invoices'))
  const exceptions = JSON.parse(sh('curl -sf http://127.0.0.1:3001/exceptions'))
  check(exceptions.length === 3, `the app lists ${exceptions.length} open exceptions, each with a resolve command`)
  for (const x of exceptions) {
    const startingBalance = x.code === 'UNEXPECTED_CREDIT' && x.amount === '100.0000000' && x.resolve.includes('<reference>')
    const command = startingBalance
      ? x.resolve.replace(/--apply <reference> --note "[^"]*"/, '--ignore --note "the account\'s starting balance"')
      : x.resolve
    sh(command)
    check(true, command)
  }
  const until = Date.now() + 30_000
  while (invoices().find((i) => i.reference === 'INV-1003')?.status !== 'settled' && Date.now() < until) await new Promise((r) => setTimeout(r, 300))
  check(invoices().find((i) => i.reference === 'INV-1003')?.status === 'settled', 'resolving the no-memo payment settles INV-1003, by webhook')
  check(JSON.parse(sh('curl -sf http://127.0.0.1:3001/exceptions')).length === 0, 'no exception is left open')

  // Ctrl-C.
  const exited = new Promise((resolve) => server.once('exit', (code, signal) => resolve(code ?? signal)))
  process.kill(-server.pid, 'SIGINT')
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 20_000))])
  // npm re-raises the SIGINT it was sent once its script has exited, so npm itself ends by that signal.
  // What matters is that start.mjs stopped nostro serve cleanly first.
  const stoppedCleanly = (code === 0 || code === 'SIGINT') && /\[nostro\] Stopped\./.test(server.output())
  check(stoppedCleanly, `Ctrl-C stops npm start cleanly (exit ${code})`)
  server = undefined
} catch (err) {
  console.log(err.stdout ?? '', err.stderr ?? '', err.message)
  if (server?.output) console.log(server.output())
  failed = true
} finally {
  if (server !== undefined && server.exitCode === null) {
    try {
      process.kill(-server.pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
  rmSync(work, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
