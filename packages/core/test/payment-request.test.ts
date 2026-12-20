import { describe, expect, it } from 'vitest'
import type { Expectation, NewExpectation, NewMovement } from '../src/index.js'
import {
  MemoryStore,
  Money,
  NATIVE,
  PaymentRequestError,
  asset,
  contractAsset,
  encodeAccountId,
  parseMuxedAddress,
  paymentMemo,
  paymentRequest,
  paymentRequestFor,
  paymentRequestJson,
  reconcile,
} from '../src/index.js'

const T = 'acme'
// A real account id: the muxed address is derived from its key, so the checksum must hold.
const ACCOUNT = encodeAccountId(new Uint8Array(32).fill(7))
const PAYER = encodeAccountId(new Uint8Array(32).fill(9))
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)
const usdc = (v: string) => Money.parse(v, USDC)
const NOW = new Date('2026-10-01T00:00:00Z')

const LINK_HEAD = `web+stellar:pay?destination=${ACCOUNT}`
const USDC_PARAMS = `asset_code=USDC&asset_issuer=${ISSUER}`
const TESTNET = 'network_passphrase=Test%20SDF%20Network%20%3B%20September%202015'

function expectation(over: Partial<Expectation> = {}): Expectation {
  return {
    id: 'exp-1',
    tenantId: T,
    seq: 1,
    reference: 'INV-1',
    account: ACCOUNT,
    direction: 'credit',
    amount: usdc('25.5'),
    muxedId: null,
    memo: null,
    payers: [],
    dueAt: null,
    expiresAt: null,
    status: 'open',
    cancelReason: null,
    metadata: {},
    fingerprintSuffix: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  }
}

describe('paymentRequest: which memo', () => {
  it('uses the memo the expectation asks for, even with a muxed id', () => {
    const r = paymentRequest({ expectation: expectation({ memo: { type: 'text', value: 'pay me' }, muxedId: 9001n }), network: 'public', now: NOW })
    expect(r.memo).toEqual({ type: 'text', value: 'pay me' })
    expect(r.muxedAddress).not.toBeNull()
    expect(r.uri).toBe(`${LINK_HEAD}&amount=25.5&${USDC_PARAMS}&memo=pay%20me&memo_type=MEMO_TEXT`)
    expect(r.warnings).toEqual([])
  })

  it('falls back to the muxed id as MEMO_ID, and gives the M... address', () => {
    const r = paymentRequest({ expectation: expectation({ muxedId: 9001n }), network: 'public', now: NOW })
    expect(r.memo).toEqual({ type: 'id', value: 9001n })
    expect(r.muxedAddress).toBe('MADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOAAAAAAAAABDFFTYA')
    expect(parseMuxedAddress(r.muxedAddress!)).toEqual({ account: ACCOUNT, id: 9001n })
    // The link names the G... account with a memo, never the M... address.
    expect(r.uri).toBe(`${LINK_HEAD}&amount=25.5&${USDC_PARAMS}&memo=9001&memo_type=MEMO_ID`)
  })

  it('falls back to the reference as MEMO_TEXT when it fits', () => {
    const r = paymentRequest({ expectation: expectation(), network: 'testnet', now: NOW })
    expect(r.memo).toEqual({ type: 'text', value: 'INV-1' })
    expect(r.muxedAddress).toBeNull()
    expect(r.uri).toBe(`${LINK_HEAD}&amount=25.5&${USDC_PARAMS}&memo=INV-1&memo_type=MEMO_TEXT&${TESTNET}`)
  })

  it('takes a reference of exactly 28 bytes, counted in UTF-8', () => {
    expect(paymentMemo({ memo: null, muxedId: null, reference: 'X'.repeat(28) })).toEqual({ type: 'text', value: 'X'.repeat(28) })
    // 14 two-byte characters are 28 bytes; one more character is 30.
    expect(paymentMemo({ memo: null, muxedId: null, reference: 'é'.repeat(14) })).not.toBeNull()
    expect(paymentMemo({ memo: null, muxedId: null, reference: 'é'.repeat(15) })).toBeNull()
  })

  it('sends no memo, with a warning, when the reference is too long for one', () => {
    const r = paymentRequest({ expectation: expectation({ reference: 'INVOICE-2026-ACME-CORPORATION-0001' }), network: 'public', now: NOW })
    expect(r.memo).toBeNull()
    expect(r.warnings.map((w) => w.code)).toEqual(['no_memo'])
    expect(r.uri).toBe(`${LINK_HEAD}&amount=25.5&${USDC_PARAMS}`)
  })

  it('sends a hash memo as base64, as SEP-7 asks, though nostro stores hex', () => {
    const hex = 'ab'.repeat(32)
    const r = paymentRequest({ expectation: expectation({ memo: { type: 'hash', value: hex } }), network: 'public', now: NOW })
    expect(r.memo).toEqual({ type: 'hash', value: hex })
    // base64 of 0xab * 32 is q6ur...q6s=, and `=` is URL-encoded.
    expect(r.uri).toBe(`${LINK_HEAD}&amount=25.5&${USDC_PARAMS}&memo=q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s%3D&memo_type=MEMO_HASH`)
    expect(paymentRequestJson(r).memo).toEqual({ type: 'hash', value: hex })
  })

  it('URL-encodes base64 + and / in a hash memo', () => {
    const hex = 'fb'.repeat(31) + 'ff'
    const r = paymentRequest({ expectation: expectation({ memo: { type: 'hash', value: hex } }), network: 'public', now: NOW })
    const b64 = Buffer.from(hex, 'hex').toString('base64')
    expect(b64).toMatch(/[+/]/)
    expect(r.uri).toBe(
      `${LINK_HEAD}&amount=25.5&${USDC_PARAMS}&memo=${b64.replace(/\+/g, '%2B').replace(/\//g, '%2F').replace(/=/g, '%3D')}&memo_type=MEMO_HASH`,
    )
  })

  it('encodes reserved characters in a text memo', () => {
    const r = paymentRequest({ expectation: expectation({ memo: { type: 'text', value: "A&B=C?d'(e)*!" } }), network: 'public', now: NOW })
    expect(r.uri).toBe(`${LINK_HEAD}&amount=25.5&${USDC_PARAMS}&memo=A%26B%3DC%3Fd%27%28e%29%2A%21&memo_type=MEMO_TEXT`)
  })
})

