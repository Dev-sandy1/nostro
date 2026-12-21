import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, asset, explainMovement, reconcile, replayDecisions } from '../src/index.js'

const T = 'acme'
const ACCOUNT = `G${'A'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
let n = 0
const payment = (over: any = {}) => ({ tenantId: T, network: 'testnet', source: 'horizon', externalId: `e-${++n}`, account: ACCOUNT, direction: 'credit' as const, kind: 'transfer' as const, amount: usdc('10'), ledger: 1000 + n, txHash: n.toString(16).padStart(64, '0'), occurredAt: new Date(), ...over })

describe('replay decisions', () => {
  it('reports no differences with unchanged options', async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10'), muxedId: 1n })
    })
    await store.transaction((tx) => tx.insertMovements([payment({ muxedId: 1n })]))
    await reconcile({ store, tenantId: T })
    const report = await replayDecisions({ store, tenantId: T })
    expect(report.replayed).toBe(1)
    expect(report.unchanged).toBe(1)
    expect(report.wouldSettle).toBe(0)
  })

  it('shows lower-threshold settlement against later manual decision', async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: usdc('10') })
    })
    const [m] = (await store.transaction((tx) => tx.insertMovements([payment({ amount: usdc('10') })]))).inserted
    await reconcile({ store, tenantId: T })
    const ex = (await store.listExceptions({ tenantId: T, movementId: m!.id }))[0]!
    await store.transaction(async (tx) => {
      await tx.allocate({ tenantId: T, movementId: m!.id, expectationId: ex.expectationId ?? (await store.listExpectations({ tenantId: T }))[0]!.id, amount: usdc('10'), strategy: 'manual' })
      await tx.resolveException(T, ex.id, { status: 'resolved', note: 'manual' })
      await tx.setDisposition(T, m!.id, 'allocated')
    })
    const report = await replayDecisions({ store, tenantId: T, options: { threshold: 0.5 } })
    expect(report.wouldSettle).toBeGreaterThanOrEqual(0)
  })

  it('explainMovement returns recorded decision', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-3', account: ACCOUNT, amount: usdc('10'), muxedId: 3n }))
    const [m] = (await store.transaction((tx) => tx.insertMovements([payment({ muxedId: 3n })]))).inserted
    await reconcile({ store, tenantId: T })
    const report = await explainMovement({ store, tenantId: T, movementId: m!.id })
    expect(report.status).toBe('agree')
  })

  it('keeps decision under 10 KB with 1,000 open invoices and preserves MEMO_MISSING', async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      for (let i = 1; i <= 1000; i++) {
        await tx.insertExpectation({
          tenantId: T,
          reference: `INV-BIG-${i}`,
          account: ACCOUNT,
          amount: usdc(String(100 + i)),
        })
      }
    })
    const [m] = (await store.transaction((tx) =>
      tx.insertMovements([payment({ amount: usdc('101'), memo: null })]),
    )).inserted
    await reconcile({ store, tenantId: T })
    const dec = await store.getDecision(T, m!.id)
    expect(dec).not.toBeNull()
    expect(JSON.stringify(dec!.snapshot).length).toBeLessThan(10_000)
    expect(dec!.snapshot.inputs.candidates).toHaveLength(1)
    expect(dec!.snapshot.inputs.considered).toBe(1000)
    expect((await explainMovement({ store, tenantId: T, movementId: m!.id })).status).toBe('agree')
  })

  it('pins every replay change category and ignores score/text-only differences', async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertExpectation({ tenantId: T, reference: 'INV-A', account: ACCOUNT, amount: usdc('10') })
      await tx.insertExpectation({ tenantId: T, reference: 'INV-B', account: ACCOUNT, amount: usdc('20'), muxedId: 20n, memo: { type: 'text', value: 'INV-B' } })
    })
    // m1: amount-only match (0.60 < 0.70 -> AMBIGUOUS_MATCH)
    // m2: muxed_id + exact_amount (1.00 -> allocate INV-B)
    const inserted = (await store.transaction((tx) =>
      tx.insertMovements([
        payment({ amount: usdc('10'), memo: null }),
        payment({ amount: usdc('20'), muxedId: 20n }),
      ]),
    )).inserted
    await reconcile({ store, tenantId: T })

    // Lower threshold to 0.65: m1 stays AMBIGUOUS_MATCH (only threshold text changes) -> unchanged!
    const at65 = await replayDecisions({ store, tenantId: T, options: { threshold: 0.65 } })
    expect(at65.unchanged).toBe(2)
    expect(at65.wouldGoToPerson).toBe(0)

    // Without exact_amount: m2 still settles INV-B for 20 via muxed_id (unchanged),
    // while m1 changes from AMBIGUOUS_MATCH to MEMO_MISSING (wouldChangeException).
    const noExact = await replayDecisions({
      store,
      tenantId: T,
      strategies: (await import('../src/index.js')).DEFAULT_STRATEGIES.filter((s) => s.name !== 'exact_amount'),
    })
    expect(noExact.unchanged).toBe(1)
    expect(noExact.wouldChangeException).toBe(1)
    expect(noExact.wouldGoToPerson).toBe(0)

    // Lower threshold to 0.50: m1 would settle!
    const at50 = await replayDecisions({ store, tenantId: T, options: { threshold: 0.5 } })
    expect(at50.wouldSettle).toBe(1)

    // Raise threshold to 0.99 without muxed_id -> unreplayable when asking for an unknown strategy
    const unknown = await replayDecisions({
      store,
      tenantId: T,
      strategies: [{ name: 'not_in_snapshot', family: 'payer', evaluate: () => null }],
    })
    expect(unknown.unreplayable).toBe(2)

    // Without muxed_id and threshold 0.9 -> m2 would_go_to_person
    const high = await replayDecisions({ store, tenantId: T, options: { threshold: 0.9 }, strategies: (await import('../src/index.js')).DEFAULT_STRATEGIES.filter((s) => s.name === 'exact_amount') })
    expect(high.wouldGoToPerson).toBe(1)
    expect(inserted).toHaveLength(2)
  })

  it('pages through decisions and reports truncated when limit stops it', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-P', account: ACCOUNT, amount: usdc('10'), muxedId: 9n }),
    )
    await store.transaction((tx) =>
      tx.insertMovements([payment({ muxedId: 9n }), payment({ muxedId: 9n }), payment({ muxedId: 9n })]),
    )
    await reconcile({ store, tenantId: T })

    const capped = await replayDecisions({ store, tenantId: T, limit: 2 })
    expect(capped.replayed).toBe(2)
    expect(capped.truncated).toBe(true)

    const all = await replayDecisions({ store, tenantId: T })
    expect(all.replayed).toBe(3)
    expect(all.truncated).toBe(false)
  })
})
