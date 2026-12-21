/**
 * Cost carried through own transfers and opening balances (issue #211).
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { AssetId, Movement, NewMovement, Store } from '../src/index.js'
import { MemoryStore, Money, NATIVE, ValidationError, costBasis, openAccount } from '../src/index.js'

const T = 'biz'
const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`
const C = `G${'C'.repeat(55)}`
const OUTSIDE = `G${'D'.repeat(55)}`
const USD = 'USD' as AssetId
const xlm = (v: string) => Money.parse(v, NATIVE)
const usd = (v: string) => Money.parse(v, USD)
const day = (d: number) => new Date(Date.UTC(2026, 9, d))

let counter = 0

async function books(entities: Readonly<Record<string, string>> = {}) {
  const store = new MemoryStore({ now: () => day(1) })
  const ids = [...new Set(Object.values(entities))]
  if (ids.length > 0) {
    await store.transaction(async (tx) => {
      for (const id of ids) await tx.insertEntity({ tenantId: T, id, name: id })
      for (const [account, entityId] of Object.entries(entities)) await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account, entityId })
    })
  }
  return store
}

/** Record a movement and, when given, its value in USD. */
async function move(store: Store, over: Partial<NewMovement> & { value?: string }): Promise<Movement> {
  counter += 1
  const { value, ...rest } = over
  const [m] = (await store.transaction((tx) =>
    tx.insertMovements([{
      tenantId: T,
      network: 'testnet',
      source: 'horizon',
      externalId: `cb-${counter}`,
      account: A,
      direction: 'credit',
      kind: 'transfer',
      amount: xlm('100'),
      ledger: 1000 + counter,
      occurredAt: day(1),
      txHash: counter.toString(16).padStart(64, '0'),
      ...rest,
    }]),
  )).inserted
  if (value !== undefined) {
    await store.transaction((tx) => tx.insertValuations([{
      movementId: m!.id, tenantId: T, reportingAsset: USD, priceNumerator: 1n, priceDenominator: 1n,
      priceSource: 'test', priceTimestamp: m!.occurredAt, value: usd(value),
    }]))
  }
  return m!
}

/** Move `amount` from one own wallet to another, linked as an internal transfer. */
async function ownTransfer(store: Store, from: string, to: string, amount: string, at: Date, value?: string, sameEntity = true) {
  const debit = await move(store, { account: from, direction: 'debit', amount: xlm(amount), occurredAt: at, counterparty: to, ...(value === undefined ? {} : { value }) })
  const credit = await move(store, { account: to, direction: 'credit', amount: xlm(amount), occurredAt: at, counterparty: from, ...(value === undefined ? {} : { value }) })
  await store.transaction((tx) => tx.linkInternalTransfer({ tenantId: T, network: 'testnet', txHash: debit.txHash!, movementIds: [debit.id, credit.id], sameEntity }))
  return { debit, credit }
}

