/**
 * Every Horizon effect, operation and memo type nostro knows, and what it
 * does with each one (issue #169). A type outside these tables is unknown:
 * sync opens a `SOURCE_GAP_DETECTED` exception for it instead of passing over
 * it in silence.
 *
 * Checked against Horizon 23 (go-stellar-sdk protocols/horizon/effects/main.go
 * and protocols/horizon/operations/main.go).
 */
export const KNOWN_TYPES_HORIZON_VERSION = '23'

/** `value`: the effect can move money and the normaliser reads it. `no_value`: bookkeeping only. */
export type EffectHandling = 'value' | 'no_value'

export interface KnownEffect {
  readonly type: string
  readonly handling: EffectHandling
  /** Why a `no_value` effect gives no movement, or how a `value` effect is read. */
  readonly reason: string
}

export interface KnownOperation {
  readonly type: string
  /** Where the counterparty of a credit or debit comes from, or `no_sender`. */
  readonly sender: 'operation' | 'asset_balance_changes' | 'no_sender'
  readonly reason: string
}

const value = (type: string, reason: string): KnownEffect => ({ type, handling: 'value', reason })
const none = (type: string, reason: string): KnownEffect => ({ type, handling: 'no_value', reason })

export const KNOWN_EFFECTS: readonly KnownEffect[] = [
  value('account_created', 'starting balance, unless the same operation credits the account'),
  value('account_credited', 'credit read from the effect, sender from the operation'),
  value('account_debited', 'debit read from the effect, recipient from the operation'),
  value('trade', 'both legs of an order book trade'),
  value('liquidity_pool_trade', 'both legs of a pool swap, unless the account is debited directly'),
  value('liquidity_pool_deposited', 'reserves out and pool shares in'),
  value('liquidity_pool_withdrew', 'reserves in and pool shares out'),
  value('liquidity_pool_revoked', 'pool shares revoked with a trustline'),
  none('contract_credited', 'contract balances: the account sees the SAC transfer as account_credited'),
  none('contract_debited', 'contract balances: the account sees the SAC transfer as account_debited'),
  none('account_removed', 'merge: the balance moves as account_debited'),
  none('account_thresholds_updated', 'account settings'),
  none('account_home_domain_updated', 'account settings'),
  none('account_flags_updated', 'account settings'),
  none('account_inflation_destination_updated', 'account settings'),
  none('signer_created', 'signers'),
  none('signer_removed', 'signers'),
  none('signer_updated', 'signers'),
  none('trustline_created', 'trustlines'),
  none('trustline_removed', 'trustlines'),
  none('trustline_updated', 'trustlines'),
  none('trustline_authorized', 'trustlines'),
  none('trustline_deauthorized', 'trustlines'),
  none('trustline_authorized_to_maintain_liabilities', 'trustlines'),
  none('trustline_flags_updated', 'trustlines'),
  none('offer_created', 'offers: fills arrive as trade'),
  none('offer_removed', 'offers: fills arrive as trade'),
  none('offer_updated', 'offers: fills arrive as trade'),
  none('data_created', 'account data entries'),
  none('data_removed', 'account data entries'),
  none('data_updated', 'account data entries'),
  none('sequence_bumped', 'sequence numbers'),
  none('claimable_balance_created', 'the locked amount moves as account_debited'),
  none('claimable_balance_claimant_created', 'claimable balance bookkeeping'),
  none('claimable_balance_claimed', 'the claimed amount moves as account_credited'),
  none('claimable_balance_clawed_back', 'claimable balance bookkeeping'),
  none('account_sponsorship_created', 'sponsorship'),
  none('account_sponsorship_updated', 'sponsorship'),
  none('account_sponsorship_removed', 'sponsorship'),
  none('trustline_sponsorship_created', 'sponsorship'),
  none('trustline_sponsorship_updated', 'sponsorship'),
  none('trustline_sponsorship_removed', 'sponsorship'),
  none('data_sponsorship_created', 'sponsorship'),
  none('data_sponsorship_updated', 'sponsorship'),
  none('data_sponsorship_removed', 'sponsorship'),
  none('claimable_balance_sponsorship_created', 'sponsorship'),
  none('claimable_balance_sponsorship_updated', 'sponsorship'),
  none('claimable_balance_sponsorship_removed', 'sponsorship'),
  none('signer_sponsorship_created', 'sponsorship'),
  none('signer_sponsorship_updated', 'sponsorship'),
  none('signer_sponsorship_removed', 'sponsorship'),
  none('liquidity_pool_created', 'pool bookkeeping'),
  none('liquidity_pool_removed', 'pool bookkeeping'),
]

