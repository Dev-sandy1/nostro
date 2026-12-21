/**
 * What a business puts on an invoice so that the payment settles it.
 *
 * `reconcile()` settles a payment when the payer uses the right address, memo
 * and amount. `paymentRequest()` is the other half: given an expectation and
 * the network it will be paid on, it says which account to pay, which memo to
 * send, how much is still owed, and builds a SEP-7 `web+stellar:pay` link.
 *
 * The memo follows the rules in docs/matching.md, in this order:
 *
 * 1. The memo the expectation asks for, whatever its type.
 * 2. Else its muxed id as a `MEMO_ID`. Some wallets cannot pay an `M...`
 *    address; an id memo equal to the muxed id matches the same expectation.
 * 3. Else its reference as a `MEMO_TEXT`, when it fits in 28 bytes.
 * 4. Else no memo, with a warning: nothing the payer sends can identify it.
 *
 * The link always names the `G...` account with that memo, never the `M...`
 * address: SEP-7 asks for "a valid account ID or payment address" and does not
 * mention muxed accounts. It is not signed; nostro holds no keys.
 *
 * https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0007.md
 */
import type { Expectation, Memo, MemoJson } from '../model/index.js'
import { memoJson } from '../model/index.js'
import { Money } from '../money/index.js'
import type { AssetId } from '../money/index.js'
import { NATIVE, isContractAsset, isPoolAsset, issuerOf } from '../money/index.js'
import type { StoreReader } from '../store/index.js'
import { muxedAddress } from '../strkey.js'

/** The networks a payment request can name. */
export const PAYMENT_REQUEST_NETWORKS = ['public', 'testnet'] as const
export type PaymentRequestNetwork = (typeof PAYMENT_REQUEST_NETWORKS)[number]

/**
 * Network passphrases, from https://developers.stellar.org/docs/networks.
 * SEP-7 assumes the public network when `network_passphrase` is absent, so
 * only testnet adds it to a link.
 */
const PAYMENT_REQUEST_NETWORK_PASSPHRASES: Readonly<Record<PaymentRequestNetwork, string>> = {
  public: 'Public Global Stellar Network ; September 2015',
  testnet: 'Test SDF Network ; September 2015',
}

/** A text memo holds at most this many bytes of UTF-8. */
export { PAYMENT_REQUEST_NETWORK_PASSPHRASES }

export const TEXT_MEMO_MAX_BYTES = 28

export type PaymentRequestWarningCode =
  /** No memo was asked for, there is no muxed id, and the reference is longer than a text memo. */
  | 'no_memo'
  /** The asset is a contract token or a pool share: SEP-7 names assets by code and issuer, so there is no link. */
  | 'no_link'
  /** The expectation has an expiry in the past: a payment now will not settle it. */
  | 'expired'

export interface PaymentRequestWarning {
  readonly code: PaymentRequestWarningCode
  readonly detail: string
}

export interface PaymentRequest {
  readonly expectationId: string
  readonly reference: string
  readonly network: PaymentRequestNetwork
  /** The `G...` account to pay. */
  readonly account: string
  /** The `M...` address issued for this expectation, or null without a muxed id. */
  readonly muxedAddress: string | null
  /** The memo the payer should send with a payment to `account`, or null when none can identify it. */
  readonly memo: Memo | null
  /** What is still owed: the expected amount less what has been allocated. */
  readonly amount: Money
  readonly asset: AssetId
  /** A SEP-7 `web+stellar:pay` link, or null for a contract token or pool share. Not signed. */
  readonly uri: string | null
  readonly warnings: readonly PaymentRequestWarning[]
}

export type PaymentRequestErrorCode = 'unknown_network' | 'not_payable' | 'expectation_closed'

/**
 * Why no payment request can be made: an unknown network (`unknown_network`),
 * a debit expectation, which you pay rather than ask for (`not_payable`), or a
 * settled or cancelled one, which nothing more can be paid towards
 * (`expectation_closed`).
 */
