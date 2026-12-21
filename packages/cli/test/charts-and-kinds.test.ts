/**
 * Stored charts through the CLI (issue #213), refusing unclassified codes and
 * telling issuers apart (issue #210).
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { NewMovement } from '@nostro-labs/nostro'
import { CHART_ROLES, DEFAULT_CHART, Money, NATIVE, asset, cashAccount, reconcile } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '@nostro-labs/server'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { A, migrated, nostro } from './helpers.js'

const T = 'default'
const REAL = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const FAKE = asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5')
const KEY = 'e'.repeat(64)

const CHART = {
  ...DEFAULT_CHART,
  cash: '1000-bank:{network}:{account}',
  unapplied: '2100-unapplied',
  uncategorized_income: '4900-other-income',
  network_fees: '6100-fees',
  rules: [{ label: 'big-payer', counterparty: `G${'C'.repeat(55)}`, account_code: '2150-big-payer' }],
}
const KINDS = { ['1000-bank:testnet:' + A]: 'asset', '2100-unapplied': 'liability', '4900-other-income': 'income', '6100-fees': 'expense', '2150-big-payer': 'liability' }

let n = 0
const movement = (over: Partial<NewMovement>): NewMovement => {
  n += 1
  return {
    tenantId: T, network: 'testnet', source: 'fixture', externalId: `ck-${n}`, account: A, direction: 'credit', kind: 'transfer',
    amount: Money.parse('10', REAL), ledger: 10 + n, occurredAt: new Date('2026-10-05'), txHash: n.toString(16).padStart(64, '0'), ...over,
  }
}

async function insert(cwd: string, movements: readonly NewMovement[]) {
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  await store.transaction((tx) => tx.insertMovements(movements))
  return store
}

describe('nostro chart', () => {
  it('shows the default, stores versions from a file, lists them, and refuses a bad file', async () => {
    const cwd = await migrated()
    const before = JSON.parse((await nostro(cwd, ['chart', 'show', '--json'])).stdout)
    expect(before).toMatchObject({ version: null, chart: { cash: DEFAULT_CHART.cash, rules: [] } })

    await writeFile(join(cwd, 'chart.json'), JSON.stringify(CHART))
    const set = await nostro(cwd, ['chart', 'set', 'chart.json', '--note', 'our codes'])
    expect(set.code, set.stderr).toBe(0)
    expect(set.stdout).toContain('nostro chart move')
    const v2 = await nostro(cwd, ['chart', 'set', 'chart.json', '--note', 'again'])
    expect(v2.code, v2.stderr).toBe(0)

    const shown = JSON.parse((await nostro(cwd, ['chart', 'show', '--json'])).stdout)
    expect(shown).toMatchObject({ version: 2, note: 'again', chart: { unapplied: '2100-unapplied', rules: CHART.rules } })
    expect(JSON.parse((await nostro(cwd, ['chart', 'show', '--version', '1', '--json'])).stdout)).toMatchObject({ version: 1, note: 'our codes' })
    const history = await nostro(cwd, ['chart', 'history'])
    expect(history.code, history.stderr).toBe(0)
    expect(history.stdout).toContain('our codes')
    expect((await nostro(cwd, ['chart', 'show'])).stdout).toContain('2100-unapplied')

    await writeFile(join(cwd, 'bad.json'), JSON.stringify({ ...CHART, cash: 'assets:bank' }))
    const bad = await nostro(cwd, ['chart', 'set', 'bad.json'])
    expect(bad.code).not.toBe(0)
    expect(bad.stderr).toContain('{account}')
    expect((await nostro(cwd, ['chart', 'show', '--json'])).stdout).toContain('"version": 2')
  })

  it('posts with the stored codes from the library, the CLI and the server on one store', async () => {
    const cwd = await migrated()
    await writeFile(join(cwd, 'chart.json'), JSON.stringify(CHART))
    expect((await nostro(cwd, ['chart', 'set', 'chart.json'])).code).toBe(0)

    // The library posts the first movement.
    let store = await insert(cwd, [movement({}), movement({ amount: Money.parse('3', REAL), counterparty: `G${'C'.repeat(55)}` }), movement({ kind: 'fee', direction: 'debit', amount: Money.fromRaw(100n, NATIVE) })])
    expect((await reconcile({ store, tenantId: T, limit: 1 })).errors).toEqual([])
    expect((await store.listJournalEntries({ tenantId: T }))).toHaveLength(1)
    await store.close()

    // The CLI posts the rest.
    const cli = await nostro(cwd, ['reconcile'])
    expect(cli.code, cli.stderr).toBe(0)

    // The server ignores an open exception, which posts again.
    store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    const open = await store.listExceptions({ tenantId: T, status: 'open' })
    expect(open.length).toBeGreaterThan(0)
    const app = createServer({ store, authenticate: apiKeys({ [KEY]: T }) })
    const res = await app.inject({ method: 'POST', url: `/v1/exceptions/${open[0]!.id}/resolve`, headers: { authorization: `Bearer ${KEY}` }, payload: { action: 'ignore', note: 'not ours' } })
    expect(res.statusCode, res.body).toBe(200)
    const chart = (await app.inject({ url: '/v1/chart', headers: { authorization: `Bearer ${KEY}` } })).json()
    expect(chart).toMatchObject({ version: 1, chart: { unapplied: '2100-unapplied' } })
    await app.close()

    const entries = await store.listJournalEntries({ tenantId: T })
    expect(entries.length).toBeGreaterThanOrEqual(4)
    const stored = new Set<string>([...CHART_ROLES.map((r) => (CHART as Record<string, unknown>)[r] as string), '2150-big-payer', cashAccount(CHART.cash, 'testnet', A)])
    const used = new Set(entries.flatMap((e) => e.lines.map((l) => l.account)))
    for (const account of used) expect(stored, account).toContain(account)
    expect(used).toContain('2150-big-payer')
    expect(used).toContain('4900-other-income')
    expect(used).toContain(cashAccount(CHART.cash, 'testnet', A))
    expect(entries.flatMap((e) => e.lines).find((l) => l.account === '2150-big-payer')?.rule).toBe('big-payer')
    await store.close()
  })
})

describe('reports refuse an unclassified code (issue #210)', () => {
  it('exits 1 listing every code, and runs with --kinds', async () => {
    const cwd = await migrated()
    await writeFile(join(cwd, 'chart.json'), JSON.stringify(CHART))
    expect((await nostro(cwd, ['chart', 'set', 'chart.json'])).code).toBe(0)
    const store = await insert(cwd, [movement({}), movement({ kind: 'fee', direction: 'debit', amount: Money.fromRaw(100n, NATIVE) })])
    await reconcile({ store, tenantId: T })
    await store.close()

    for (const sub of ['balance-sheet', 'income']) {
      const refused = await nostro(cwd, ['report', sub])
      expect(refused.code, sub).toBe(1)
      expect(refused.stderr).toContain('"1000-bank:testnet:')
      expect(refused.stderr).toContain('"2100-unapplied"')
      expect(refused.stderr).toContain('--kinds')
      const json = await nostro(cwd, ['report', sub, '--json'])
      expect(json.code).toBe(1)
      expect(JSON.parse(json.stderr).error.code).toBe('unclassified_account')
    }
    await writeFile(join(cwd, 'kinds.json'), JSON.stringify(KINDS))
    const bs = await nostro(cwd, ['report', 'balance-sheet', '--kinds', 'kinds.json', '--json'])
    expect(bs.code, bs.stderr).toBe(0)
    expect(JSON.parse(bs.stdout).balanced).toBe(true)
    const income = await nostro(cwd, ['report', 'income', '--kinds', 'kinds.json', '--json'])
    expect(JSON.parse(income.stdout).lines).toContainEqual({ account: '6100-fees', kind: 'expense', asset: 'native', amount: '0.0000100' })

    await writeFile(join(cwd, 'bad-kinds.json'), JSON.stringify({ '2100-unapplied': 'debt' }))
    const bad = await nostro(cwd, ['report', 'balance-sheet', '--kinds', 'bad-kinds.json'])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('must be one of')
    expect((await nostro(cwd, ['report', 'balance-sheet', '--kinds', 'missing.json'])).code).toBe(2)
  })
})

describe('two issuers of one code (issue #210)', () => {
  it('are told apart in text, CSV and JSON', async () => {
    const cwd = await migrated()
    const store = await insert(cwd, [movement({ amount: Money.parse('10', REAL) }), movement({ amount: Money.parse('999', FAKE) })])
    await reconcile({ store, tenantId: T })
    await store.close()

    const text = (await nostro(cwd, ['report', 'trial-balance'])).stdout
    expect(text).toContain('USDC:GA5Z...KZVN')
    expect(text).toContain('USDC:GBBD...FLA5')
    const json = JSON.parse((await nostro(cwd, ['report', 'trial-balance', '--json'])).stdout)
    const cash = json.lines.filter((l: { account: string }) => l.account.startsWith('assets:stellar:'))
    expect(cash.map((l: { asset: string; netBalance: string }) => [l.asset, l.netBalance]).sort()).toEqual([[FAKE, '999.0000000'], [REAL, '10.0000000']].sort())
    const csv = (await nostro(cwd, ['report', 'aging', '--as-of', '2030-01-01', '--csv'])).stdout
    expect(csv).toContain(`,${REAL},`)
    expect(csv).toContain(`,${FAKE},`)

    const bs = (await nostro(cwd, ['report', 'balance-sheet'])).stdout
    expect(bs).toContain('USDC:GBBD...FLA5')
    const ledger = await nostro(cwd, ['report', 'ledger', '--account', `assets:stellar:testnet:${A}`, '--asset', FAKE])
    expect(ledger.stdout).toContain('Tx')
    expect(ledger.stdout).toMatch(/ [0-9a-f]{8}… /)
  })

  it('shows the receivable in a Payments applied section with its note', async () => {
    const cwd = await migrated()
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    await store.transaction(async (tx) => {
      await tx.insertExpectation({ tenantId: T, reference: 'INV-9', account: A, amount: Money.parse('10', REAL) })
      await tx.insertMovements([movement({ memo: { type: 'text', value: 'INV-9' } })])
    })
    await reconcile({ store, tenantId: T })
    await store.close()
    const text = (await nostro(cwd, ['report', 'balance-sheet'])).stdout
    expect(text).toContain('=== PAYMENTS APPLIED ===')
    expect(text).toContain('payment side')
    expect(text).toMatch(/assets:receivable\s+receivable\s+USDC:GA5Z\.\.\.KZVN\s+-10\.0000000/)
  })
})