describe('paymentRequest: amount, asset and network', () => {
  it('asks only for what is still owed on a partly paid expectation', () => {
    const r = paymentRequest({ expectation: expectation({ status: 'partially_paid' }), network: 'public', allocated: 50_000_000n, now: NOW })
    expect(r.amount.toString()).toBe('20.5000000')
    expect(paymentRequestJson(r).amount).toBe('20.5000000')
    expect(r.uri).toBe(`${LINK_HEAD}&amount=20.5&${USDC_PARAMS}&memo=INV-1&memo_type=MEMO_TEXT`)
  })

  it('names native XLM by leaving the asset out', () => {
    const r = paymentRequest({ expectation: expectation({ amount: Money.parse('10', NATIVE) }), network: 'public', now: NOW })
    expect(r.asset).toBe(NATIVE)
    expect(r.uri).toBe(`${LINK_HEAD}&amount=10&memo=INV-1&memo_type=MEMO_TEXT`)
  })

  it('gives a contract token no link, with a warning', () => {
    const token = contractAsset(`C${'A'.repeat(55)}`)
    const r = paymentRequest({ expectation: expectation({ amount: Money.parse('3', token, 6) }), network: 'testnet', now: NOW })
    expect(r.uri).toBeNull()
    expect(r.asset).toBe(token)
    expect(r.memo).toEqual({ type: 'text', value: 'INV-1' })
    expect(r.warnings.map((w) => w.code)).toEqual(['no_link'])
  })

  it('warns when the expectation has expired', () => {
    const r = paymentRequest({ expectation: expectation({ expiresAt: new Date('2026-09-01T00:00:00Z') }), network: 'public', now: NOW })
    expect(r.warnings.map((w) => w.code)).toEqual(['expired'])
  })

  it('refuses a network other than public and testnet', () => {
    expect(() => paymentRequest({ expectation: expectation(), network: 'futurenet' })).toThrow(
      expect.objectContaining({ code: 'unknown_network' }) as Error,
    )
  })

  it('refuses a debit expectation, and a settled or cancelled one', () => {
    const codeOf = (e: Expectation) => {
      try {
        paymentRequest({ expectation: e, network: 'public' })
        return null
      } catch (err) {
        return err instanceof PaymentRequestError ? err.code : 'other'
      }
    }
    expect(codeOf(expectation({ direction: 'debit' }))).toBe('not_payable')
    expect(codeOf(expectation({ status: 'settled' }))).toBe('expectation_closed')
    expect(codeOf(expectation({ status: 'cancelled' }))).toBe('expectation_closed')
  })
})

