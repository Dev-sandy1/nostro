/**
 * Posting rules on invoices, and which rule fired (issue #212).
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { JournalEntry, NewMovement, PostingRule, PostingRuleContext, Store } from '../src/index.js'
import {
  ConstraintError,
  DEFAULT_CHART,
  MemoryStore,
  Money,
  ValidationError,
  applyRules,
  asset,
  decideException,
  planPosting,
  postJournal,
  postUntilDone,
  reconcile,
  reconcileUntilDone,
  ruleLabel,
  ruleMatches,
  validateRules,
} from '../src/index.js'

const T = 'acme'
const ACCOUNT = `G${'A'.repeat(55)}`
const CLEARING = `G${'C'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const OCCURRED = new Date('2026-10-05T12:00:00Z')

let n = 0
function payment(over: Partial<NewMovement> = {}): NewMovement {
  n += 1
  return {
    tenantId: T,
    network: 'testnet',
    source: 'horizon',
    externalId: `rules-${n}`,
    account: ACCOUNT,
    direction: 'credit',
    kind: 'transfer',
    amount: usdc('10'),
    ledger: 1000 + n,
    occurredAt: OCCURRED,
    ...over,
  }
}

const lines = async (store: Store) => (await store.listJournalEntries({ tenantId: T })).flatMap((e) => e.lines)

/** The example in docs/journal.md, "Posting rules". */
const DOC_RULES: PostingRule[] = [
  {
    label: 'support',
    role: 'receivable',
    metadataKey: 'department',
    metadataValue: 'support',
    account_code: 'assets:receivable-support',
  },
  {
    label: 'usdc',
    role: 'receivable',
    asset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' as never,
    account_code: 'assets:receivable-usdc',
  },
  {
    role: 'unapplied',
    counterparty: CLEARING,
    account_code: 'liabilities:clearing',
  },
]

const ctx = (over: Partial<PostingRuleContext> = {}): PostingRuleContext => ({
  role: 'receivable',
  asset: USDC,
  account: ACCOUNT,
  network: 'testnet',
  direction: 'credit',
  kind: 'transfer',
  counterparty: CLEARING,
  expectationRef: 'INV-77',
  expectationMetadata: { department: 'support' },
  ...over,
})

describe('the example in docs/journal.md', () => {
  it('posts by invoice metadata, by asset and by counterparty, and records the rule', async () => {
    const store = new MemoryStore({ now: () => OCCURRED })
    await store.transaction(async (tx) => {
      await tx.insertExpectation({ tenantId: T, reference: 'INV-S', account: ACCOUNT, amount: usdc('10'), metadata: { department: 'support' } })
      await tx.insertExpectation({ tenantId: T, reference: 'INV-O', account: ACCOUNT, amount: usdc('10'), metadata: { department: 'sales' } })
      await tx.insertMovements([
        payment({ memo: { type: 'text', value: 'INV-S' } }),
        payment({ memo: { type: 'text', value: 'INV-O' } }),
        payment({ counterparty: CLEARING, amount: usdc('3') }),
      ])
    })
    await reconcile({ store, tenantId: T, rules: DOC_RULES })
    const posted = (await lines(store)).filter((l) => l.role !== 'cash')
    expect(posted.map((l) => [l.role, l.account, l.rule])).toEqual([
      ['receivable', 'assets:receivable-support', 'support'],
      ['receivable', 'assets:receivable-usdc', 'usdc'],
      ['unapplied', 'liabilities:clearing', '#2'],
    ])
    expect((await lines(store)).filter((l) => l.role === 'cash').every((l) => l.rule === null)).toBe(true)
  })

  it('matches on a reference prefix through reconcile', async () => {
    const store = new MemoryStore({ now: () => OCCURRED })
    await store.transaction(async (tx) => {
      await tx.insertExpectation({ tenantId: T, reference: 'SUP-1', account: ACCOUNT, amount: usdc('10') })
      await tx.insertMovements([payment({ memo: { type: 'text', value: 'SUP-1' } })])
    })
    await reconcile({ store, tenantId: T, rules: [{ role: 'receivable', expectationRefPrefix: 'SUP-', account_code: 'assets:receivable-support' }] })
    const receivable = (await lines(store)).find((l) => l.role === 'receivable')!
    expect(receivable).toMatchObject({ account: 'assets:receivable-support', rule: '#0' })
  })
})

