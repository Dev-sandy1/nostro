/**
 * Reports that state their units, show whose asset it is, and never drop an
 * account (issue #210).
 */
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { FixtureSource } from 'nostro-testkit'
import type { HorizonOperation, NewMovement, Store } from '../src/index.js'
import {
  DEFAULT_CHART,
  MemoryStore,
  Money,
  NATIVE,
  UnclassifiedAccountError,
  ValidationError,
  accountLedger,
  accountLedgerJson,
  asset,
  balanceSheet,
  balanceSheetJson,
  classifyAccounts,
  decimalString,
  eliminationJson,
  incomeStatement,
  incomeStatementJson,
  postJournal,
  postManualEntry,
  reconcile,
  reportChanges,
  reportChangesJson,
  setTenantChart,
  trialBalance,
  trialBalanceJson,
  validateAccountKinds,
} from '../src/index.js'

const T = 'acme'
const ACCOUNT = `G${'A'.repeat(55)}`
const REAL = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const FAKE = asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5')
const OCCURRED = new Date('2026-10-05T12:00:00Z')

let n = 0
function payment(over: Partial<NewMovement> = {}): NewMovement {
  n += 1
  return {
    tenantId: T,
    network: 'testnet',
    source: 'horizon',
    externalId: `units-${n}`,
    account: ACCOUNT,
    direction: 'credit',
    kind: 'transfer',
    amount: Money.parse('10', REAL),
    ledger: 1000 + n,
    occurredAt: OCCURRED,
    txHash: n.toString(16).padStart(64, '0'),
    ...over,
  }
}

async function booked(movements: readonly NewMovement[], invoice?: Money): Promise<Store> {
  const store = new MemoryStore({ now: () => OCCURRED })
  await store.transaction(async (tx) => {
    if (invoice !== undefined) await tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: invoice })
    await tx.insertMovements(movements)
  })
  expect((await reconcile({ store, tenantId: T, limit: 5000 })).errors).toEqual([])
  expect((await postJournal({ store, tenantId: T })).errors).toEqual([])
  return store
}

/** Every amount in a JSON value whose key ends in one of these names. */
function amounts(value: unknown): string[] {
  const out: string[] = []
  const walk = (v: unknown, key: string) => {
    if (typeof v === 'string' && /^(amount|balance|net|netBalance|totalDebits|totalCredits|openingBalance|closingBalance|runningBalance|removed)$/.test(key)) out.push(v)
    else if (Array.isArray(v)) v.forEach((x) => walk(x, key))
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k)
  }
  walk(value, '')
  return out
}

describe('units', () => {
  it('writes every report amount as a decimal string with the asset’s full precision', async () => {
    const store = await booked([
      payment({ amount: Money.parse('100', REAL), memo: { type: 'text', value: 'INV-2' } }),
      payment({ kind: 'fee', direction: 'debit', amount: Money.fromRaw(100n, NATIVE) }),
    ], Money.parse('100', REAL))
    const tb = trialBalanceJson(await trialBalance({ store, tenantId: T }))
    const cash = tb.lines.find((l) => l.account.startsWith('assets:stellar') && l.asset === REAL)!
    expect(cash.netBalance).toBe('100.0000000')
    const ledger = accountLedgerJson(await accountLedger({ store, tenantId: T, account: cash.account, asset: REAL }))
    expect(ledger.lines[0]).toMatchObject({ amount: '100.0000000', runningBalance: '100.0000000' })
    expect(ledger.closingBalance).toBe('100.0000000')
    const json = [
      tb,
      ledger,
      balanceSheetJson(await balanceSheet({ store, tenantId: T })),
      incomeStatementJson(await incomeStatement({ store, tenantId: T })),
      reportChangesJson(await reportChanges({ store, tenantId: T, knownAt: new Date('2030-01-01') })),
    ]
    const all = json.flatMap(amounts)
    expect(all.length).toBeGreaterThan(20)
    for (const a of all) expect(a, a).toMatch(/^-?\d+\.\d{7}$/)
    expect(decimalString(-1n, 7)).toBe('-0.0000001')
    expect(eliminationJson({ account: 'assets:due-from', asset: REAL, role: 'due_from', decimals: 7, removed: 1_000_000_000n }).removed).toBe('100.0000000')
  })
})

