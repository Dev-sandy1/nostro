/**
 * npm test: the example end to end, through the same entry point as npm start.
 *
 * Starts everything against the Horizon stand-in, creates three invoices,
 * releases three recorded payments (exact, overpaid, and with no memo), and
 * checks what the app shows. Then it checks the webhook receiver: a wrong
 * signature is refused, a late event does not move an invoice back, and one
 * event sent twice with an app restart in between changes the invoice once.
 * Exits non-zero on the first failure.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { signWebhook } from '@nostro-labs/nostro'

const here = dirname(fileURLToPath(import.meta.url))
const data = mkdtempSync(join(tmpdir(), 'nostro-invoicing-'))

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
const ports = { horizon: await freePort(), nostro: await freePort(), app: await freePort() }
const app = `http://127.0.0.1:${ports.app}`
const horizon = `http://127.0.0.1:${ports.horizon}`

let example
let output = ''
function startExample() {
  output = ''
  example = spawn(process.execPath, [join(here, 'start.mjs')], {
    cwd: here,
    env: { ...process.env, INVOICING_DATA: data, HORIZON_PORT: String(ports.horizon), NOSTRO_PORT: String(ports.nostro), APP_PORT: String(ports.app), SYNC_INTERVAL: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  example.stdout.on('data', (c) => (output += c))
  example.stderr.on('data', (c) => (output += c))
  return waitFor('the example to start', () => output.includes('Ready.') || example.exitCode !== null).then(() => {
    assert.equal(example.exitCode, null, `the example exited early:\n${output}`)
  })
}
async function stopExample() {
  const exited = new Promise((resolve) => example.once('exit', (code) => resolve(code)))
  example.kill('SIGINT')
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 15_000))])
  assert.equal(code, 0, `Ctrl-C should stop everything cleanly:\n${output}`)
}

async function waitFor(what, check, ms = 30_000) {
  const until = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}\n${output}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

const call = async (method, url, body, headers = {}) => {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
  return { status: res.status, body: await res.json() }
}
const invoice = async (reference) => (await call('GET', `${app}/invoices/${reference}`)).body
const ok = (what) => console.log(`ok   ${what}`)

/** Sign and post an event to the app as nostro would. */
function sendWebhook(event, secret) {
  const body = JSON.stringify(event)
  return call('POST', `${app}/webhooks/nostro`, body, { 'nostro-signature': signWebhook(secret, body, Math.floor(Date.now() / 1000)) })
}

try {
  await startExample()
  ok('npm start brings up the Horizon stand-in, nostro serve and the app')

  for (const [reference, amount] of [['INV-1001', '25'], ['INV-1002', '25'], ['INV-1003', '10']]) {
    const made = await call('POST', `${app}/invoices`, { reference, amount })
    assert.equal(made.status, 201, JSON.stringify(made.body))
    assert.equal(made.body.status, 'open')
    assert.equal(made.body.pay.memo, reference)
    assert.match(made.body.pay.destination, /^M[A-Z2-7]{68}$/)
  }
  ok('three invoices created; each tells the payer its memo and M... address')

  for (let i = 0; i < 3; i++) assert.equal((await call('POST', `${horizon}/_pay`)).status, 200)

  await waitFor('INV-1001 and INV-1002 to settle', async () => (await invoice('INV-1001')).status === 'settled' && (await invoice('INV-1002')).status === 'settled')
  ok('an exact payment settles INV-1001')
  // Three: the account's 100 XLM starting balance, which no invoice expects, then the two payments.
  const exceptions = await waitFor('three open exceptions', async () => {
    const list = (await call('GET', `${app}/exceptions`)).body
    return list.length >= 3 ? list : null
  })
  const funding = exceptions.find((x) => x.code === 'UNEXPECTED_CREDIT' && x.amount === '100.0000000')
  assert.ok(funding, JSON.stringify(exceptions))
  const overpaid = exceptions.find((x) => x.code === 'OVERPAYMENT')
  assert.ok(overpaid, JSON.stringify(exceptions))
  assert.equal(overpaid.invoice, 'INV-1002')
  assert.match(overpaid.resolve, /^npx nostro resolve \S+ --ignore --note ".+" --db /)
  ok('an overpayment settles INV-1002 and opens an OVERPAYMENT exception, with its resolve command')
  const noMemo = exceptions.find((x) => x.code !== 'OVERPAYMENT' && x !== funding)
  assert.ok(noMemo, JSON.stringify(exceptions))
  assert.equal(noMemo.amount, '10.0000000')
  assert.match(noMemo.resolve, /^npx nostro resolve \S+ --apply \S+ --note ".+" --db /)
  assert.equal((await invoice('INV-1003')).status, 'open')
  ok(`a payment with no memo is not guessed at: ${noMemo.code}, INV-1003 stays open`)

  const { webhookSecret } = JSON.parse(readFileSync(join(data, 'secrets.json'), 'utf8'))
  const wrong = await sendWebhook({ id: randomUUID(), type: 'expectation.settled', data: {} }, 'x'.repeat(64))
  assert.equal(wrong.status, 401)
  ok('a webhook with a wrong signature is refused')

  const late = await sendWebhook(
    { id: randomUUID(), seq: 1, type: 'expectation.partially_paid', subjectId: 'x', createdAt: new Date().toISOString(), data: { expectation: { id: (await expectationId('INV-1001')), status: 'partially_paid' } } },
    webhookSecret,
  )
  assert.equal(late.body.outcome, 'kept settled')
  assert.equal((await invoice('INV-1001')).status, 'settled')
  ok('a late event does not move a settled invoice back')

  const made = await call('POST', `${app}/invoices`, { reference: 'INV-1004', amount: '5' })
  assert.equal(made.status, 201)
  const event = {
    id: randomUUID(),
    seq: 999,
    type: 'expectation.partially_paid',
    subjectId: await expectationId('INV-1004'),
    createdAt: new Date().toISOString(),
    data: { expectation: { id: await expectationId('INV-1004'), status: 'partially_paid' } },
  }
  assert.equal((await sendWebhook(event, webhookSecret)).body.outcome, 'open -> partially_paid')
  await stopExample()
  ok('Ctrl-C stops everything')
  await startExample()
  assert.equal((await sendWebhook(event, webhookSecret)).body.outcome, 'duplicate')
  assert.equal((await invoice('INV-1004')).status, 'partially_paid')
  const db = new Database(join(data, 'app.db'), { readonly: true })
  assert.equal(db.prepare('SELECT count(*) AS n FROM handled_events WHERE event_id = ?').get(event.id).n, 1)
  db.close()
  ok('the same event sent twice, with a restart in between, changes the invoice once')
  assert.equal((await invoice('INV-1001')).status, 'settled')
  ok('invoices survive the restart')

  await stopExample()
  console.log('smoke test passed')
} catch (err) {
  console.error(err)
  if (example?.exitCode === null) example.kill('SIGTERM')
  process.exitCode = 1
} finally {
  rmSync(data, { recursive: true, force: true })
}

/** The expectation id the app keeps for an invoice. */
async function expectationId(reference) {
  const db = new Database(join(data, 'app.db'), { readonly: true })
  try {
    return db.prepare('SELECT expectation_id FROM invoices WHERE reference = ?').get(reference).expectation_id
  } finally {
    db.close()
  }
}
