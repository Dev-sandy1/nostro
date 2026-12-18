import type { Movement } from '../../model/index.js'
import { Money } from '../../money/index.js'
import type { Candidate, MatchStrategy } from '../types.js'

/** How long before an expectation is recorded a payment for it may arrive. */
const EARLY_PAYMENT_MS = 7 * 24 * 60 * 60 * 1000

function fitsBase(movement: Movement, { expectation, remaining }: Candidate): boolean {
  if (expectation.fingerprintSuffix == null) return false
  if (expectation.amount.raw <= expectation.fingerprintSuffix) return false
  if (remaining.isZero()) return false
  if (!remaining.equals(expectation.amount)) return false
  if (remaining.asset !== movement.amount.asset || remaining.decimals !== movement.amount.decimals) return false
  const baseRaw = expectation.amount.raw - expectation.fingerprintSuffix
  if (movement.amount.raw !== baseRaw) return false
  const at = movement.occurredAt.getTime()
  if (expectation.expiresAt !== null && at > expectation.expiresAt.getTime()) return false
  return at >= expectation.createdAt.getTime() - EARLY_PAYMENT_MS
}

/**
 * Score 0.20 when a payment matches the exact base amount of a fingerprinted
 * expectation (i.e. the payer rounded off the sub-unit fingerprint suffix),
 * inside its time window.
 *
 * False-positive risk: multiple fingerprinted invoices for the same base
 * amount (e.g. 25.0000001 and 25.0000002) share the same base amount (25),
 * and a payer could send a round amount by coincidence. Scoring 0.20 (in the
 * `amount` family) puts the invoice in the exceptions queue as a suggestion
 * without settling even when corroborated by `known_payer` (0.20 + 0.40 -> 0.52
 * combined, still below the 0.70 threshold).
 */
export const roundedAmountStrategy: MatchStrategy = {
  name: 'rounded_amount',
  family: 'amount',
  evaluate(movement: Movement, candidate: Candidate, _all: readonly Candidate[]) {
    if (!fitsBase(movement, candidate)) return null
    const base = Money.fromRaw(
      candidate.expectation.amount.raw - candidate.expectation.fingerprintSuffix!,
      candidate.expectation.amount.asset,
      candidate.expectation.amount.decimals,
    )
    return {
      strategy: 'rounded_amount',
      family: 'amount',
      score: 0.2,
      reason: `amount matches base ${base.toString()} of fingerprinted invoice (suffix ${candidate.expectation.fingerprintSuffix!.toString()} omitted)`,
    }
  },
}