describe('issuers', () => {
  it('keeps two issuers of one code apart, by their full asset id', async () => {
    const store = await booked([payment({ amount: Money.parse('10', REAL) }), payment({ amount: Money.parse('999', FAKE) })])
    const tb = trialBalanceJson(await trialBalance({ store, tenantId: T }))
    const cash = tb.lines.filter((l) => l.account.startsWith('assets:stellar'))
    expect(cash.map((l) => [l.asset, l.netBalance])).toEqual([[REAL, '10.0000000'], [FAKE, '999.0000000']].sort((a, b) => a[0]!.localeCompare(b[0]!)))
  })
})

describe('classification', () => {
  it('refuses every code it cannot classify, and accepts them with kinds', async () => {
    const store = new MemoryStore({ now: () => OCCURRED })
    await setTenantChart({ store, tenantId: T, chart: { ...DEFAULT_CHART, unapplied: '2100-unapplied', network_fees: '6100-fees' } })
    await store.transaction((tx) => tx.insertMovements([payment(), payment({ kind: 'fee', direction: 'debit', amount: Money.fromRaw(100n, NATIVE) })]))
    await reconcile({ store, tenantId: T })

    const refused = await balanceSheet({ store, tenantId: T }).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(UnclassifiedAccountError)
    expect((refused as UnclassifiedAccountError).codes).toEqual(['2100-unapplied', '6100-fees'])
    expect((refused as Error).message).toContain('"2100-unapplied", "6100-fees"')
    await expect(incomeStatement({ store, tenantId: T })).rejects.toBeInstanceOf(UnclassifiedAccountError)

    const kindMap = validateAccountKinds({ '2100-unapplied': 'liability', '6100-fees': 'expense' })
    const bs = await balanceSheet({ store, tenantId: T, kindMap })
    expect(bs.balanced).toBe(true)
    expect(bs.sections.find((s) => s.kind === 'liability')!.accounts.map((a) => a.account)).toEqual(['2100-unapplied'])
    const income = await incomeStatement({ store, tenantId: T, kindMap })
    expect(income.lines.map((l) => [l.account, l.kind])).toEqual([['6100-fees', 'expense']])
  })

  it('checks a kinds file', () => {
    expect(() => validateAccountKinds([])).toThrow(ValidationError)
    expect(() => validateAccountKinds({ x: 'assets' })).toThrow(/must be one of/)
    expect(() => validateAccountKinds({ '': 'asset' })).toThrow(/cannot be empty/)
    expect(classifyAccounts(['assets:x', 'custom'], { custom: 'equity' }).get('custom')).toBe('equity')
  })
})

describe('payments applied', () => {
  it('puts the receivable and payable in their own section, with a note, and still balances', async () => {
    const store = await booked([payment({ amount: Money.parse('30', REAL), memo: { type: 'text', value: 'INV 2' } })], Money.parse('25', REAL))
    const bs = await balanceSheet({ store, tenantId: T })
    expect(bs.balanced).toBe(true)
    expect(bs.sections.flatMap((s) => s.accounts.map((a) => a.account))).not.toContain('assets:receivable')
    expect(bs.paymentsApplied.map((p) => [p.account, p.role, p.kind, p.balance])).toEqual([['assets:receivable', 'receivable', 'asset', -250_000_000n]])
    const json = balanceSheetJson(bs)
    expect(json.paymentsApplied.note).toContain('payment side')
    expect(json.paymentsApplied.accounts).toEqual([{ account: 'assets:receivable', role: 'receivable', kind: 'asset', asset: REAL, balance: '-25.0000000' }])
    // The customer credit of 5 overpaid shows as a liability.
    expect(json.sections.find((s) => s.kind === 'liability')!.accounts).toContainEqual({ account: 'liabilities:customer-credit', asset: REAL, balance: '-5.0000000' })
  })
})

