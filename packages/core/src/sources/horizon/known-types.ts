/**
 * Known Horizon types and how nostro handles them.
 * 
 * This list is checked against Horizon's own effect and operation lists.
 * Types not in this table are treated as unknown and handled accordingly.
 * 
 * Checked against go-stellar-sdk protocols/horizon/effects/main.go
 * and protocols/horizon/operations/main.go.
 */

// Unknown effect types that nostro should recognise and handle.
// Each entry has: the type name, whether it has a value, and the movement kind.
export interface KnownEffect {
  readonly type: string
  /** Whether this effect moves value (has a financial impact). */
  readonly value: boolean
  /** The movement kind when this effect moves value, or null. */
  readonly movementKind: string | null
  /** A short reason for the movement, or null. */
  readonly reason: string | null
}

// Known operation types and how nostro handles them.
// Each entry has: the type name, whether it has a sender, and the sender rule.
export interface KnownOperation {
  readonly type: string
  /** Whether this operation has a sender (counterparty). */
  readonly hasSender: boolean
  /** How to determine the sender, or null if no_sender. */
  readonly senderRule: string | null
  /** A short reason, or null. */
  readonly reason: string | null
}

// Known memo types and how nostro handles them.
export interface KnownMemoType {
  readonly type: string
  /** Whether this is a valid memo type that nostro can parse. */
  readonly valid: boolean
}

/**
 * Operations whose sender is the account itself (no counterparty).
 * These operations move value but have no external sender.
 */
export const OPERATIONS_NO_SENDER: readonly KnownOperation[] = [
  { type: 'create_account', hasSender: false, senderRule: null, reason: null },
  { type: 'account_merge', hasSender: false, senderRule: null, reason: null },
  { type: 'clawback_claimable_balance', hasSender: false, senderRule: null, reason: 'no_sender' },
  { type: 'clawback', hasSender: true, senderRule: 'credit ? op.from : op.source_account', reason: null },
]

/**
 * Operations that have a sender (counterparty) determined by the operation type
 * and direction (credit/debit).
 */
export const OPERATIONS_WITH_SENDER: readonly KnownOperation[] = [
  { type: 'payment', hasSender: true, senderRule: 'credit ? op.from : op.to', reason: null },
  { type: 'path_payment_strict_send', hasSender: true, senderRule: 'credit ? op.from : op.to', reason: null },
  { type: 'path_payment_strict_receive', hasSender: true, senderRule: 'credit ? op.to : op.from', reason: null },
  { type: 'manage_sell_offer', hasSender: true, senderRule: 'credit ? op.seller : null', reason: null },
  { type: 'buy_offer', hasSender: true, senderRule: 'credit ? op.bid : null', reason: null },
  { type: 'create_claimable_balance', hasSender: true, senderRule: 'credit ? op.authorizer : null', reason: null },
  { type: 'set_options', hasSender: false, senderRule: null, reason: null },
  { type: 'change_trust', hasSender: false, senderRule: null, reason: null },
  { type: 'allow_trust', hasSender: false, senderRule: null, reason: null },
  { type: 'payment', hasSender: true, senderRule: 'credit ? op.from : op.to', reason: null },
  { type: 'manage_sell_offer', hasSender: true, senderRule: 'credit ? op.seller : null', reason: null },
  { type: 'buy_offer', hasSender: true, senderRule: 'credit ? op.bid : null', reason: null },
  { type: 'create_claimable_balance', hasSender: true, senderRule: 'credit ? op.authorizer : null', reason: null },
]

/**
 * Memo types that nostro can parse and display.
 */
export const MEME_TYPES: readonly KnownMemoType[] = [
  { type: 'text', valid: true },
  { type: 'id', valid: true },
  { type: 'hash', valid: true },
  { type: 'return', valid: true },
]

/**
 * Unknown effect types that will be reported as gaps.
 * This is not an exhaustive list - new types will be added as they are discovered.
 * Types not in either KNOWN_EFFECTS or OPERATIONS_NO_SENDER/OPERATIONS_WITH_SENDER
 * are treated as unknown effects.
 */
export const KNOWN_EFFECTS: readonly KnownEffect[] = [
  // Value effects (move money)
  { type: 'account_credited', value: true, movementKind: 'transfer', reason: null },
  { type: 'account_debited', value: true, movementKind: 'transfer', reason: null },
  { type: 'trade', value: true, movementKind: 'transfer', reason: null },
  { type: 'liquidity_pool_trade', value: true, movementKind: 'transfer', reason: null },
  { type: 'liquidity_pool_deposited', value: true, movementKind: 'transfer', reason: null },
  { type: 'liquidity_pool_withdrew', value: true, movementKind: 'transfer', reason: null },
  { type: 'claim_claimable_balance', value: true, movementKind: 'transfer', reason: null },
  { type: 'claim_claimable_balance', value: true, movementKind: 'transfer', reason: null },
  // Non-value effects (no financial impact)
  { type: 'signer_injected', value: false, movementKind: null, reason: null },
  { type: 'signer_removed', value: false, movementKind: null, reason: null },
  { type: 'trustline_created', value: false, movementKind: null, reason: null },
  { type: 'trustline_removed', value: false, movementKind: null, reason: null },
  { type: 'claimable_balance_suspended', value: false, movementKind: null, reason: null },
  { type: 'claimable_balance_unsuspended', value: false, movementKind: null, reason: null },
  { type: 'inflation', value: false, movementKind: null, reason: null },
  { type: 'manage_data', value: false, movementKind: null, reason: null },
  { type: 'bsequence', value: false, movementKind: null, reason: null },
  { type: 'bvoting', value: false, movementKind: null, reason: null },
]

/**
 * Returns the known effect for a given type, or undefined if the type is unknown.
 */
export function isKnownEffect(type: string): KnownEffect | undefined {
  return KNOWN_EFFECTS.find((e) => e.type === type)
}

/**
 * Returns the known operation for a given type, or undefined if the type is unknown.
 */
export function isKnownOperation(type: string): KnownOperation | undefined {
  // Check NO_SENDER operations first
  const noSender = OPERATIONS_NO_SENDER.find((o) => o.type === type)
  if (noSender) return noSender
  // Check WITH_SENDER operations
  const withSender = OPERATIONS_WITH_SENDER.find((o) => o.type === type)
  if (withSender) return withSender
  return undefined
}

/**
 * Returns the known memo type for a given type, or undefined if the type is unknown.
 */
export function isKnownMemoType(type: string): KnownMemoType | undefined {
  return MEME_TYPES.find((m) => m.type === type)
}
