/**
 * Each tenant's chart of accounts, stored and used everywhere (issue #213).
 */
import { describe, expect, it } from 'vitest'
import type { NewMovement } from '../src/index.js'
import {
  CHART_ROLES,
  ConstraintError,
  DEFAULT_CHART,
  DEFAULT_STORED_CHART,
  MemoryStore,
  Money,
  ValidationError,
  accountFor,
  asset,
  cashAccount,
  cashTemplate,
  decideException,
  openAccount,
  postJournal,
  postUntilDone,
  reconcile,
  setTenantChart,
  validateChart,
} from '../src/index.js'

const T = 'acme'
const ACCOUNT = `G${'A'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const OCCURRED = new Date('2026-10-05T12:00:00Z')

const CUSTOM = {
  ...DEFAULT_STORED_CHART,
  cash: '1000-wallet:{account}',
  receivable: '1200-receivable',
  unapplied: '2100-unapplied',
}

let n = 0
function payment(over: Partial<NewMovement> = {}): NewMovement {
  n += 1
  return {
    tenantId: T,
    network: 'testnet',
    source: 'horizon',
    externalId: `chart-${n}`,
    account: ACCOUNT,
    direction: 'credit',
    kind: 'transfer',
    amount: usdc('10'),
    ledger: 1000 + n,
    occurredAt: OCCURRED,
    ...over,
  }
}

describe('validateChart', () => {
  it('accepts the default chart and returns it in canonical form', () => {
    const chart = validateChart({ rules: [], ...DEFAULT_CHART })
    expect(Object.keys(chart)).toEqual(['cash', ...CHART_ROLES, 'rules'])
    expect(chart.cash).toBe('assets:stellar:{network}:{account}')
  })

  it('refuses an empty code', () => {
    expect(() => validateChart({ ...CUSTOM, payable: '' })).toThrow(ValidationError)
    expect(() => validateChart({ ...CUSTOM, payable: '   ' })).toThrow(/chart\.payable/)
    expect(() => validateChart({ ...CUSTOM, cash: '' })).toThrow(/chart\.cash/)
  })

  it('refuses a cash template without {account}', () => {
    expect(() => validateChart({ ...CUSTOM, cash: 'assets:wallet:{network}' })).toThrow(/\{account\}/)
  })

  it('refuses a missing role and an unknown one', () => {
    const { clawback: _, ...missing } = CUSTOM
    expect(() => validateChart(missing)).toThrow(/chart\.clawback.*missing/)
    expect(() => validateChart({ ...CUSTOM, bank: 'x' })).toThrow(/chart\.bank/)
  })

  it('refuses a cash code that another role uses, but lets two other roles share one', () => {
    expect(() => validateChart({ ...CUSTOM, cash: 'assets:wallet:{account}', unexplained: 'assets:wallet:{account}' })).toThrow(/cash/)
    expect(() => validateChart({ ...CUSTOM, cash: 'assets:wallet:{account}', unexplained: `assets:wallet:${ACCOUNT}` })).toThrow(/cash/)
    expect(() => validateChart({ ...CUSTOM, unexplained: 'assets:suspense', other: 'assets:suspense' })).not.toThrow()
  })

  it('refuses bad rules: an empty code, a repeated label, an unknown field', () => {
    expect(() => validateChart({ ...CUSTOM, rules: [{ account_code: '' }] })).toThrow(/account_code/)
    expect(() => validateChart({ ...CUSTOM, rules: [{ label: 'a', account_code: 'x' }, { label: 'a', account_code: 'y' }] })).toThrow(/already used/)
    expect(() => validateChart({ ...CUSTOM, rules: [{ account_code: 'x', colour: 'red' }] })).toThrow(/colour/)
    expect(() => validateChart({ ...CUSTOM, rules: 'none' })).toThrow(/rules/)
    expect(() => validateChart({ ...CUSTOM, payable: 'x'.repeat(201) })).toThrow(/at most 200/)
    expect(() => validateChart({ ...CUSTOM, rules: ['support'] })).toThrow(/rules\[0\].*object/)
    expect(() => validateChart({ ...CUSTOM, rules: [{ account_code: 'x', role: 7 }] })).toThrow(/rules\[0\]\.role.*string/)
    expect(() => validateChart({ ...CUSTOM, rules: [{ label: '', account_code: 'x' }] })).toThrow(/label/)
    expect(() => validateChart({ ...CUSTOM, rules: [{ label: '#1', account_code: 'x' }, { account_code: 'y' }] })).toThrow(/#1/)
  })

  it('refuses something that is not an object', () => {
    expect(() => validateChart(null)).toThrow(ValidationError)
    expect(() => validateChart([])).toThrow(ValidationError)
  })
})

describe('the cash template', () => {
  it('fills in the network and the wallet', () => {
    expect(cashAccount('assets:stellar:{network}:{account}', 'testnet', ACCOUNT)).toBe(`assets:stellar:testnet:${ACCOUNT}`)
    expect(accountFor(DEFAULT_CHART, 'cash', 'public', ACCOUNT)).toBe(`assets:stellar:public:${ACCOUNT}`)
  })

  it('cashTemplate() turns the old function form into a template', () => {
    expect(cashTemplate((network, account) => `assets:stellar:${network}:${account}`)).toBe(DEFAULT_CHART.cash)
    expect(cashTemplate((_n, account) => `1000:${account}`)).toBe('1000:{account}')
  })
})

describe('a stored chart', () => {
  it('keeps every version, and posts with the latest from then on', async () => {
    let clock = OCCURRED
    const store = new MemoryStore({ now: () => clock })
    const v1 = await setTenantChart({ store, tenantId: T, chart: CUSTOM, note: 'our ledger' })
    expect(v1).toMatchObject({ version: 1, note: 'our ledger' })
    await store.transaction((tx) => tx.insertMovements([payment()]))
    await reconcile({ store, tenantId: T })

    clock = new Date('2026-10-06T00:00:00Z')
    const v2 = await setTenantChart({ store, tenantId: T, chart: { ...CUSTOM, unapplied: '2110-unapplied' } })
    expect(v2.version).toBe(2)
    await store.transaction((tx) => tx.insertMovements([payment()]))
    await reconcile({ store, tenantId: T })

    const unapplied = (await store.listJournalEntries({ tenantId: T })).flatMap((e) => e.lines).filter((l) => l.role === 'unapplied')
    expect(unapplied.map((l) => l.account)).toEqual(['2100-unapplied', '2110-unapplied'])
    expect((await store.listTenantCharts(T)).map((c) => c.version)).toEqual([1, 2])
  })

  it('without one, a passed chart works as before', async () => {
    const store = new MemoryStore({ now: () => OCCURRED })
    await store.transaction((tx) => tx.insertMovements([payment()]))
    await reconcile({ store, tenantId: T, chart: { ...DEFAULT_CHART, unapplied: '2100-unapplied' } })
    const [entry] = await store.listJournalEntries({ tenantId: T })
    expect(entry!.lines[1]!.account).toBe('2100-unapplied')
  })

  it('openAccount() and accruals use it', async () => {
    const store = new MemoryStore({ now: () => OCCURRED })
    await setTenantChart({ store, tenantId: T, chart: { ...CUSTOM, opening_balance: '3000-opening', uncategorized_income: '4000-income' } })
    await openAccount(store, { tenantId: T, network: 'testnet', account: ACCOUNT, ledger: 5, balances: [{ amount: usdc('100'), lastModifiedLedger: 4 }] })
    await store.transaction((tx) => tx.accrualSetMode(T, true))
    await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-A', account: ACCOUNT, amount: usdc('5') }))
    const accounts = (await store.listJournalEntries({ tenantId: T })).flatMap((e) => e.lines.map((l) => l.account))
    expect(accounts).toEqual([`1000-wallet:${ACCOUNT}`, '3000-opening', '1200-receivable', '4000-income'])
  })

  describe('a conflicting chart is refused, and nothing is posted', () => {
    async function setup() {
      const store = new MemoryStore({ now: () => OCCURRED })
      await setTenantChart({ store, tenantId: T, chart: CUSTOM })
      await store.transaction(async (tx) => {
        await tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10') })
        await tx.insertMovements([payment()])
      })
      return store
    }

    it('reconcile()', async () => {
      const store = await setup()
      await expect(reconcile({ store, tenantId: T, chart: DEFAULT_CHART })).rejects.toMatchObject({ constraint: 'chart_conflict' })
      expect((await store.listMovements({ tenantId: T }))[0]!.disposition).toBe('pending')
      // The same codes are not a conflict.
      await reconcile({ store, tenantId: T, chart: CUSTOM })
      expect(await store.listJournalEntries({ tenantId: T })).toHaveLength(1)
    })

    it('postJournal() and postUntilDone()', async () => {
      const store = await setup()
      const [m] = await store.listMovements({ tenantId: T })
      await store.transaction((tx) => tx.setDisposition(T, m!.id, 'ignored', 'test'))
      await expect(postJournal({ store, tenantId: T, chart: DEFAULT_CHART })).rejects.toBeInstanceOf(ConstraintError)
      await expect(postUntilDone({ store, tenantId: T, rules: [{ account_code: 'x' }] })).rejects.toMatchObject({ constraint: 'chart_conflict' })
      expect(await store.listJournalEntries({ tenantId: T })).toEqual([])
    })

    it('decideException()', async () => {
      const store = await setup()
      await reconcile({ store, tenantId: T })
      const [x] = await store.listExceptions({ tenantId: T, status: 'open' })
      const decision = { action: 'apply' as const, allocations: [{ reference: 'INV-1' }], note: 'by hand' }
      await expect(decideException({ store, tenantId: T, exceptionId: x!.id, decision, chart: DEFAULT_CHART })).rejects.toMatchObject({ constraint: 'chart_conflict' })
      expect(await store.listAllocations({ tenantId: T })).toEqual([])
      const report = await decideException({ store, tenantId: T, exceptionId: x!.id, decision })
      expect(report.journalEntry!.lines.map((l) => l.account)).toEqual(['1200-receivable', '2100-unapplied'])
    })

    it('openAccount()', async () => {
      const store = await setup()
      await expect(
        openAccount(store, { tenantId: T, network: 'testnet', account: `G${'B'.repeat(55)}`, ledger: 5, balances: [] }, { chart: DEFAULT_CHART }),
      ).rejects.toMatchObject({ constraint: 'chart_conflict' })
      expect(await store.listAccountOpenings({ tenantId: T })).toEqual([])
    })
  })
})