describe('ruleMatches, one field at a time', () => {
  const cases: [string, Partial<PostingRule>, Partial<PostingRuleContext>][] = [
    ['role', { role: 'receivable' }, { role: 'unapplied' }],
    ['asset', { asset: USDC }, { asset: 'native' as never }],
    ['account', { account: ACCOUNT }, { account: CLEARING }],
    ['counterparty', { counterparty: CLEARING }, { counterparty: null }],
    ['direction', { direction: 'credit' }, { direction: 'debit' }],
    ['kind', { kind: 'transfer' }, { kind: 'fee' }],
    ['expectationRefPrefix', { expectationRefPrefix: 'INV-' }, { expectationRef: 'SUP-1' }],
    ['expectationRefPrefix without an expectation', { expectationRefPrefix: 'INV-' }, { expectationRef: null }],
    ['metadataKey', { metadataKey: 'department' }, { expectationMetadata: { team: 'support' } }],
    ['metadataKey without an expectation', { metadataKey: 'department' }, { expectationMetadata: null }],
    ['metadataValue', { metadataKey: 'department', metadataValue: 'support' }, { expectationMetadata: { department: 'sales' } }],
  ]
  for (const [field, rule, miss] of cases) {
    it(`${field}: matches its value and nothing else`, () => {
      const full: PostingRule = { ...rule, account_code: 'x' }
      expect(ruleMatches(full, ctx())).toBe(true)
      expect(ruleMatches(full, ctx(miss))).toBe(false)
    })
  }

  it('needs every field that is set (AND), and an empty rule matches everything', () => {
    expect(ruleMatches({ role: 'receivable', direction: 'debit', account_code: 'x' }, ctx())).toBe(false)
    expect(ruleMatches({ account_code: 'x' }, ctx({ expectationRef: null, expectationMetadata: null }))).toBe(true)
  })

  it('returns no match, so the chart is used', () => {
    expect(applyRules([{ role: 'payable', account_code: 'x' }], ctx())).toBeNull()
  })

  it('never changes a cash or issued line', () => {
    expect(applyRules([{ account_code: 'x' }], ctx({ role: 'cash' }))).toBeNull()
    expect(applyRules([{ account_code: 'x' }], ctx({ role: 'issued' }))).toBeNull()
    expect(applyRules([{ account_code: 'x' }], ctx())).toEqual({ account: 'x', ruleIndex: 0, label: '#0' })
  })

  it('labels a rule by its label, or by its index', () => {
    expect(ruleLabel({ label: 'support', account_code: 'x' }, 3)).toBe('support')
    expect(ruleLabel({ account_code: 'x' }, 3)).toBe('#3')
  })
})

describe('validateRules', () => {
  it('refuses an empty account code and a repeated label, before anything is posted', async () => {
    expect(() => validateRules([{ account_code: '' }])).toThrow(ValidationError)
    expect(() => validateRules([{ account_code: '  ' }])).toThrow(/account_code/)
    expect(() => validateRules([{ label: 'a', account_code: 'x' }, { label: 'a', account_code: 'y' }])).toThrow(/already used/)
    // A label may not collide with another rule's index label either.
    expect(() => validateRules([{ account_code: 'x' }, { label: '#0', account_code: 'y' }])).toThrow(/already used/)
    expect(() => validateRules([{ label: 'a', account_code: 'x' }, { account_code: 'y' }])).not.toThrow()

    const store = new MemoryStore({ now: () => OCCURRED })
    await store.transaction((tx) => tx.insertMovements([payment()]))
    await expect(reconcile({ store, tenantId: T, rules: [{ account_code: '' }] })).rejects.toThrow(ValidationError)
    expect((await store.listMovements({ tenantId: T }))[0]!.disposition).toBe('pending')
    await expect(postJournal({ store, tenantId: T, rules: [{ label: 'a', account_code: 'x' }, { label: 'a', account_code: 'y' }] })).rejects.toThrow(ValidationError)
    expect(await store.listJournalEntries({ tenantId: T })).toEqual([])
  })
})