export class PaymentRequestError extends Error {
  constructor(
    public readonly code: PaymentRequestErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'PaymentRequestError'
  }
}

export interface PaymentRequestInput {
  readonly expectation: Expectation
  /** `public` or `testnet`. An expectation does not record its network, so this is required. */
  readonly network: string
  /** Raw units already allocated to the expectation. Defaults to nothing. */
  readonly allocated?: bigint
  /** Compared with `expiresAt` for the `expired` warning. Defaults to the current time. */
  readonly now?: Date
}

export function isPaymentRequestNetwork(network: string): network is PaymentRequestNetwork {
  return (PAYMENT_REQUEST_NETWORKS as readonly string[]).includes(network)
}

function checkNetwork(network: string): PaymentRequestNetwork {
  if (isPaymentRequestNetwork(network)) return network
  throw new PaymentRequestError(
    'unknown_network',
    `network must be one of ${PAYMENT_REQUEST_NETWORKS.join(', ')}; got ${JSON.stringify(network)}.`,
  )
}

/** The memo a payer should send for this expectation, by the rules above, or null. */
export function paymentMemo(expectation: Pick<Expectation, 'memo' | 'muxedId' | 'reference'>): Memo | null {
  if (expectation.memo !== null) return expectation.memo
  if (expectation.muxedId !== null) return { type: 'id', value: expectation.muxedId }
  if (Buffer.byteLength(expectation.reference, 'utf8') <= TEXT_MEMO_MAX_BYTES) {
    return { type: 'text', value: expectation.reference }
  }
  return null
}

/** Turn an expectation into what a payer needs to settle it. Pure: no store, no network. */
export function paymentRequest(input: PaymentRequestInput): PaymentRequest {
  const { expectation: e } = input
  const network = checkNetwork(input.network)
  if (e.direction !== 'credit') {
    throw new PaymentRequestError('not_payable', `Expectation ${e.reference} is a debit: it is money you pay, not money you ask for.`)
  }
  if (e.status === 'settled' || e.status === 'cancelled') {
    throw new PaymentRequestError('expectation_closed', `Expectation ${e.reference} is ${e.status}; nothing more can be paid towards it.`)
  }

  const allocated = Money.fromRaw(input.allocated ?? 0n, e.amount.asset, e.amount.decimals)
  const amount = e.amount.subtract(allocated)
  const memo = paymentMemo(e)
  const warnings: PaymentRequestWarning[] = []
  if (memo === null) {
    warnings.push({
      code: 'no_memo',
      detail:
        `The reference is longer than a ${TEXT_MEMO_MAX_BYTES}-byte text memo, and the expectation has no memo or muxed id, ` +
        'so nothing the payer sends can identify the payment. Give the expectation a muxed id or a memo.',
    })
  }
  const linkable = !isContractAsset(e.amount.asset) && !isPoolAsset(e.amount.asset)
  if (!linkable) {
    warnings.push({
      code: 'no_link',
      detail: 'SEP-7 names assets by code and issuer, so a contract token has no web+stellar:pay link.',
    })
  }
  const now = input.now ?? new Date()
  if (e.expiresAt !== null && e.expiresAt.getTime() <= now.getTime()) {
    warnings.push({
      code: 'expired',
      detail: `The expectation expired at ${e.expiresAt.toISOString()}; a payment now will not settle it.`,
    })
  }

  return {
    expectationId: e.id,
    reference: e.reference,
    network,
    account: e.account,
    muxedAddress: muxedAddressOf(e),
    memo,
    amount,
    asset: e.amount.asset,
    uri: linkable ? sep7PayUri({ destination: e.account, amount, memo, network }) : null,
    warnings,
  }
}

/**
 * Read what is allocated to an expectation and build its payment request.
 * Returns null when the expectation does not exist in this tenant.
 */
