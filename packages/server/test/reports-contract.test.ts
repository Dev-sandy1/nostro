/**
 * Every report amount agrees with the journal it comes from (issue #210):
 * the same money, in the same decimal strings, as `GET /v1/journal`.
 */
import { describe, expect, it } from 'vitest'
import type { NewMovement } from '@nostro-labs/nostro'
import { DEFAULT_CHART, MemoryStore, Money, NATIVE, asset, postJournal, reconcile, setTenantChart } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '../src/index.js'

const T = 'acme'
const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const KEY = 'd'.repeat(64)
const headers = { authorization: `Bearer ${KEY}` }
const REAL = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const FAKE = asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5')
const AT = new Date('2026-10-05T12:00:00Z')

let n = 0
const movement = (over: Partial<NewMovement>): NewMovement => {
  n += 1
  return {
    tenantId: T, network: 'testnet', source: 'horizon', externalId: `contract-${n}`, account: A, direction: 'credit',
    kind: 'transfer', amount: Money.parse('10', REAL), ledger: 100 + n, occurredAt: AT, txHash: n.toString(16).padStart(64, '0'), ...over,
  }
}

async function books(chart?: typeof DEFAULT_CHART) {
  const store = new MemoryStore({ now: () => AT })
  if (chart !== undefined) await setTenantChart({ store, tenantId: T, chart })
  await store.transaction(async (tx) => {
    await tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: A, amount: Money.parse('25', REAL) })
    await tx.insertMovements([
      movement({ amount: Money.parse('30', REAL), memo: { type: 'text', value: 'INV 2' } }),
      movement({ amount: Money.parse('7', REAL) }),
      movement({ amount: Money.parse('999', FAKE) }),
      movement({ kind: 'fee', direction: 'debit', amount: Money.fromRaw(100n, NATIVE) }),
    ])
  })
  await reconcile({ store, tenantId: T })
  await postJournal({ store, tenantId: T })
  return store
}

/** A decimal string as a signed bigint in units of 10^-7 (every Stellar asset has 7 decimals). */
const units = (s: string) => {
  const negative = s.startsWith('-')
  const [whole, fraction = ''] = (negative ? s.slice(1) : s).split('.')
  const v = BigInt(whole! + fraction.padEnd(7, '0'))
  return negative ? -v : v
}
const decimal = (raw: bigint) => Money.fromRaw(raw, NATIVE).toString()

