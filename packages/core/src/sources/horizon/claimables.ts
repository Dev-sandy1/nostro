/**
 * Horizon claimable-balance records: parsing, and the create operation that
 * says where a claimed balance came from (#179, #180).
 *
 * `GET /claimable_balances?claimant=G...` lists the balances waiting for an
 * account. Each record carries an id, asset, amount, sponsor (the creator),
 * claimants with their predicates, and the ledger it last changed in. After a
 * balance has been claimed, `GET /claimable_balances/{id}/operations?join=transactions`
 * still returns its create operation, with the sender and the memo the payer
 * wrote — which is what lets a claimed balance be matched by the payer's own
 * memo rather than the claimer's.
 */
import type { Memo } from '../../model/index.js'
import { Money, NATIVE, asset, parseAsset } from '../../money/index.js'
import type { AssetId } from '../../money/index.js'
import type { HorizonClient } from './client.js'
import { HorizonError } from './client.js'
import type { HorizonOperation, HorizonTransaction } from './records.js'
import type { HorizonClaimant } from './predicates.js'

/** `GET /claimable_balances`. */
export interface HorizonClaimableBalance {
  readonly id: string
  readonly paging_token: string
  readonly asset: string
  readonly amount: string
  readonly sponsor: string
  readonly claimants: readonly HorizonClaimant[]
  readonly last_modified_ledger: number
  readonly created_at?: string
}

/** A claimable balance normalised for the waiting-balance table (#180). */
export interface ParsedClaimable {
  readonly balanceId: string
  readonly asset: AssetId
  readonly amount: Money
  readonly creator: string | null
  readonly claimants: readonly HorizonClaimant[]
  readonly ledger: number
  readonly createdAt: Date | null
}

/** Where a claimed balance came from, once its create operation was read. */
export interface ClaimableOrigin {
  readonly balanceId: string
  readonly creator: string | null
  readonly memo: Memo | null
  readonly txHash: string | null
  readonly ledger: number | null
}

/** Parse one Horizon claimable-balance record. */
export function parseClaimable(record: HorizonClaimableBalance): ParsedClaimable {
  const id = record.asset === 'native' || record.asset === undefined || record.asset === ''
    ? NATIVE
    : record.asset.includes(':')
      ? parseAsset(record.asset)
      : asset(record.asset, record.sponsor)
  return {
    balanceId: record.id,
    asset: id,
    amount: Money.parse(record.amount, id),
    creator: record.sponsor ?? null,
    claimants: record.claimants ?? [],
    ledger: record.last_modified_ledger,
    createdAt: record.created_at === undefined ? null : new Date(record.created_at),
  }
}

function memoOf(tx: HorizonTransaction | undefined): Memo | null {
  if (tx === undefined) return null
  switch (tx.memo_type) {
    case 'text':
      return { type: 'text', value: tx.memo ?? '' }
    case 'id':
      return { type: 'id', value: BigInt(tx.memo ?? '0') }
    default:
      return null
  }
}

/**
 * Read the create operation of a claimable balance, joined with its
 * transaction, and reduce it to the origin facts of the claim (#179).
 *
 * Returns `null` when Horizon no longer keeps the creation (a pruned balance),
 * which is not an enrichment failure: the claim is recorded without an origin.
 */
export async function claimableOrigin(
  client: HorizonClient,
  balanceId: string,
): Promise<ClaimableOrigin | null> {
  const pages = 5
  let cursor: string | undefined
  for (let page = 0; page < pages; page++) {
    let records: readonly HorizonOperation[]
    try {
      const result = await client.page<HorizonOperation>(
        `/claimable_balances/${encodeURIComponent(balanceId)}/operations`,
        { order: 'asc', limit: 200, join: 'transactions', ...(cursor === undefined ? {} : { cursor }) },
      )
      records = result.records
      cursor = result.lastCursor ?? undefined
    } catch (err) {
      // The balance is gone from Horizon's index: nothing to look up.
      if (err instanceof HorizonError && (err.status === 404 || err.status === 410)) return null
      throw err
    }
    for (const op of records) {
      if (op.type !== 'create_claimable_balance') continue
      const tx = op.transaction
      return {
        balanceId,
        creator: op.sponsor ?? op.source_account ?? null,
        memo: memoOf(tx),
        txHash: op.transaction_hash ?? tx?.hash ?? null,
        ledger: tx?.ledger ?? null,
      }
    }
    if (records.length < 200) return null
  }
  return null
}

/** Page the balances waiting for one claimant account. */
export async function listClaimables(
  client: HorizonClient,
  account: string,
  limit = 200,
): Promise<ParsedClaimable[]> {
  const out: ParsedClaimable[] = []
  let cursor: string | undefined
  for (let page = 0; page < 50; page++) {
    const result = await client.page<HorizonClaimableBalance>('/claimable_balances', {
      claimant: account,
      order: 'asc',
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    })
    out.push(...result.records.map(parseClaimable))
    if (result.records.length < limit) return out
    cursor = result.lastCursor ?? undefined
  }
  return out
}