describe('the balance sheet balances', () => {
  const dirs = ['pubnet', 'testnet'].map((net) => new URL(`../../../fixtures/horizon/${net}/`, import.meta.url))
  const fixtures = dirs.flatMap((dir) =>
    readdirSync(fileURLToPath(dir)).filter((f) => f.endsWith('.json')).map((name) => ({ dir, name: name.slice(0, -5) })),
  )

  it.each(fixtures)('for the captured fixture $name', async ({ dir, name }) => {
    const raw = JSON.parse(readFileSync(fileURLToPath(new URL(`${name}.json`, dir)), 'utf8')) as { operation?: HorizonOperation; effects?: { account: string }[]; transactions?: Record<string, { fee_account: string }> }
    const accounts = new Set<string>([
      ...(raw.effects ?? []).map((e) => e.account),
      ...Object.values(raw.transactions ?? {}).map((t) => t.fee_account),
    ])
    const replay = new FixtureSource({ fixture: new URL(`${name}.json`, dir) })
    const movements = [...accounts].flatMap((a) => replay.movementsFor(T, a))
    // A zero starting balance (create-account) moves nothing: an empty sheet, trivially balanced.
    const store = await booked(movements)
    const bs = await balanceSheet({ store, tenantId: T })
    expect(bs.balanced).toBe(true)
  })

  it('for an issuer, a fee-only wallet and a customer credit', async () => {
    const issuer = await booked([payment({ kind: 'mint', direction: 'debit', amount: Money.parse('500', REAL), counterparty: `G${'B'.repeat(55)}` })])
    expect((await balanceSheet({ store: issuer, tenantId: T })).balanced).toBe(true)
    const feeOnly = await booked([payment({ kind: 'fee', direction: 'debit', amount: Money.fromRaw(100n, NATIVE) })])
    const fees = await balanceSheet({ store: feeOnly, tenantId: T })
    expect(fees.balanced).toBe(true)
    expect(fees.currentEarnings.map((e) => [e.asset, e.amount])).toEqual([['native', -100n]])
    const credit = await booked([payment({ amount: Money.parse('30', REAL), memo: { type: 'text', value: 'INV 2' } })], Money.parse('25', REAL))
    expect((await balanceSheet({ store: credit, tenantId: T })).balanced).toBe(true)
  })
})

describe('account ledger', () => {
  it('returns real hashes and reads the one account from the store, movements in batches', async () => {
    const batch = Array.from({ length: 1100 }, () => payment({ amount: Money.parse('1', REAL) }))
    const store = await booked(batch)
    // Noise on other accounts the ledger must not read.
    await postManualEntry({ store, tenantId: T, effectiveAt: OCCURRED, description: 'noise', reason: 'test noise', lines: [
      { account: 'assets:other', role: 'other', side: 'debit', amount: Money.parse('1', REAL) },
      { account: 'equity:other', role: 'other', side: 'credit', amount: Money.parse('1', REAL) },
    ] })
    const calls: { method: string; query: Record<string, unknown> }[] = []
    const counting = new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          calls.push({ method: String(prop), query: (args[0] ?? {}) as Record<string, unknown> })
          return (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      },
    })
    const cash = `assets:stellar:testnet:${ACCOUNT}`
    const ledger = await accountLedger({ store: counting, tenantId: T, account: cash, asset: REAL, from: new Date('2026-01-01') })
    expect(ledger.lines).toHaveLength(1100)
    const movements = new Map((await store.listMovements({ tenantId: T, limit: 5000 })).map((m) => [m.id, m.txHash]))
    for (const l of ledger.lines) {
      expect(l.txHash).toMatch(/^[0-9a-f]{64}$/)
      expect(l.txHash).toBe(movements.get(l.movementId!))
    }
    const journalReads = calls.filter((c) => c.method === 'listJournalEntries')
    expect(journalReads.every((c) => c.query.account === cash)).toBe(true)
    // Opening balance: one page; range: three pages of 500; movements: three batches.
    expect(journalReads).toHaveLength(4)
    expect(calls.filter((c) => c.method === 'listMovements')).toHaveLength(3)
    expect(accountLedgerJson(ledger).lines[0]!.txHash).toBe(ledger.lines[0]!.txHash)
  })
})
