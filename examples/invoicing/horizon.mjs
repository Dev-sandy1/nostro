/**
 * A Horizon stand-in, so the example runs offline. It serves the records in
 * fixtures/horizon.json, recorded in the shape real Horizon returns, with
 * Horizon's paging rules: strictly-after cursors, asc and desc order, and a
 * limit. At start it serves the account's creation; each POST /_pay releases
 * the next recorded payment, stamped with the current time, as if the payer
 * had just sent it.
 *
 *   node horizon.mjs            listens on HORIZON_PORT (default 8000)
 *
 * Point nostro at a real Horizon instead with NOSTRO_HORIZON_URL (see README).
 */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/horizon.json', import.meta.url), 'utf8'))
let released = 1

/** Horizon paging tokens: `<toid>-<order>` for effects, a bare TOID otherwise. */
function position(token) {
  const [op, order] = String(token).split('-')
  return [BigInt(op), order === undefined ? Number.MAX_SAFE_INTEGER : Number(order)]
}
const after = (a, b) => {
  const [ao, an] = position(a)
  const [bo, bn] = position(b)
  return ao > bo || (ao === bo && an > bn)
}

const visible = () => fixture.ledgers.slice(0, released)
const all = (key) => visible().flatMap((l) => l[key])
const latestLedger = () => visible().at(-1).ledger

function page(records, q) {
  const desc = q.get('order') === 'desc'
  const cursor = q.get('cursor')
  let rows = [...records].sort((x, y) => (after(x.paging_token, y.paging_token) ? 1 : -1))
  if (desc) rows.reverse()
  if (cursor !== null && cursor !== '' && cursor !== 'now') {
    rows = rows.filter((r) => (desc ? after(cursor, r.paging_token) : after(r.paging_token, cursor)))
  }
  if (cursor === 'now') rows = []
  return { _embedded: { records: rows.slice(0, Number(q.get('limit') ?? 10)) } }
}

function balance() {
  let stroops = 0n
  for (const e of all('effects')) {
    const amount = e.starting_balance ?? e.amount
    const [whole, fraction = ''] = amount.split('.')
    stroops += BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0'))
  }
  return `${stroops / 10_000_000n}.${String(stroops % 10_000_000n).padStart(7, '0')}`
}

function route(method, url) {
  const q = url.searchParams
  const path = url.pathname
  if (method === 'POST' && path === '/_pay') {
    if (released >= fixture.ledgers.length) return [409, { title: 'No recorded payment is left to release.' }]
    const next = fixture.ledgers[released++]
    // The recorded records, stamped with the time they are sent: the payer pays now, after the invoice.
    const now = new Date().toISOString()
    for (const r of [...next.effects, ...next.operations, ...next.transactions, ...next.operations.map((o) => o.transaction)]) r.created_at = now
    return [200, { released: next.note, ledger: next.ledger, transaction: next.transactions[0].hash, left: fixture.ledgers.length - released }]
  }
  if (method !== 'GET') return [405, { status: 405 }]
  if (path === '/') {
    return [200, { history_elder_ledger: 1, history_latest_ledger: latestLedger(), ingest_latest_ledger: latestLedger(), core_latest_ledger: latestLedger() }]
  }
  let m
  if ((m = path.match(/^\/accounts\/(\w+)$/))) {
    if (m[1] !== fixture.account) return [404, { status: 404, title: 'Resource Missing' }]
    return [200, { id: fixture.account, account_id: fixture.account, last_modified_ledger: latestLedger(), balances: [{ balance: balance(), asset_type: 'native' }] }, { 'latest-ledger': String(latestLedger()) }]
  }
  if ((m = path.match(/^\/accounts\/(\w+)\/(effects|operations|payments|transactions)$/))) {
    if (m[1] !== fixture.account) return [404, { status: 404, title: 'Resource Missing' }]
    const feed = m[2] === 'payments' ? 'operations' : m[2]
    const join = q.get('join') === 'transactions'
    const records = feed === 'operations' && !join ? all(feed).map(({ transaction: _, ...op }) => op) : all(feed)
    return [200, page(records, q)]
  }
  if ((m = path.match(/^\/operations\/(\d+)$/))) {
    const op = all('operations').find((o) => o.id === m[1])
    return op === undefined ? [404, { status: 404, title: 'Resource Missing' }] : [200, op]
  }
  if ((m = path.match(/^\/transactions\/(\w+)$/))) {
    const tx = all('transactions').find((t) => t.hash === m[1])
    return tx === undefined ? [404, { status: 404, title: 'Resource Missing' }] : [200, tx]
  }
  if (path === '/ledgers' && q.get('cursor') === 'now') {
    // SSE is off in this example; answer a plain read with nothing new.
    return [200, { _embedded: { records: [] } }]
  }
  return [404, { status: 404, title: 'Resource Missing' }]
}

export function startHorizon(port = Number(process.env.HORIZON_PORT ?? 8000), host = '127.0.0.1') {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const [status, body, headers = {}] = route(req.method, new URL(req.url, 'http://horizon.local'))
      res.writeHead(status, { 'content-type': status === 200 ? 'application/hal+json' : 'application/problem+json', ...headers })
      res.end(JSON.stringify(body))
    })
  })
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)))
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startHorizon()
  const { port } = server.address()
  console.log(`horizon stand-in on http://127.0.0.1:${port} (account ${fixture.account}); POST /_pay releases the next payment`)
  const stop = () => server.close(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
