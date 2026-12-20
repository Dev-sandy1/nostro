import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, NATIVE, memoCrossTypeStrategy, reconcile } from '../src/index.js'

const TENANT = 't-memo'
const ACCOUNT = `G${'A'.repeat(55)}`
const PAYER = `G${'B'.repeat(55)}`

describe('identifier-first memo lookup & near-miss rules (#185)', () => {
  it('prevents INV-1043 / INV-1042 / rent 2026 / cancelled mismatches from settling wrong invoices', async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertExpectation({ tenantId: TENANT, reference: 'INV-1042', account: ACCOUNT, amount: Money.parse('100', NATIVE) })
      await tx.insertExpectation({ tenantId: TENANT, reference: 'INV-104', account: ACCOUNT, amount: Money.parse('100', NATIVE) })
      const cancelled = await tx.insertExpectation({ tenantId: TENANT, reference: 'INV-1043', account: ACCOUNT, amount: Money.parse('100', NATIVE) })
      await tx.cancelExpectation(TENANT, cancelled.id, 'superseded')
      await tx.insertExpectation({ tenantId: TENANT, reference: 'INV-202', account: ACCOUNT, amount: Money.parse('100', NATIVE), payers: [PAYER] })

      await tx.insertMovements([
        { tenantId: TENANT, network: 'testnet', source: 'horizon', externalId: 'm1', account: ACCOUNT, direction: 'credit', kind: 'transfer', amount: Money.parse('100', NATIVE), memo: { type: 'text', value: 'INV-1043' }, ledger: 1, occurredAt: new Date() },
        { tenantId: TENANT, network: 'testnet', source: 'horizon', externalId: 'm2', account: ACCOUNT, direction: 'credit', kind: 'transfer', amount: Money.parse('100', NATIVE), memo: { type: 'text', value: 'INV-1042' }, ledger: 2, occurredAt: new Date() },
        { tenantId: TENANT, network: 'testnet', source: 'horizon', externalId: 'm3', account: ACCOUNT, direction: 'credit', kind: 'transfer', amount: Money.parse('40', NATIVE), counterparty: PAYER, memo: { type: 'text', value: 'rent 2026' }, ledger: 3, occurredAt: new Date() },
      ])
    })

    const rep = await reconcile({ store, tenantId: TENANT })
    expect(rep.allocated).toBe(1) // only INV-1042 settled by its own memo m2 (not INV-104)
    expect(rep.exceptions.UNMATCHED_NO_CANDIDATE).toBe(1) // m1 named cancelled INV-1043
    expect(rep.exceptions.AMBIGUOUS_MATCH).toBe(1) // m3 known_payer only
  })

  it('catches duplicate payments by MEMO_ID, MEMO_HASH, and memo_cross_type on settled expectations', async () => {
    const store = new MemoryStore()
    const hash = 'b'.repeat(64)
    await store.transaction(async (tx) => {
      await tx.insertExpectation({ tenantId: TENANT, reference: 'E-ID', account: ACCOUNT, amount: Money.parse('10', NATIVE), memo: { type: 'id', value: 9001n } })
      await tx.insertExpectation({ tenantId: TENANT, reference: 'E-HASH', account: ACCOUNT, amount: Money.parse('10', NATIVE), memo: { type: 'hash', value: hash } })
      await tx.insertMovements([
        { tenantId: TENANT, network: 'testnet', source: 'horizon', externalId: 'p1', account: ACCOUNT, direction: 'credit', kind: 'transfer', amount: Money.parse('10', NATIVE), memo: { type: 'id', value: 9001n }, ledger: 1, occurredAt: new Date() },
        { tenantId: TENANT, network: 'testnet', source: 'horizon', externalId: 'p2', account: ACCOUNT, direction: 'credit', kind: 'transfer', amount: Money.parse('10', NATIVE), memo: { type: 'hash', value: hash }, ledger: 2, occurredAt: new Date() },
        { tenantId: TENANT, network: 'testnet', source: 'horizon', externalId: 'p3', account: ACCOUNT, direction: 'credit', kind: 'transfer', amount: Money.parse('10', NATIVE), memo: { type: 'id', value: 9001n }, ledger: 3, occurredAt: new Date() },
        { tenantId: TENANT, network: 'testnet', source: 'horizon', externalId: 'p4', account: ACCOUNT, direction: 'credit', kind: 'transfer', amount: Money.parse('10', NATIVE), memo: { type: 'hash', value: hash }, ledger: 4, occurredAt: new Date() },
        { tenantId: TENANT, network: 'testnet', source: 'horizon', externalId: 'p5', account: ACCOUNT, direction: 'credit', kind: 'transfer', amount: Money.parse('10', NATIVE), memo: { type: 'text', value: '9001' }, ledger: 5, occurredAt: new Date() },
      ])
    })

    const rep = await reconcile({ store, tenantId: TENANT })
    expect(rep.allocated).toBe(2)
    expect(rep.exceptions.DUPLICATE_PAYMENT).toBe(3)
    expect(memoCrossTypeStrategy.name).toBe('memo_cross_type')
  })
})