/**
 * For each memo rule: build the payment a wallet would send from the request,
 * run reconcile(), and see the expectation settle.
 */
describe('paymentRequest: a payment built from it settles the expectation', () => {
  let n = 0
  async function settles(
    input: Omit<NewExpectation, 'tenantId' | 'account'>,
    pay: (r: ReturnType<typeof paymentRequest>) => Partial<NewMovement>,
    options: { prepaid?: string } = {},
  ) {
    const store = new MemoryStore({ now: () => NOW })
    const created = await store.transaction((tx) => tx.insertExpectation({ tenantId: T, account: ACCOUNT, ...input }))
    const movement = (over: Partial<NewMovement>): NewMovement => {
      n += 1
      return {
        tenantId: T,
        network: 'testnet',
        source: 'horizon',
        externalId: `effect-${n}`,
        account: ACCOUNT,
        direction: 'credit',
        kind: 'transfer',
        amount: input.amount,
        counterparty: PAYER,
        ledger: 1000 + n,
        txHash: n.toString(16).padStart(64, '0'),
        occurredAt: new Date('2026-10-05T12:00:00Z'),
        ...over,
      }
    }
    if (options.prepaid !== undefined) {
      const amount = Money.parse(options.prepaid, input.amount.asset, input.amount.decimals)
      await store.transaction((tx) => tx.insertMovements([movement({ amount, ...pay(paymentRequest({ expectation: created, network: 'testnet', now: NOW })) })]))
      await reconcile({ store, tenantId: T })
      expect((await store.getExpectation(T, created.id))?.status).toBe('partially_paid')
    }
    const request = (await paymentRequestFor({ store, tenantId: T, expectationId: created.id, network: 'testnet', now: NOW }))!
    await store.transaction((tx) => tx.insertMovements([movement({ amount: request.amount, ...pay(request) })]))
    const report = await reconcile({ store, tenantId: T })
    expect(report.exceptions).toEqual({})
    expect((await store.getExpectation(T, created.id))?.status).toBe('settled')
    return request
  }

  const withMemo = (r: ReturnType<typeof paymentRequest>) => ({ ...(r.memo === null ? {} : { memo: r.memo }) })

  it('the memo the expectation asks for', async () => {
    const r = await settles({ reference: 'INV-100', amount: usdc('12'), memo: { type: 'text', value: 'ORDER 77' } }, withMemo)
    expect(r.memo).toEqual({ type: 'text', value: 'ORDER 77' })
  })

  it('the muxed id as MEMO_ID, to the G... account', async () => {
    const r = await settles({ reference: 'INV-101', amount: usdc('12'), muxedId: 4242n }, withMemo)
    expect(r.memo).toEqual({ type: 'id', value: 4242n })
  })

  it('the M... address, with no memo', async () => {
    const r = await settles({ reference: 'INV-102', amount: usdc('12'), muxedId: 4343n }, (r) => ({ muxedId: parseMuxedAddress(r.muxedAddress!).id }))
    expect(r.muxedAddress).not.toBeNull()
  })

  it('the reference as MEMO_TEXT', async () => {
    const r = await settles({ reference: 'INV-103', amount: usdc('12') }, withMemo)
    expect(r.memo).toEqual({ type: 'text', value: 'INV-103' })
  })

  it('a hash memo', async () => {
    const hex = '0f'.repeat(32)
    const r = await settles({ reference: 'INV-104', amount: usdc('12'), memo: { type: 'hash', value: hex } }, withMemo)
    expect(r.memo).toEqual({ type: 'hash', value: hex })
  })

  it('the rest of a partly paid expectation', async () => {
    const r = await settles({ reference: 'INV-105', amount: usdc('12') }, withMemo, { prepaid: '5' })
    expect(r.amount.toString()).toBe('7.0000000')
  })
})

describe('paymentRequestFor', () => {
  it('returns null for an expectation in another tenant', async () => {
    const store = new MemoryStore({ now: () => NOW })
    const created = await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('1') }))
    expect(await paymentRequestFor({ store, tenantId: 'other', expectationId: created.id, network: 'public' })).toBeNull()
  })

  it('refuses an unknown network before reading the store', async () => {
    const store = new MemoryStore({ now: () => NOW })
    await expect(paymentRequestFor({ store, tenantId: T, expectationId: 'nope', network: 'mainnet' })).rejects.toMatchObject({ code: 'unknown_network' })
  })
})
