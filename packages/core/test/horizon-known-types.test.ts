import { describe, expect, it } from 'vitest'
import { FakeHorizon, toid } from 'nostro-testkit'
import type { HorizonEffect, HorizonOperation, MovementSource, PullResult } from '../src/index.js'
import {
  HorizonEffectsSource,
  KNOWN_EFFECTS,
  KNOWN_OPERATIONS,
  MemoryStore,
  NETWORK_PASSPHRASES,
  NetworkChangedError,
  isKnownEffect,
  isKnownMemoType,
  isKnownOperation,
  normalizeEffects,
  sync,
  unknownHorizonTypes,
} from '../src/index.js'

const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`
const T = 'tenant'
const ctx = { tenantId: T, network: 'testnet', source: 'horizon', account: A }

function effect(ledger: number, type: string, rest: Partial<HorizonEffect> = {}, order = 1): HorizonEffect {
  const id = toid(ledger, 1)
  return {
    id: `${id.padStart(19, '0')}-${String(order).padStart(10, '0')}`,
    paging_token: `${id}-${order}`,
    account: A,
    type,
    created_at: '2026-10-06T00:00:00Z',
    ...rest,
  }
}

function operation(ledger: number, type: string, memoType = 'text'): HorizonOperation {
  const id = toid(ledger, 1)
  return {
    id,
    paging_token: id,
    type,
    source_account: B,
    transaction_hash: 'ab'.repeat(32),
    from: B,
    to: A,
    transaction: {
      hash: 'ab'.repeat(32), paging_token: id, ledger, created_at: '2026-10-06T00:00:00Z', successful: true,
      source_account: B, fee_account: B, fee_charged: '100', memo_type: memoType as 'text', memo: 'INV-1',
    },
  } as HorizonOperation
}

describe('the table of known Horizon types (#169)', () => {
  it('has one entry per type', () => {
    expect(new Set(KNOWN_EFFECTS.map((e) => e.type)).size).toBe(KNOWN_EFFECTS.length)
    expect(new Set(KNOWN_OPERATIONS.map((o) => o.type)).size).toBe(KNOWN_OPERATIONS.length)
  })

  it('knows every type the fake Horizon and the normaliser tests use', () => {
    for (const type of ['account_created', 'account_credited', 'account_debited', 'trade', 'liquidity_pool_trade',
      'liquidity_pool_deposited', 'liquidity_pool_withdrew', 'liquidity_pool_revoked', 'contract_credited',
      'contract_debited', 'signer_created']) {
      expect(isKnownEffect(type), type).toBeDefined()
    }
    for (const type of ['payment', 'path_payment_strict_send', 'path_payment_strict_receive', 'create_account',
      'account_merge', 'clawback', 'clawback_claimable_balance', 'invoke_host_function', 'claim_claimable_balance']) {
      expect(isKnownOperation(type), type).toBeDefined()
    }
    for (const type of ['none', 'text', 'id', 'hash', 'return']) expect(isKnownMemoType(type), type).toBe(true)
    expect(isKnownMemoType('memo_of_the_future')).toBe(false)
  })
})

describe('unknown Horizon types', () => {
  it('reports an unknown effect without guessing an amount, and a signer change gives nothing', () => {
    const records = [effect(10, 'account_frozen', { amount: '5', asset_type: 'native' }), effect(11, 'signer_created')]
    expect(normalizeEffects(records, new Map(), ctx)).toEqual([])
    expect(unknownHorizonTypes(records, new Map(), ctx)).toEqual([
      expect.objectContaining({ reason: 'unknown_effect', type: 'account_frozen', effectId: records[0]!.id }),
    ])
  })

  it('keeps the amount and memo of an unknown operation and reports it once', () => {
    const records = [effect(10, 'account_credited', { amount: '5', asset_type: 'native' }, 1),
      effect(10, 'account_credited', { amount: '1', asset_type: 'native' }, 2)]
    const ops = new Map([[toid(10, 1), operation(10, 'teleport_payment')]])
    const [movement] = normalizeEffects(records, ops, ctx)
    expect(movement).toMatchObject({ enrichment: 'complete', memo: { type: 'text', value: 'INV-1' }, counterparty: null })
    expect(movement!.amount.toString()).toBe('5.0000000')
    expect(unknownHorizonTypes(records, ops, ctx)).toEqual([
      expect.objectContaining({ reason: 'unknown_operation', type: 'teleport_payment', operationId: toid(10, 1) }),
    ])
  })

  it('stores an unknown memo type as missing, not as an empty memo', () => {
    const records = [effect(10, 'account_credited', { amount: '5', asset_type: 'native' })]
    const [movement] = normalizeEffects(records, new Map([[toid(10, 1), operation(10, 'payment', 'memo_of_the_future')]]), ctx)
    expect(movement).toMatchObject({ enrichment: 'missing', memo: null })
  })

  it('opens one exception per account and type, written with the cursor', async () => {
    let batch = 0
    const source: MovementSource = {
      name: 'fake',
      network: 'testnet',
      async pull(): Promise<PullResult> {
        batch += 1
        if (batch > 2) return { movements: [], cursor: String(batch - 1), caughtUp: true }
        const unknownTypes = Array.from({ length: 25 }, (_, i) => ({
          reason: 'unknown_effect' as const, type: 'account_frozen', operationId: String(i), record: { id: String(i) },
        }))
        return { movements: [], cursor: String(batch), caughtUp: batch === 2, unknownTypes: [...unknownTypes,
          { reason: 'unknown_operation', type: 'teleport_payment', operationId: '7', record: { id: '7' } }] }
      },
    }
    const store = new MemoryStore()
    const report = await sync({ store, source, tenantId: T, accounts: [A] })
    expect(report.accounts[0]).toMatchObject({ batches: 2, gaps: 1, error: null })
    const gaps = await store.listExceptions({ tenantId: T, code: 'SOURCE_GAP_DETECTED' })
    expect(gaps.map((g) => (g.evidence as { reason: string; type: string }).type).sort()).toEqual(['account_frozen', 'teleport_payment'])
    expect(await store.getCursor({ tenantId: T, network: 'testnet', source: 'fake', account: A })).toBe('2')
  })
})

describe('an operation Horizon cannot find yet (#168)', () => {
  it('holds the stream before a recent operation and records the memo once it appears', async () => {
    const h = new FakeHorizon()
    h.payment(9, B, A, '2')
    const id = h.payment(10, B, A, '1', { listed: false })
    h.gone.add(id)
    const now = () => new Date('2026-10-06T00:01:00Z')
    const store = new MemoryStore()
    const source = new HorizonEffectsSource({ client: h.client(), network: 'testnet', now })
    const first = await sync({ store, source, tenantId: T, accounts: [A] })
    expect(first.accounts[0]).toMatchObject({ caughtUp: false, error: null, waiting: { operationId: id, ledger: 10 } })
    expect((await store.listMovements({ tenantId: T })).map((m) => m.ledger)).toEqual([9])

    h.gone.delete(id)
    const second = await sync({ store, source, tenantId: T, accounts: [A] })
    expect(second.accounts[0]).toMatchObject({ caughtUp: true, error: null })
    expect(second.accounts[0]!.waiting).toBeUndefined()
    const paid = (await store.listMovements({ tenantId: T })).find((m) => m.ledger === 10)
    expect(paid).toMatchObject({ enrichment: 'complete', memo: { type: 'text', value: 'INV-10' } })
  })

  it('records an operation that is really gone as missing once the grace period has passed', async () => {
    const h = new FakeHorizon()
    const id = h.payment(10, B, A, '1', { listed: false })
    h.gone.add(id)
    const source = new HorizonEffectsSource({ client: h.client(), network: 'testnet', now: () => new Date('2026-10-06T00:06:00Z') })
    const result = await source.pull({ tenantId: T, account: A, cursor: null, limit: 10 })
    expect(result.waiting).toBeUndefined()
    expect(result.movements[0]).toMatchObject({ enrichment: 'missing', memo: null })
  })

  it('with a grace period of 0 records it as missing at once', async () => {
    const h = new FakeHorizon()
    const id = h.payment(10, B, A, '1', { listed: false })
    h.gone.add(id)
    const source = new HorizonEffectsSource({ client: h.client(), network: 'testnet', enrichmentGraceMs: 0, now: () => new Date('2026-10-06T00:00:00Z') })
    const result = await source.pull({ tenantId: T, account: A, cursor: null, limit: 10 })
    expect(result.movements[0]).toMatchObject({ enrichment: 'missing' })
  })
})

describe('the watermark of a pull (#166)', () => {
  it('a full page proves completeness up to the ledger before its last record; a short page gives none', async () => {
    const h = new FakeHorizon()
    for (const ledger of [10, 11, 12]) h.payment(ledger, B, A, '1')
    const source = new HorizonEffectsSource({ client: h.client(), network: 'testnet' })
    const full = await source.pull({ tenantId: T, account: A, cursor: null, limit: 2 })
    // The page ends inside ledger 11, so only the operation in ledger 10 is kept; ledger 10 may hold more.
    expect(full.completeThrough).toBe(9)
    const short = await source.pull({ tenantId: T, account: A, cursor: full.cursor, limit: 10 })
    expect(short.completeThrough).toBeUndefined()
  })
})

describe('network pinning (#167)', () => {
  it('pins a new label to the first passphrase seen and refuses another chain later, writing nothing', async () => {
    const h = new FakeHorizon()
    h.payment(10, B, A, '1')
    h.passphrase = 'Local Network ; 2026'
    const store = new MemoryStore()
    const source = new HorizonEffectsSource({ client: h.client(), network: 'local' })
    await sync({ store, source, tenantId: T, accounts: [A] })
    expect(await store.getNetwork('local')).toMatchObject({ label: 'local', passphrase: 'Local Network ; 2026' })

    h.payment(11, B, A, '1')
    h.passphrase = 'Another Network'
    const before = await store.listMovements({ tenantId: T })
    const error = await sync({ store, source, tenantId: T, accounts: [A] }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(NetworkChangedError)
    expect(error).toMatchObject({ code: 'NETWORK_CHANGED', network: 'local', expected: 'Local Network ; 2026', actual: 'Another Network' })
    expect(await store.listMovements({ tenantId: T })).toEqual(before)
  })

  it('refuses testnet records under the public label', async () => {
    const h = new FakeHorizon()
    h.passphrase = NETWORK_PASSPHRASES.testnet
    const store = new MemoryStore()
    const source = new HorizonEffectsSource({ client: h.client(), network: 'public' })
    await expect(sync({ store, source, tenantId: T, accounts: [A] })).rejects.toThrow(/pinned to "Public Global Stellar Network/)
    expect(await store.getNetwork('public')).toBeNull()
  })

  it('does not check a server that does not say which chain it serves', async () => {
    const h = new FakeHorizon()
    const store = new MemoryStore()
    await sync({ store, source: new HorizonEffectsSource({ client: h.client(), network: 'public' }), tenantId: T, accounts: [A] })
    expect(await store.getNetwork('public')).toBeNull()
  })
})
