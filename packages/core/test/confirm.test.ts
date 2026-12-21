import { describe, expect, it } from 'vitest'
import { FakeHorizon } from 'nostro-testkit'
import {
  CONFIRMATION_DEADLINE_MS,
  HorizonEffectsSource,
  HorizonMovementConfirmer,
  MemoryStore,
  Money,
  NATIVE,
  parseConfirmAbove,
  reconcile,
  sync,
} from '../src/index.js'

const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`

describe('second-Horizon confirmation (#182)', () => {
  it('holds large payments pending until confirmed, opens SOURCE_GAP_DETECTED on mismatch, and lets small payments settle past 150 waiting ones', async () => {
    const store = new MemoryStore()
    const h1 = new FakeHorizon()
    const h2 = new FakeHorizon()

    // Forged payment present only on h1 (different on h2)
    h1.payment(10, B, A, '500.0000000', { memo: 'INV-FORGED' })
    h2.payment(10, B, A, '50.0000000', { memo: 'INV-FORGED' })

    // 150 large waiting payments (absent on h2)
    for (let i = 1; i <= 150; i++) {
      h1.payment(20 + i, B, A, '200.0000000', { memo: `INV-WAIT-${i}` })
    }

    // One small payment below threshold
    h1.payment(200, B, A, '10.0000000', { memo: 'INV-SMALL' })

    await sync({ store, source: new HorizonEffectsSource({ client: h1.client(), network: 'testnet' }), tenantId: 't', accounts: [A] })
    await store.transaction(async (tx) => {
      await tx.insertExpectation({ tenantId: 't', reference: 'INV-FORGED', account: A, amount: Money.parse('500', NATIVE) })
      await tx.insertExpectation({ tenantId: 't', reference: 'INV-SMALL', account: A, amount: Money.parse('10', NATIVE) })
    })

    const confirmer = new HorizonMovementConfirmer({ client: h2.client(), network: 'testnet' })
    const rules = parseConfirmAbove(['native=100'])
    const rep = await reconcile({ store, tenantId: 't', confirmer, confirmAbove: rules })

    // Small payment #152 still settles despite 150+ waiting movements ahead of it
    expect(rep.allocated).toBe(1)
    expect((await store.getExpectationByReference('t', 'INV-SMALL'))!.status).toBe('settled')
    // Forged payment is NOT settled and NOT decided
    expect((await store.getExpectationByReference('t', 'INV-FORGED'))!.status).toBe('open')
    const gapExceptions = await store.listExceptions({ tenantId: 't', code: 'SOURCE_GAP_DETECTED', status: 'open' })
    expect(gapExceptions.length).toBeGreaterThanOrEqual(1)
    const decided = (await store.listEvents({ tenantId: 't' })).filter((e) => e.type === 'movement.decided')
    expect(decided).toHaveLength(1)
    await store.close()
  })

  it('settles a payment confirmed late on the next round and flags absent after 15 minutes', async () => {
    const store = new MemoryStore()
    const h1 = new FakeHorizon()
    const h2 = new FakeHorizon()

    h1.payment(10, B, A, '200.0000000', { memo: 'INV-LATE' })
    await sync({ store, source: new HorizonEffectsSource({ client: h1.client(), network: 'testnet' }), tenantId: 't', accounts: [A] })
    await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: 't', reference: 'INV-LATE', account: A, amount: Money.parse('200', NATIVE) }),
    )

    const confirmer = new HorizonMovementConfirmer({ client: h2.client(), network: 'testnet' })
    const rules = parseConfirmAbove(['native=100'])
    const t0 = new Date('2026-10-01T12:00:00Z')

    const r1 = await reconcile({ store, tenantId: 't', confirmer, confirmAbove: rules, now: () => t0 })
    expect(r1.allocated).toBe(0)

    // Still absent after 16 minutes -> opens SOURCE_GAP_DETECTED
    const r2 = await reconcile({
      store,
      tenantId: 't',
      confirmer,
      confirmAbove: rules,
      now: () => new Date(t0.getTime() + CONFIRMATION_DEADLINE_MS + 60_000),
    })
    expect(r2.allocated).toBe(0)
    expect(await store.listExceptions({ tenantId: 't', code: 'SOURCE_GAP_DETECTED', status: 'open' })).toHaveLength(1)

    // Now h2 catches up and reports the payment -> next round confirms and settles it
    h2.payment(10, B, A, '200.0000000', { memo: 'INV-LATE' })
    const r3 = await reconcile({ store, tenantId: 't', confirmer, confirmAbove: rules })
    expect(r3.allocated).toBe(1)
    expect((await store.getExpectationByReference('t', 'INV-LATE'))!.status).toBe('settled')
    await store.close()
  })
})