describe('a transfer between own wallets', () => {
  it('reports no gain, and a later sale from the second wallet uses the cost of 10', async () => {
    const store = await books()
    // Bought 100 XLM at 0.10.
    await move(store, { account: A, amount: xlm('100'), occurredAt: day(1), value: '10' })
    // Moved to B when the price was 0.40.
    const { credit } = await ownTransfer(store, A, B, '100', day(5), '40')

    const moved = await costBasis({ store, tenantId: T, asset: NATIVE })
    expect(moved.disposals).toEqual([])
    expect(moved.realizedGain!.toString()).toBe('0.0000000')
    expect(moved.transfers).toHaveLength(1)
    expect(moved.transfers[0]).toMatchObject({ fromAccount: A, toAccount: B, cost: usd('10'), missingCostAmount: xlm('0') })
    expect(moved.openLots.map((l) => [l.account, l.remainingAmount.toString(), l.remainingCost.toString(), l.occurredAt, l.transferredBy])).toEqual([
      [B, '100.0000000', '10.0000000', day(1), credit.id],
    ])

    // Sold from B for 50.
    const sale = await move(store, { account: B, direction: 'debit', amount: xlm('100'), occurredAt: day(9), counterparty: OUTSIDE, value: '50' })
    const sold = await costBasis({ store, tenantId: T, asset: NATIVE })
    expect(sold.disposals.map((d) => [d.movementId, d.cost.toString(), d.gain?.toString()])).toEqual([[sale.id, '10.0000000', '40.0000000']])
    expect(sold.disposals[0]!.lotsUsed[0]).toMatchObject({ acquiredAt: day(1), costKnown: true })
  })

  it('works from the full history when only one leg is selected', async () => {
    const store = await books()
    await move(store, { account: A, amount: xlm('100'), occurredAt: day(1), value: '10' })
    await ownTransfer(store, A, B, '100', day(5), '40')
    await move(store, { account: B, direction: 'debit', amount: xlm('40'), occurredAt: day(9), counterparty: OUTSIDE, value: '20' })

    const onlyB = await costBasis({ store, tenantId: T, asset: NATIVE, account: B })
    expect(onlyB.disposals.map((d) => [d.cost.toString(), d.gain?.toString()])).toEqual([['4.0000000', '16.0000000']])
    expect(onlyB.openLots.map((l) => [l.account, l.remainingCost.toString()])).toEqual([[B, '6.0000000']])
    // The transfer's period alone, from A's side.
    const onlyA = await costBasis({ store, tenantId: T, asset: NATIVE, account: A, from: day(5), to: day(6) })
    expect(onlyA.disposals).toEqual([])
    expect(onlyA.transfers).toHaveLength(1)
    expect(onlyA.openLots).toEqual([])
  })

  it('follows a chain of transfers, keeping the first date and cost', async () => {
    const store = await books()
    await move(store, { account: A, amount: xlm('100'), occurredAt: day(1), value: '10' })
    await ownTransfer(store, A, B, '100', day(3))
    await ownTransfer(store, B, C, '100', day(4))
    const report = await costBasis({ store, tenantId: T, asset: NATIVE })
    expect(report.disposals).toEqual([])
    expect(report.openLots.map((l) => [l.account, l.remainingCost.toString(), l.occurredAt])).toEqual([[C, '10.0000000', day(1)]])
  })

  it('moves part of a lot and leaves the rest', async () => {
    const store = await books()
    await move(store, { account: A, amount: xlm('100'), occurredAt: day(1), value: '10' })
    await ownTransfer(store, A, B, '40', day(3))
    const report = await costBasis({ store, tenantId: T, asset: NATIVE })
    expect(report.openLots.map((l) => [l.account, l.remainingAmount.toString(), l.remainingCost.toString()])).toEqual([
      [A, '60.0000000', '6.0000000'],
      [B, '40.0000000', '4.0000000'],
    ])
  })

  it('takes lots by LIFO and keeps their dates in the receiving wallet', async () => {
    const store = await books()
    await move(store, { account: A, amount: xlm('50'), occurredAt: day(1), value: '5' })
    await move(store, { account: A, amount: xlm('50'), occurredAt: day(2), value: '20' })
    await ownTransfer(store, A, B, '50', day(3))
    const lifo = await costBasis({ store, tenantId: T, asset: NATIVE, method: 'lifo' })
    expect(lifo.openLots.map((l) => [l.account, l.remainingCost.toString(), l.occurredAt])).toEqual([
      [A, '5.0000000', day(1)],
      [B, '20.0000000', day(2)],
    ])
    const fifo = await costBasis({ store, tenantId: T, asset: NATIVE, method: 'fifo' })
    expect(fifo.openLots.map((l) => [l.account, l.remainingCost.toString()])).toEqual([
      [A, '20.0000000'],
      [B, '5.0000000'],
    ])
  })

  it('still treats the network fee as a disposal', async () => {
    const store = await books()
    await move(store, { account: A, amount: xlm('100'), occurredAt: day(1), value: '10' })
    await ownTransfer(store, A, B, '90', day(3))
    const fee = await move(store, { account: A, direction: 'debit', kind: 'fee', amount: xlm('0.00001'), occurredAt: day(3), value: '0.000004' })
    const report = await costBasis({ store, tenantId: T, asset: NATIVE })
    expect(report.disposals.map((d) => [d.movementId, d.cost.toString()])).toEqual([[fee.id, '0.0000010']])
    expect(report.openLots.map((l) => [l.account, l.remainingAmount.toString()])).toEqual([
      [A, '9.9999900'],
      [B, '90.0000000'],
    ])
  })

  it('between two entities, is a disposal and a new lot', async () => {
    const store = await books({ [A]: 'alpha', [B]: 'beta' })
    await move(store, { account: A, amount: xlm('100'), occurredAt: day(1), value: '10' })
    const { debit, credit } = await ownTransfer(store, A, B, '100', day(5), '40', false)
    const report = await costBasis({ store, tenantId: T, asset: NATIVE })
    expect(report.transfers).toEqual([])
    expect(report.disposals.map((d) => [d.movementId, d.gain?.toString(), d.entityId])).toEqual([[debit.id, '30.0000000', 'alpha']])
    expect(report.openLots.map((l) => [l.movementId, l.remainingCost.toString(), l.entityId])).toEqual([[credit.id, '40.0000000', 'beta']])
    const beta = await costBasis({ store, tenantId: T, asset: NATIVE, entityId: 'beta' })
    expect(beta.disposals).toEqual([])
    expect(beta.openLots).toHaveLength(1)
  })
})

