import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, asset, decide, pickFingerprintSuffix, reconcile } from '../src/index.js'

const T = 'acme'
const ACCOUNT = `G${'A'.repeat(55)}`
const PAYER = `G${'B'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)

let n = 0
const payment = (over: Record<string, unknown> = {}) => ({
  tenantId: T,
  network: 'testnet',
  source: 'horizon',
  externalId: `fp-${++n}`,
  account: ACCOUNT,
  direction: 'credit' as const,
  kind: 'transfer' as const,
  amount: usdc('25'),
  counterparty: PAYER,
  ledger: 100 + n,
  txHash: n.toString(16).padStart(64, '0'),
  occurredAt: new Date(),
  ...over,
})

describe('amount fingerprints (#186)', () => {
  it('scores a rounded payment under rounded_amount (0.20) so it never settles automatically', async () => {
    const store = new MemoryStore()
    const inv = await store.transaction((tx) =>
      tx.insertExpectation({
        tenantId: T,
        reference: 'FP-R1',
        account: ACCOUNT,
        amount: usdc('25'),
        payers: [PAYER],
        fingerprintSuffix: 'allocate',
      }),
    )
    expect(inv.amount.toString()).toBe('25.0000001')

    const [m] = (await store.transaction((tx) => tx.insertMovements([payment({ amount: usdc('25') })]))).inserted
    const report = await reconcile({ store, tenantId: T })
    expect(report.allocated).toBe(0)
    expect(report.exceptions.AMBIGUOUS_MATCH).toBe(1)

    const dec = await store.getDecision(T, m!.id)
    expect(dec).not.toBeNull()
    const candidates = (dec!.snapshot.evidence as { candidates: { expectationId: string; signals: { strategy: string; score: number }[] }[] }).candidates
    expect(candidates).toHaveLength(1)
    expect(candidates[0]!.expectationId).toBe(inv.id)
    expect(candidates[0]!.signals.some((s) => s.strategy === 'rounded_amount' && s.score === 0.2)).toBe(true)

    // Even with threshold 0.5, 0.20 + known_payer (0.40) = 0.52? Wait: 1 - (0.8 * 0.6) = 0.52,
    // at default 0.70 threshold it never settles.
    const dDefault = decide(m!, [{ expectation: inv, remaining: inv.amount }])
    expect(dDefault.outcome).toBe('exception')
  })

  it('handles a late payment after a suffix has been released and reused', async () => {
    const store = new MemoryStore()
    const first = await store.transaction((tx) =>
      tx.insertExpectation({
        tenantId: T,
        reference: 'FP-FIRST',
        account: ACCOUNT,
        amount: usdc('25'),
        payers: [PAYER],
        fingerprintSuffix: 'allocate',
      }),
    )
    expect(first.fingerprintSuffix).toBe(1n)

    // First invoice settles by memo.
    await store.transaction((tx) =>
      tx.insertMovements([payment({ amount: usdc('25.0000001'), memo: { type: 'text', value: 'FP-FIRST' } })]),
    )
    await reconcile({ store, tenantId: T })
    expect((await store.getExpectation(T, first.id))!.status).toBe('settled')

    // Suffix 1 is now reused by a second invoice for a different amount (50) and no known payer.
    const second = await store.transaction((tx) =>
      tx.insertExpectation({
        tenantId: T,
        reference: 'FP-SECOND',
        account: ACCOUNT,
        amount: usdc('50'),
        fingerprintSuffix: 'allocate',
      }),
    )
    expect(second.fingerprintSuffix).toBe(1n)
    expect(second.amount.toString()).toBe('50.0000001')

    // A late payment for 25.0000001 does NOT settle second (50.0000001) and goes to exceptions.
    const [late] = (await store.transaction((tx) => tx.insertMovements([payment({ amount: usdc('25.0000001') })]))).inserted
    await reconcile({ store, tenantId: T })
    expect((await store.getMovement(T, late!.id))!.disposition).toBe('exception')
    expect((await store.getExpectation(T, second.id))!.status).toBe('open')
  })

  it('skips suffixes whose sum equals another open amount and fails clearly when 1..9999 are full', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) =>
      tx.insertExpectation({
        tenantId: T,
        reference: 'OPEN-COLLIDE',
        account: ACCOUNT,
        amount: usdc('25.0000001'),
      }),
    )
    const fp = await store.transaction((tx) =>
      tx.insertExpectation({
        tenantId: T,
        reference: 'FP-SKIP',
        account: ACCOUNT,
        amount: usdc('25'),
        fingerprintSuffix: 'allocate',
      }),
    )
    expect(fp.fingerprintSuffix).toBe(2n)
    expect(fp.amount.toString()).toBe('25.0000002')

    const full = new Set<bigint>()
    for (let i = 1n; i <= 9_999n; i++) full.add(i)
    expect(() => pickFingerprintSuffix(250_000_000n, full, new Set())).toThrow(/no free fingerprint suffix/)
  })
})