export async function paymentRequestFor(options: {
  readonly store: StoreReader
  readonly tenantId: string
  readonly expectationId: string
  readonly network: string
  readonly now?: Date
}): Promise<PaymentRequest | null> {
  const { store, tenantId } = options
  // Refuse a bad network before looking the expectation up.
  checkNetwork(options.network)
  const expectation = await store.getExpectation(tenantId, options.expectationId)
  if (expectation === null) return null
  const sums = await store.sumAllocations({ tenantId, expectationIds: [expectation.id] })
  return paymentRequest({
    expectation,
    network: options.network,
    allocated: sums.get(expectation.id) ?? 0n,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
}

/** The M... address for the expectation's muxed id; null without one, or for an account that is not a G... key. */
function muxedAddressOf(e: Expectation): string | null {
  if (e.muxedId === null) return null
  try {
    return muxedAddress(e.account, e.muxedId)
  } catch {
    return null
  }
}

const MEMO_TYPES: Readonly<Record<Memo['type'], string>> = {
  text: 'MEMO_TEXT',
  id: 'MEMO_ID',
  hash: 'MEMO_HASH',
  return: 'MEMO_RETURN',
}

/**
 * SEP-7 values are URL-encoded. `encodeURIComponent` leaves `-_.!~*'()`
 * alone; RFC 3986 reserves the last five, so encode them too.
 */
function encodeValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** A decimal amount without trailing zeros: `25.5000000` becomes `25.5`, `10.0000000` becomes `10`. */
function decimalAmount(amount: Money): string {
  const text = amount.toString()
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text
}

/**
 * Build a SEP-7 `web+stellar:pay` link. The memo value is sent as SEP-7 asks:
 * text as it is, an id in decimal, and a hash or return memo as the base64 of
 * its 32 bytes (nostro stores them as hex).
 */
export function sep7PayUri(options: {
  readonly destination: string
  readonly amount: Money
  readonly memo: Memo | null
  readonly network: PaymentRequestNetwork
}): string {
  const { destination, amount, memo, network } = options
  const params: [string, string][] = [['destination', destination]]
  if (amount.isPositive()) params.push(['amount', decimalAmount(amount)])
  if (amount.asset !== NATIVE) {
    const issuer = issuerOf(amount.asset)
    if (issuer === null) throw new Error(`SEP-7 cannot name ${amount.asset}: it has no code and issuer.`)
    params.push(['asset_code', amount.asset.slice(0, amount.asset.indexOf(':'))], ['asset_issuer', issuer])
  }
  if (memo !== null) {
    const value =
      memo.type === 'hash' || memo.type === 'return'
        ? Buffer.from(memo.value, 'hex').toString('base64')
        : String(memo.value)
    params.push(['memo', value], ['memo_type', MEMO_TYPES[memo.type]])
  }
  if (network !== 'public') params.push(['network_passphrase', PAYMENT_REQUEST_NETWORK_PASSPHRASES[network]])
  return `web+stellar:pay?${params.map(([k, v]) => `${k}=${encodeValue(v)}`).join('&')}`
}

/** The wire form: amounts as exact decimal strings, an id memo's value in decimal, a hash memo's in hex. */
export interface PaymentRequestJson {
  readonly expectationId: string
  readonly reference: string
  readonly network: PaymentRequestNetwork
  readonly account: string
  readonly muxedAddress: string | null
  readonly memo: MemoJson | null
  readonly amount: string
  readonly asset: AssetId
  readonly uri: string | null
  readonly warnings: readonly PaymentRequestWarning[]
}

export function paymentRequestJson(r: PaymentRequest): PaymentRequestJson {
  return {
    expectationId: r.expectationId,
    reference: r.reference,
    network: r.network,
    account: r.account,
    muxedAddress: r.muxedAddress,
    memo: memoJson(r.memo),
    amount: r.amount.toString(),
    asset: r.asset,
    uri: r.uri,
    warnings: r.warnings.map((w) => ({ code: w.code, detail: w.detail })),
  }
}