describe('opening balances', () => {
  async function opened(costs?: Readonly<Record<string, Readonly<Record<string, Money>>>>) {
    const store = await books()
    const opening = await openAccount(store, { tenantId: T, network: 'testnet', account: A, ledger: 10, occurredAt: day(1), balances: [{ amount: xlm('100'), lastModifiedLedger: 9 }] })
    const payment = await move(store, { account: A, direction: 'debit', amount: xlm('30'), occurredAt: day(4), counterparty: OUTSIDE, value: '12' })
    const report = await costBasis({ store, tenantId: T, asset: NATIVE, ...(costs === undefined ? {} : { openingCosts: costs }) })
    return { opening, payment, report }
  }

  it('open a lot dated at the opening, of unknown cost when none is given', async () => {
    const { opening, report } = await opened()
    expect(report.unvaluedOpenings).toEqual([{ openingId: opening.id, account: A, network: 'testnet', occurredAt: day(1), amount: xlm('100') }])
    expect(report.disposals[0]).toMatchObject({ gain: null, missingCostAmount: xlm('30') })
    expect(report.realizedGain).toBeNull()
    expect(report.openLots.map((l) => [l.openingId, l.movementId, l.remainingAmount.toString(), l.costKnown])).toEqual([[opening.id, null, '70.0000000', false]])
  })

  it('carry the cost given by wallet and asset', async () => {
    const { report } = await opened({ [A]: { native: usd('20') } })
    expect(report.unvaluedOpenings).toEqual([])
    expect(report.disposals.map((d) => [d.cost.toString(), d.gain?.toString()])).toEqual([['6.0000000', '6.0000000']])
    expect(report.openLots.map((l) => [l.remainingCost.toString(), l.occurredAt, l.costKnown])).toEqual([['14.0000000', day(1), true]])
  })
})

describe('method', () => {
  it('refuses an unknown method instead of using FIFO', async () => {
    const store = await books()
    await expect(costBasis({ store, tenantId: T, asset: NATIVE, method: 'hifo' as never })).rejects.toBeInstanceOf(ValidationError)
  })
})

describe('reading', () => {
  it('reads valuations in batches, not once per movement', async () => {
    const store = await books()
    const batch: NewMovement[] = []
    for (let i = 0; i < 1200; i++) {
      batch.push({
        tenantId: T, network: 'testnet', source: 'horizon', externalId: `bulk-${i}`, account: A,
        direction: i % 2 === 0 ? 'credit' : 'debit', kind: 'transfer', amount: xlm('1'), ledger: 5000 + i, occurredAt: day(1),
      })
    }
    const { inserted } = await store.transaction((tx) => tx.insertMovements(batch))
    await store.transaction((tx) => tx.insertValuations(inserted.map((m) => ({
      movementId: m.id, tenantId: T, reportingAsset: USD, priceNumerator: 1n, priceDenominator: 1n, priceSource: 'test', priceTimestamp: day(1), value: usd('1'),
    }))))
    const calls: Record<string, number> = {}
    const counting = new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          calls[String(prop)] = (calls[String(prop)] ?? 0) + 1
          return (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      },
    })
    const report = await costBasis({ store: counting, tenantId: T, asset: NATIVE })
    expect(report.disposals).toHaveLength(600)
    expect(calls.getValuation ?? 0).toBe(0)
    expect(calls.listValuations).toBe(3)
    expect(calls.listMovements).toBe(3)
  })
})