const op = (type: string, sender: KnownOperation['sender'], reason: string): KnownOperation => ({ type, sender, reason })

export const KNOWN_OPERATIONS: readonly KnownOperation[] = [
  op('create_account', 'operation', 'funder for the new account, new account for the funder'),
  op('payment', 'operation', 'from and to'),
  op('path_payment_strict_receive', 'operation', 'from and to'),
  op('path_payment_strict_send', 'operation', 'from and to'),
  op('account_merge', 'operation', 'merged account and destination'),
  op('clawback', 'operation', 'holder and issuer'),
  op('invoke_host_function', 'asset_balance_changes', 'the matching asset balance change'),
  op('manage_sell_offer', 'no_sender', 'trades name the seller on the effect'),
  op('manage_buy_offer', 'no_sender', 'trades name the seller on the effect'),
  op('create_passive_sell_offer', 'no_sender', 'trades name the seller on the effect'),
  op('liquidity_pool_deposit', 'no_sender', 'the other side is the pool'),
  op('liquidity_pool_withdraw', 'no_sender', 'the other side is the pool'),
  op('create_claimable_balance', 'no_sender', 'the claimant is not known until the claim'),
  op('claim_claimable_balance', 'no_sender', 'Horizon does not name who created the balance'),
  op('clawback_claimable_balance', 'no_sender', 'issuer clawback with no holder account'),
  op('set_options', 'no_sender', 'moves no value'),
  op('change_trust', 'no_sender', 'moves no value, except pool shares revoked'),
  op('allow_trust', 'no_sender', 'moves no value, except pool shares revoked'),
  op('set_trust_line_flags', 'no_sender', 'moves no value, except pool shares revoked'),
  op('manage_data', 'no_sender', 'moves no value'),
  op('bump_sequence', 'no_sender', 'moves no value'),
  op('inflation', 'no_sender', 'disabled since protocol 12'),
  op('begin_sponsoring_future_reserves', 'no_sender', 'moves no value'),
  op('end_sponsoring_future_reserves', 'no_sender', 'moves no value'),
  op('revoke_sponsorship', 'no_sender', 'moves no value'),
  op('extend_footprint_ttl', 'no_sender', 'fees only'),
  op('restore_footprint', 'no_sender', 'fees only'),
]

/** Memo types nostro reads. `none` is an empty memo, which is not the same as an unknown one. */
export const KNOWN_MEMO_TYPES: readonly string[] = ['none', 'text', 'id', 'hash', 'return']

const effects = new Map(KNOWN_EFFECTS.map((e) => [e.type, e]))
const operations = new Map(KNOWN_OPERATIONS.map((o) => [o.type, o]))
const memos = new Set(KNOWN_MEMO_TYPES)

/** The table entry for an effect type, or undefined when nostro does not know it. */
export function isKnownEffect(type: string): KnownEffect | undefined {
  return effects.get(type)
}

/** The table entry for an operation type, or undefined when nostro does not know it. */
export function isKnownOperation(type: string): KnownOperation | undefined {
  return operations.get(type)
}

/** Whether nostro knows this memo type. */
export function isKnownMemoType(type: string): boolean {
  return memos.has(type)
}