describe('rules see the invoice as it is when the line is posted', () => {
  it('a rule added after posting moves nothing, and amending the invoice moves nothing', async () => {
    let clock = OCCURRED
    const store = new MemoryStore({ now: () => clock })
    const invoice = await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-9', account: ACCOUNT, amount: usdc('25'), metadata: { department: 'support' } }),
    )
    await store.transaction((tx) => tx.insertMovements([payment({ amount: usdc('10'), memo: { type: 'text', value: 'INV-9' } })]))
    // Posted with the chart: no rules yet.
    await reconcile({ store, tenantId: T })
    expect((await lines(store)).find((l) => l.role === 'receivable')).toMatchObject({ account: 'assets:receivable', rule: null })

    // A rule added later, and the invoice changed: the posted slot stays put.
    clock = new Date('2026-10-06T00:00:00Z')
    await store.transaction((tx) => tx.amendExpectation(T, invoice.id, { metadata: { department: 'sales' } }, 'moved team'))
    await postJournal({ store, tenantId: T, rules: DOC_RULES })
    expect((await lines(store)).filter((l) => l.role === 'receivable').map((l) => l.account)).toEqual(['assets:receivable'])

    // A second payment on the amended invoice is posted under its metadata now.
    await store.transaction((tx) => tx.insertMovements([payment({ amount: usdc('5'), memo: { type: 'text', value: 'INV-9' } })]))
    await reconcile({ store, tenantId: T, rules: DOC_RULES })
    const receivables = (await lines(store)).filter((l) => l.role === 'receivable')
    expect(receivables.map((l) => [l.account, l.rule])).toEqual([
      ['assets:receivable', null],
      ['assets:receivable-usdc', 'usdc'],
    ])
  })
})

describe('the same rules everywhere the library posts', () => {
  const RULES: PostingRule[] = [{ label: 'support', role: 'receivable', metadataKey: 'department', metadataValue: 'support', account_code: 'assets:receivable-support' }]

  async function withInvoice() {
    const store = new MemoryStore({ now: () => OCCURRED })
    await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10'), metadata: { department: 'support' } }),
    )
    return store
  }

  it('reconcile() and reconcileUntilDone()', async () => {
    for (const run of [
      (store: Store) => reconcile({ store, tenantId: T, rules: RULES }),
      (store: Store) => reconcileUntilDone({ store, tenantId: T, rules: RULES }),
    ]) {
      const store = await withInvoice()
      await store.transaction((tx) => tx.insertMovements([payment({ memo: { type: 'text', value: 'INV-1' } })]))
      await run(store)
      expect((await lines(store)).find((l) => l.role === 'receivable')).toMatchObject({ account: 'assets:receivable-support', rule: 'support' })
    }
  })

  it("a person's decision", async () => {
    const store = await withInvoice()
    await store.transaction((tx) => tx.insertMovements([payment()]))
    await reconcile({ store, tenantId: T, rules: RULES })
    const [x] = await store.listExceptions({ tenantId: T, status: 'open' })
    const report = await decideException({
      store,
      tenantId: T,
      exceptionId: x!.id,
      decision: { action: 'apply', allocations: [{ reference: 'INV-1' }], note: 'confirmed by hand' },
      rules: RULES,
    })
    expect(report.journalEntry!.lines.find((l) => l.role === 'receivable')).toMatchObject({ account: 'assets:receivable-support', rule: 'support' })
  })

  it('postUntilDone()', async () => {
    const store = await withInvoice()
    const [m] = (await store.transaction((tx) => tx.insertMovements([payment()]))).inserted
    const [invoice] = await store.listExpectations({ tenantId: T })
    // Decided by hand, outside the library, so nothing is posted yet.
    await store.transaction(async (tx) => {
      await tx.allocate({ tenantId: T, movementId: m!.id, expectationId: invoice!.id, amount: usdc('10'), strategy: 'manual' })
      await tx.setDisposition(T, m!.id, 'allocated')
    })
    const report = await postUntilDone({ store, tenantId: T, rules: RULES })
    expect(report.posted.initial).toBe(1)
    expect((await lines(store)).find((l) => l.role === 'receivable')).toMatchObject({ account: 'assets:receivable-support', rule: 'support' })
  })
})