describe('property: open lots plus disposals equal openings plus credits', () => {
  type Step =
    | { kind: 'credit'; wallet: 0 | 1 | 2; amount: number; cost: number | null }
    | { kind: 'debit'; wallet: 0 | 1 | 2; amount: number }
    | { kind: 'transfer'; from: 0 | 1 | 2; to: 0 | 1 | 2; amount: number }
  const wallet = fc.constantFrom(0, 1, 2) as fc.Arbitrary<0 | 1 | 2>
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant('credit' as const), wallet, amount: fc.integer({ min: 1, max: 50 }), cost: fc.option(fc.integer({ min: 0, max: 99 }), { nil: null }) }),
    fc.record({ kind: fc.constant('debit' as const), wallet, amount: fc.integer({ min: 1, max: 50 }) }),
    fc.record({ kind: fc.constant('transfer' as const), from: wallet, to: wallet, amount: fc.integer({ min: 1, max: 50 }) }),
  )

  it('holds in amount and in cost, by FIFO and LIFO', async () => {
    const wallets = [A, B, C]
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 12 }), fc.constantFrom('fifo', 'lifo') as fc.Arbitrary<'fifo' | 'lifo'>, fc.integer({ min: 0, max: 40 }), async (steps, method, openingAmount) => {
        const store = await books()
        let inAmount = 0n
        let inCost = 0n
        if (openingAmount > 0) {
          await openAccount(store, { tenantId: T, network: 'testnet', account: A, ledger: 1, occurredAt: day(1), balances: [{ amount: xlm(String(openingAmount)), lastModifiedLedger: 1 }] })
          inAmount += xlm(String(openingAmount)).raw
          inCost += usd('3').raw
        }
        let at = 2
        for (const s of steps) {
          const when = day(at++)
          if (s.kind === 'credit') {
            await move(store, { account: wallets[s.wallet]!, amount: xlm(String(s.amount)), occurredAt: when, ...(s.cost === null ? {} : { value: String(s.cost) }) })
            inAmount += xlm(String(s.amount)).raw
            if (s.cost !== null) inCost += usd(String(s.cost)).raw
          } else if (s.kind === 'debit') {
            await move(store, { account: wallets[s.wallet]!, direction: 'debit', amount: xlm(String(s.amount)), occurredAt: when, counterparty: OUTSIDE, value: '1' })
          } else if (s.from !== s.to) {
            await ownTransfer(store, wallets[s.from]!, wallets[s.to]!, String(s.amount), when)
          }
        }
        const report = await costBasis({ store, tenantId: T, asset: NATIVE, method, ...(openingAmount > 0 ? { openingCosts: { [A]: { native: usd('3') } } } : {}) })
        const fromLots = (slices: readonly { amount: Money; cost: Money }[]) => slices.reduce((s, x) => s + x.amount.raw, 0n)
        const disposedAmount = report.disposals.reduce((s, d) => s + fromLots(d.lotsUsed), 0n)
        const disposedCost = report.disposals.reduce((s, d) => s + d.cost.raw, 0n)
        const openAmount = report.openLots.reduce((s, l) => s + l.remainingAmount.raw, 0n)
        const openCost = report.openLots.reduce((s, l) => s + l.remainingCost.raw, 0n)
        // Sent from a wallet with nothing in it arrives as an unknown-cost lot: it adds amount, never cost.
        const conjured = report.transfers.reduce((s, t) => s + t.amount.raw - fromLots(t.lotsMoved), 0n)
        expect(openAmount + disposedAmount).toBe(inAmount + conjured)
        expect(openCost + disposedCost).toBe(inCost)
        // Own transfers never realise a gain.
        const transferDebits = new Set(report.transfers.map((t) => t.debitMovementId))
        expect(report.disposals.some((d) => transferDebits.has(d.movementId))).toBe(false)
      }),
      { numRuns: 60 },
    )
  })
})