describe('report amounts agree with GET /v1/journal', () => {
  it('in the trial balance, balance sheet, income statement, ledger and changes', async () => {
    const store = await books()
    const app = createServer({ store, authenticate: apiKeys({ [KEY]: T }) })
    await app.ready()
    const get = async (url: string) => {
      const res = await app.inject({ url, headers })
      expect(res.statusCode, `${url}: ${res.body}`).toBe(200)
      return res.json()
    }

    // Debits and credits per account and asset, from the journal's own lines.
    const debits = new Map<string, bigint>()
    const credits = new Map<string, bigint>()
    let after: number | null = null
    do {
      const page: { data: { lines: { account: string; asset: string; side: string; amount: string }[] }[]; next: number | null } =
        await get(`/v1/journal?limit=2${after === null ? '' : `&after=${after}`}`)
      for (const e of page.data) {
        for (const l of e.lines) {
          const key = `${l.account}|${l.asset}`
          const into = l.side === 'debit' ? debits : credits
          into.set(key, (into.get(key) ?? 0n) + units(l.amount))
        }
      }
      after = page.next
    } while (after !== null)
    const keys = new Set([...debits.keys(), ...credits.keys()])
    const net = (key: string) => (debits.get(key) ?? 0n) - (credits.get(key) ?? 0n)
    expect(keys.size).toBeGreaterThan(5)

    const tb = await get('/v1/reports/trial-balance')
    expect(tb.lines).toHaveLength(keys.size)
    for (const l of tb.lines) {
      const key = `${l.account}|${l.asset}`
      expect(l.totalDebits, key).toBe(decimal(debits.get(key) ?? 0n))
      expect(l.totalCredits, key).toBe(decimal(credits.get(key) ?? 0n))
      expect(l.netBalance, key).toBe(decimal(net(key)))
    }
    for (const t of tb.assetTotals) expect(t.net).toBe('0.0000000')
    // Two issuers of one code: two rows, told apart by the full asset id.
    const cash = tb.lines.filter((l: { account: string }) => l.account.startsWith('assets:stellar:'))
    expect(cash.map((l: { asset: string; netBalance: string }) => [l.asset, l.netBalance]).sort()).toEqual([
      [FAKE, '999.0000000'], [REAL, '37.0000000'], ['native', '-0.0000100'],
    ].sort())

    const bs = await get('/v1/reports/balance-sheet')
    expect(bs.balanced).toBe(true)
    const sheetRows = [...bs.sections.flatMap((s: { accounts: unknown[] }) => s.accounts), ...bs.paymentsApplied.accounts] as { account: string; asset: string; balance: string }[]
    expect(sheetRows.length).toBeGreaterThan(3)
    for (const r of sheetRows) expect(r.balance, r.account).toBe(decimal(net(`${r.account}|${r.asset}`)))
    expect(bs.paymentsApplied.accounts.map((r: { account: string }) => r.account)).toEqual(['assets:receivable'])
    expect(bs.paymentsApplied.note).toMatch(/payment side/)

    const income = await get('/v1/reports/income')
    for (const l of income.lines) {
      const key = `${l.account}|${l.asset}`
      expect(l.amount, key).toBe(decimal(l.kind === 'income' ? -net(key) : net(key)))
    }
    for (const e of bs.currentEarnings) {
      const fromIncome = income.netResult.find((r: { asset: string }) => r.asset === e.asset)
      expect(e.amount).toBe(fromIncome.amount)
    }

    const cashAccount = `assets:stellar:testnet:${A}`
    const ledger = await get(`/v1/reports/ledger?account=${encodeURIComponent(cashAccount)}&asset=${encodeURIComponent(REAL)}`)
    expect(ledger.closingBalance).toBe(decimal(net(`${cashAccount}|${REAL}`)))
    let running = 0n
    for (const l of ledger.lines) {
      running += l.side === 'debit' ? units(l.amount) : -units(l.amount)
      expect(l.runningBalance).toBe(decimal(running))
      const m = (await store.listMovements({ tenantId: T, ids: [l.movementId] }))[0]!
      expect(l.txHash).toBe(m.txHash)
    }

    const changes = await get(`/v1/reports/changes?knownAt=${encodeURIComponent('2030-01-01T00:00:00Z')}`)
    const effects = new Map<string, bigint>()
    for (const e of changes.entries) {
      for (const x of e.effects) effects.set(`${x.account}|${x.asset}`, (effects.get(`${x.account}|${x.asset}`) ?? 0n) + units(x.amount))
      for (const v of Object.values(e.accountEffects as Record<string, string>)) expect(v).toMatch(/^-?\d+\.\d{7}$/)
    }
    for (const key of keys) expect(effects.get(key) ?? 0n, key).toBe(net(key))
    await app.close()
  })
})

describe('an account code with no kind', () => {
  it('is refused with 422 listing every code, and accepted with accountKinds', async () => {
    const store = await books({ ...DEFAULT_CHART, unapplied: '2100-unapplied', network_fees: '6100-fees' })
    const plain = createServer({ store, authenticate: apiKeys({ [KEY]: T }) })
    for (const url of ['/v1/reports/balance-sheet', '/v1/reports/income']) {
      const res = await plain.inject({ url, headers })
      expect(res.statusCode, url).toBe(422)
      expect(res.json()).toMatchObject({ code: 'unclassified_account', detail: expect.stringContaining('"2100-unapplied", "6100-fees"') })
    }
    expect((await plain.inject({ url: '/v1/reports/trial-balance', headers })).statusCode).toBe(200)

    const kinded = createServer({ store, authenticate: apiKeys({ [KEY]: T }), accountKinds: { '2100-unapplied': 'liability', '6100-fees': 'expense' } })
    const bs = await kinded.inject({ url: '/v1/reports/balance-sheet', headers })
    expect(bs.statusCode).toBe(200)
    expect(bs.json().balanced).toBe(true)
    expect((await kinded.inject({ url: '/v1/reports/income', headers })).json().lines).toContainEqual({ account: '6100-fees', kind: 'expense', asset: 'native', amount: '0.0000100' })
    expect(() => createServer({ store, authenticate: apiKeys({ [KEY]: T }), accountKinds: { x: 'nope' as never } })).toThrow(/must be one of/)
  })
})