describe('property: changing the rules never moves an existing slot or unbalances an entry', () => {
  const CODES = ['x:one', 'x:two', 'x:three']
  const ROLES = ['receivable', 'unapplied', 'customer_credit', 'cash'] as const
  const ruleArb = fc.record(
    {
      role: fc.constantFrom(...ROLES),
      metadataKey: fc.constant('department'),
      metadataValue: fc.constantFrom('support', 'sales'),
      account_code: fc.constantFrom(...CODES),
    },
    { requiredKeys: ['account_code'] },
  ) as fc.Arbitrary<PostingRule>

  it('holds for any two rule lists, before and after a reclass', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(ruleArb, { maxLength: 4 }), fc.array(ruleArb, { maxLength: 4 }), fc.constantFrom('support', 'sales'), async (before, after, dept) => {
        const store = new MemoryStore({ now: () => OCCURRED })
        const invoice = await store.transaction((tx) =>
          tx.insertExpectation({ tenantId: T, reference: 'INV-P', account: ACCOUNT, amount: usdc('6'), metadata: { department: dept } }),
        )
        // 10 paid against 6 owed: receivable 6, customer credit 4.
        const [m] = (await store.transaction((tx) => tx.insertMovements([payment({ memo: { type: 'text', value: 'INV-P' } })]))).inserted
        await reconcile({ store, tenantId: T, rules: before })
        const first = await store.listJournalEntries({ tenantId: T })
        const firstAccounts = new Map(first.flatMap((e) => e.lines).map((l) => [`${l.role}|${l.expectationId ?? ''}`, l.account]))

        // Plan the same movement again under other rules: nothing changes, so nothing is planned.
        const movement = (await store.getMovement(T, m!.id))!
        const allocations = await store.listAllocations({ tenantId: T, movementId: m!.id })
        const exceptions = await store.listExceptions({ tenantId: T, movementId: m!.id })
        expect(planPosting(movement, allocations, exceptions, first, { rules: after })).toBeNull()

        // A later decision under the other rules: every slot already posted keeps its account.
        const open = await store.listExceptions({ tenantId: T, status: 'open' })
        if (open.length > 0) {
          await decideException({ store, tenantId: T, exceptionId: open[0]!.id, decision: { action: 'ignore', note: 'keep it' }, rules: after })
        }
        const all: JournalEntry[] = await store.listJournalEntries({ tenantId: T })
        for (const l of all.flatMap((e) => e.lines)) {
          const was = firstAccounts.get(`${l.role}|${l.expectationId ?? ''}`)
          if (was !== undefined) expect(l.account).toBe(was)
          if (l.role === 'cash') expect(l.account).toBe(`assets:stellar:testnet:${ACCOUNT}`)
        }
        for (const e of all) {
          const net = e.lines.reduce((s, l) => s + (l.side === 'debit' ? l.amount.raw : -l.amount.raw), 0n)
          expect(net).toBe(0n)
        }
        void invoice
      }),
      { numRuns: 60 },
    )
  })
})

describe('a stored chart and rules passed by the caller', () => {
  it('posts with the stored rules, and refuses rules that differ from them', async () => {
    const store = new MemoryStore({ now: () => OCCURRED })
    await store.transaction(async (tx) => {
      await tx.insertTenantChart({ tenantId: T, chart: { ...DEFAULT_CHART, rules: RULES_STORED } })
      await tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10'), metadata: { department: 'support' } })
      await tx.insertMovements([payment({ memo: { type: 'text', value: 'INV-1' } })])
    })
    await expect(reconcile({ store, tenantId: T, rules: [] })).rejects.toBeInstanceOf(ConstraintError)
    await reconcile({ store, tenantId: T, rules: RULES_STORED })
    expect((await lines(store)).find((l) => l.role === 'receivable')).toMatchObject({ account: 'assets:receivable-support', rule: 'support' })
  })
})

const RULES_STORED: PostingRule[] = [{ label: 'support', role: 'receivable', metadataKey: 'department', metadataValue: 'support', account_code: 'assets:receivable-support' }]
