/**
 * npm start: everything the example needs, as separate processes.
 *
 *   1. the Horizon stand-in (horizon.mjs), unless NOSTRO_HORIZON_URL points at a real one;
 *   2. nostro serve: the HTTP API, syncing and reconciling the account, and
 *      delivering signed webhooks to the app;
 *   3. the app (app.mjs).
 *
 * Ctrl-C stops all three. The databases and the generated secrets are kept in
 * INVOICING_DATA (default ./data), so a restart carries on where it left off.
 * The smoke test starts the example through this same file.
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const nostroBin = join(dirname(require.resolve('@nostro-labs/cli')), 'bin.js')

const data = resolve(process.env.INVOICING_DATA ?? join(here, 'data'))
const ports = {
  horizon: Number(process.env.HORIZON_PORT ?? 8000),
  nostro: Number(process.env.NOSTRO_PORT ?? 8080),
  app: Number(process.env.APP_PORT ?? 3001),
}
const realHorizon = process.env.NOSTRO_HORIZON_URL
const fixture = JSON.parse(readFileSync(join(here, 'fixtures', 'horizon.json'), 'utf8'))
const account = process.env.INVOICING_ACCOUNT ?? (realHorizon === undefined ? fixture.account : undefined)
if (account === undefined) {
  console.error('With NOSTRO_HORIZON_URL, set INVOICING_ACCOUNT to the G... account to receive payments on.')
  process.exit(2)
}

// Secrets are generated once and kept with the data, never on a command line.
mkdirSync(data, { recursive: true })
const secretsFile = join(data, 'secrets.json')
if (!existsSync(secretsFile)) {
  const secrets = { apiKey: randomBytes(32).toString('hex'), webhookSecret: randomBytes(32).toString('hex') }
  writeFileSync(secretsFile, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 })
}
const { apiKey, webhookSecret } = JSON.parse(readFileSync(secretsFile, 'utf8'))
const nostroDb = join(data, 'nostro.db')

const children = []
let stopping = false

function start(name, args, env) {
  const child = spawn(process.execPath, args, { cwd: here, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  const prefix = (stream, out) =>
    stream.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) if (line !== '') out.write(`[${name}] ${line}\n`)
    })
  prefix(child.stdout, process.stdout)
  prefix(child.stderr, process.stderr)
  child.on('exit', (code, signal) => {
    if (!stopping) {
      console.error(`[${name}] exited (${signal ?? code}); stopping the others`)
      stop(1)
    }
  })
  children.push(child)
  return child
}

async function ready(name, url) {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(url)).ok) return
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`${name} did not come up at ${url}`)
}

function stop(code = 0) {
  if (stopping) return
  stopping = true
  const alive = children.filter((c) => c.exitCode === null && c.signalCode === null)
  if (alive.length === 0) process.exit(code)
  let left = alive.length
  for (const c of alive) {
    c.once('exit', () => {
      if (--left === 0) process.exit(code)
    })
    c.kill('SIGTERM')
  }
  setTimeout(() => process.exit(code), 10_000).unref()
}
process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))

try {
  const horizon = realHorizon ?? `http://127.0.0.1:${ports.horizon}`
  if (realHorizon === undefined) {
    start('horizon', [join(here, 'horizon.mjs')], { HORIZON_PORT: String(ports.horizon) })
    await ready('horizon', `${horizon}/`)
  }

  execFileSync(process.execPath, [nostroBin, 'migrate', '--db', nostroDb], { stdio: ['ignore', 'ignore', 'inherit'] })
  start(
    'nostro',
    [
      nostroBin, 'serve',
      '--db', nostroDb,
      '--account', account,
      '--network', 'testnet',
      '--horizon', horizon,
      '--port', String(ports.nostro),
      '--interval', process.env.SYNC_INTERVAL ?? '2',
      '--delivery-interval', '1',
      '--shutdown-timeout', '5',
      '--webhook-url', `http://127.0.0.1:${ports.app}/webhooks/nostro`,
    ],
    { NOSTRO_API_KEYS: `default:${apiKey}`, NOSTRO_WEBHOOK_SECRET: webhookSecret },
  )
  await ready('nostro', `http://127.0.0.1:${ports.nostro}/v1/health`)

  start('app', [join(here, 'app.mjs')], {
    APP_DB: join(data, 'app.db'),
    APP_PORT: String(ports.app),
    NOSTRO_URL: `http://127.0.0.1:${ports.nostro}`,
    NOSTRO_API_KEY: apiKey,
    NOSTRO_WEBHOOK_SECRET: webhookSecret,
    INVOICING_ACCOUNT: account,
    NOSTRO_DB_PATH: relative(here, nostroDb).startsWith('..') ? nostroDb : relative(here, nostroDb),
  })
  await ready('app', `http://127.0.0.1:${ports.app}/health`)

  console.log(`
Ready. Receiving payments on ${account}${realHorizon === undefined ? ' (Horizon stand-in, offline)' : ` via ${realHorizon}`}.
  app      http://127.0.0.1:${ports.app}   (invoices, webhooks, exceptions)
  nostro   http://127.0.0.1:${ports.nostro}   (HTTP API)${realHorizon === undefined ? `\n  horizon  http://127.0.0.1:${ports.horizon}   (POST /_pay sends the next recorded payment)` : ''}
Press Ctrl-C to stop.`)
} catch (err) {
  console.error(err.message)
  stop(1)
}
