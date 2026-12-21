/**
 * The invoicing app: a separate process from nostro, talking to it the way a
 * real app would. It
 *
 *   - creates invoices through the HTTP API (@nostro-labs/client),
 *   - tells the payer what to send: the amount, the memo and the M... address,
 *   - settles invoices from signed webhooks, and
 *   - lists open exceptions with the nostro command that resolves each.
 *
 * Invoices live in an SQLite file of the app's own (APP_DB). A webhook's event
 * id is recorded in the same transaction as the status change it causes, so a
 * replayed event is a no-op even across a restart. Status only moves forward:
 * a late or replayed event never moves an invoice back, and when one arrives
 * the app asks the API for the expectation's current state instead of trusting
 * the event.
 *
 * Nothing here signs a transaction or holds a secret key.
 */
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { createClient } from '@nostro-labs/client'
import { muxedAddress, verifyWebhook } from '@nostro-labs/nostro'

/** How far along an invoice is. A change only ever goes up. */
const RANK = { open: 0, partially_paid: 1, settled: 2, cancelled: 2 }
const REFERENCE = /^INV-(\d{1,15})$/
const AMOUNT = /^\d{1,12}(\.\d{1,7})?$/

export function openDatabase(filename) {
  const db = new Database(filename)
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoices (
      reference      TEXT PRIMARY KEY,
      expectation_id TEXT NOT NULL UNIQUE,
      amount         TEXT NOT NULL,
      muxed_id       TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'open',
      updated_at     TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS handled_events (
      event_id   TEXT PRIMARY KEY,
      type       TEXT NOT NULL,
      reference  TEXT,
      outcome    TEXT NOT NULL,
      handled_at TEXT NOT NULL
    );
  `)
  return db
}

export function createApp({ db, nostro, account, webhookSecret, nostroDb = 'data/nostro.db' }) {
  const q = {
    byReference: db.prepare('SELECT * FROM invoices WHERE reference = ?'),
    byExpectation: db.prepare('SELECT * FROM invoices WHERE expectation_id = ?'),
    all: db.prepare('SELECT * FROM invoices ORDER BY reference'),
    insert: db.prepare('INSERT INTO invoices (reference, expectation_id, amount, muxed_id, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
    setStatus: db.prepare('UPDATE invoices SET status = ?, updated_at = ? WHERE reference = ?'),
    handled: db.prepare('SELECT 1 FROM handled_events WHERE event_id = ?'),
    remember: db.prepare('INSERT INTO handled_events (event_id, type, reference, outcome, handled_at) VALUES (?, ?, ?, ?, ?)'),
  }

  /** What the payer needs: send this amount, with this memo, to this M... address. */
  const payment = (invoice) => ({
    amount: invoice.amount,
    asset: 'XLM',
    memo: invoice.reference,
    memoType: 'text',
    destination: muxedAddress(account, BigInt(invoice.muxed_id)),
    account,
  })
  const view = (invoice) => ({ reference: invoice.reference, amount: invoice.amount, status: invoice.status, updatedAt: invoice.updated_at, pay: payment(invoice) })

  /**
   * One transaction: the event id and the status change it causes, together.
   * Returns what happened, for the response and the log.
   */
  const apply = db.transaction((event, invoice, status) => {
    if (q.handled.get(event.id)) return 'duplicate'
    const current = invoice === undefined ? undefined : q.byReference.get(invoice.reference)
    let outcome = 'ignored'
    if (current !== undefined && status !== undefined) {
      if (RANK[status] > RANK[current.status]) {
        q.setStatus.run(status, new Date().toISOString(), current.reference)
        outcome = `${current.status} -> ${status}`
      } else {
        outcome = `kept ${current.status}`
      }
    }
    q.remember.run(event.id, event.type, current?.reference ?? null, outcome, new Date().toISOString())
    return outcome
  })

  async function handleWebhook(rawBody, header) {
    // 1. The signature, over the raw bytes, before anything is parsed.
    if (!verifyWebhook({ secret: webhookSecret, header, body: rawBody })) return [401, { error: 'bad signature' }]
    const event = JSON.parse(rawBody)
    // 2. Seen it already? At-least-once delivery means repeats are normal.
    if (q.handled.get(event.id)) return [200, { id: event.id, outcome: 'duplicate' }]
    let invoice
    let status
    if (event.type.startsWith('expectation.') && event.data?.expectation?.id !== undefined) {
      invoice = q.byExpectation.get(event.data.expectation.id)
      status = event.data.expectation.status
      // 3. A late or replayed event: never move back; ask nostro where it stands now.
      if (invoice !== undefined && RANK[status] !== undefined && RANK[status] <= RANK[invoice.status] && status !== invoice.status) {
        status = (await nostro.getExpectation(invoice.expectation_id)).expectation.status
      }
      if (RANK[status] === undefined) status = undefined
    }
    // 4. Record the event and the change in one transaction.
    const outcome = apply(event, invoice, status)
    if (outcome !== 'duplicate' && outcome !== 'ignored') console.log(`webhook ${event.type} ${invoice?.reference ?? ''}: ${outcome}`)
    return [200, { id: event.id, outcome }]
  }

  async function createInvoice(body) {
    const reference = typeof body.reference === 'string' ? body.reference : ''
    const amount = typeof body.amount === 'string' ? body.amount : ''
    const m = REFERENCE.exec(reference)
    if (m === null) return [400, { error: 'reference must look like INV-1001' }]
    if (!AMOUNT.test(amount) || Number(amount) <= 0) return [400, { error: 'amount must be a positive decimal, like "25" or "12.5"' }]
    if (q.byReference.get(reference)) return [409, { error: `${reference} already exists` }]
    const muxedId = BigInt(m[1]).toString()
    const expectation = await nostro.createExpectation({ reference, account, amount, muxedId, memo: { type: 'text', value: reference } })
    q.insert.run(reference, expectation.id, amount, muxedId, expectation.status, new Date().toISOString())
    return [201, view(q.byReference.get(reference))]
  }

  /** Open exceptions, each with the command a person runs to answer it. */
  async function exceptions() {
    const out = []
    for await (const x of nostro.listExceptions({ status: 'open' })) {
      const candidate = (x.evidence?.candidates ?? []).find((c) => typeof c?.reference === 'string')?.reference
      const invoice = x.expectationId === null ? undefined : q.byExpectation.get(x.expectationId)
      const resolve =
        x.code === 'OVERPAYMENT'
          ? `npx nostro resolve ${x.id} --ignore --note "kept the extra as customer credit" --db ${nostroDb}`
          : `npx nostro resolve ${x.id} --apply ${candidate ?? invoice?.reference ?? '<reference>'} --note "confirmed with the payer" --db ${nostroDb}`
      out.push({ id: x.id, code: x.code, amount: x.amount, invoice: invoice?.reference ?? null, detail: x.detail, resolve })
    }
    return [200, out]
  }

  async function route(req, rawBody) {
    const url = new URL(req.url, 'http://app.local')
    const path = url.pathname
    if (req.method === 'POST' && path === '/webhooks/nostro') return handleWebhook(rawBody, req.headers['nostro-signature'])
    if (req.method === 'POST' && path === '/invoices') {
      let body
      try {
        body = JSON.parse(rawBody)
      } catch {
        return [400, { error: 'send JSON: {"reference":"INV-1001","amount":"25"}' }]
      }
      return createInvoice(body ?? {})
    }
    if (req.method === 'GET' && path === '/invoices') return [200, q.all.all().map(view)]
    let m
    if (req.method === 'GET' && (m = path.match(/^\/invoices\/([^/]+)$/))) {
      const invoice = q.byReference.get(decodeURIComponent(m[1]))
      return invoice === undefined ? [404, { error: 'no such invoice' }] : [200, view(invoice)]
    }
    if (req.method === 'GET' && path === '/exceptions') return exceptions()
    if (req.method === 'GET' && path === '/health') return [200, { ok: true }]
    return [404, { error: 'not found' }]
  }

  return createServer((req, res) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > 1_000_000) req.destroy()
      else chunks.push(c)
    })
    req.on('end', () => {
      route(req, Buffer.concat(chunks).toString('utf8'))
        .then(([status, body]) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(`${JSON.stringify(body, null, 2)}\n`)
        })
        .catch((err) => {
          console.error(err)
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(`${JSON.stringify({ error: String(err?.message ?? err) })}\n`)
        })
    })
  })
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = (name) => {
    const v = process.env[name]
    if (v === undefined || v === '') throw new Error(`${name} is not set; run the example with npm start.`)
    return v
  }
  const db = openDatabase(env('APP_DB'))
  const server = createApp({
    db,
    nostro: createClient({ baseUrl: env('NOSTRO_URL'), apiKey: env('NOSTRO_API_KEY') }),
    account: env('INVOICING_ACCOUNT'),
    webhookSecret: env('NOSTRO_WEBHOOK_SECRET'),
    ...(process.env.NOSTRO_DB_PATH ? { nostroDb: process.env.NOSTRO_DB_PATH } : {}),
  })
  const port = Number(process.env.APP_PORT ?? 3001)
  server.listen(port, '127.0.0.1', () => console.log(`invoicing app on http://127.0.0.1:${port}`))
  const stop = () => server.close(() => {
    db.close()
    process.exit(0)
  })
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
