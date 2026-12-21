/**
 * Cost basis tracking and realised gains on disposals (issues #60 and #211).
 *
 * All amounts are exact bigints and Money, never floats.
 *
 * ## How it works
 *
 * - Each credit opens a lot at the value it had when it arrived (from its valuation).
 *   A credit without a valuation opens a lot of unknown cost and is listed in `unvaluedCredits`.
 * - Each wallet opened with `openAccount()` (`nostro open`) opens a lot per asset, dated at the
 *   opening. Its cost comes from `openingCosts`, keyed by wallet and asset; without one the cost is
 *   unknown and the opening is listed in `unvaluedOpenings`.
 * - Each debit, including fees, consumes the wallet's lots by the chosen method (FIFO / LIFO by lot
 *   date) and is a disposal.
 * - A transfer between two wallets of the same entity (an internal transfer link with
 *   `sameEntity: true`) is not a disposal: the debit takes lots by the method and the credit
 *   receives the same slices, with their original dates and costs. Nothing is sold, so no gain is
 *   reported. A transfer between entities (`sameEntity: false`) stays a disposal and a new lot: two
 *   legal entities traded.
 * - The lots are always worked out from the tenant's full history of the asset, then the report is
 *   filtered to the wallet, entity and period asked for, so a transfer with only one leg in the
 *   selection still carries its cost.
 * - Splitting a lot's cost across a partial disposal uses integer round-half-up arithmetic:
 *     proportionalCost = (takeRaw * originalCostRaw + originalAmountRaw / 2n) / originalAmountRaw
 *   When the remainder of a lot is consumed, the exact remaining cost is taken.
 *   So open lots plus disposals always add up to openings plus credits, in amount and in cost.
 * - Valuations are read in batches, not one query per movement.
 *
 * Bookkeeping only — not tax advice. Local rules and tax treatments differ.
 */
import type { AccountOpening, InternalTransferLink, Movement, MovementValuation } from '../model/index.js'
import { ValidationError } from '../model/index.js'
import type { AssetId } from '../money/index.js'
import { Money, STROOP_DECIMALS } from '../money/index.js'
import type { Store } from '../store/index.js'

export type CostBasisMethod = 'fifo' | 'lifo'

/** The methods `costBasis()` accepts; anything else is refused. */
export const COST_BASIS_METHODS: readonly CostBasisMethod[] = ['fifo', 'lifo']

export function isCostBasisMethod(value: unknown): value is CostBasisMethod {
  return typeof value === 'string' && (COST_BASIS_METHODS as readonly string[]).includes(value)
}

/** Where a lot came from: a credit (`movementId`) or a wallet opening (`openingId`). */
export interface LotOrigin {
  /** The credit that opened the lot; `null` for an opening lot. */
  readonly movementId: string | null
  /** The opening that opened the lot; `null` for a credit lot. */
  readonly openingId: string | null
}

export interface LotSlice {
  /** The credit the slice's lot came from; `null` for an opening lot. */
  readonly lotMovementId: string | null
  /** The opening the slice's lot came from; `null` for a credit lot. */
  readonly lotOpeningId: string | null
  /** When the lot was first acquired. */
  readonly acquiredAt: Date
  readonly amount: Money
  readonly cost: Money
  /** False when the lot's cost is unknown; `cost` is then zero. */
  readonly costKnown: boolean
}

export interface Disposal {
  readonly movementId: string
  readonly occurredAt: Date
  readonly account: string
  readonly entityId: string | null
  readonly asset: AssetId
  readonly amount: Money
  readonly proceeds: Money | null
  readonly cost: Money
  readonly gain: Money | null
  readonly missingCostAmount: Money
  readonly lotsUsed: readonly LotSlice[]
}

/** A transfer between two wallets of the same entity: lots moved, nothing sold. */
export interface LotTransfer {
  readonly debitMovementId: string
  readonly creditMovementId: string
  readonly occurredAt: Date
  readonly fromAccount: string
  readonly toAccount: string
  readonly fromEntityId: string | null
  readonly toEntityId: string | null
  readonly asset: AssetId
  readonly amount: Money
  /** The cost carried across, from the lots moved. */
  readonly cost: Money
  /** Part of the amount with no lot behind it in the sending wallet. */
  readonly missingCostAmount: Money
  readonly lotsMoved: readonly LotSlice[]
}

export interface OpenLot extends LotOrigin {
  /** When the lot was first acquired: kept across transfers between own wallets. */
  readonly occurredAt: Date
  readonly account: string
  readonly entityId: string | null
  readonly asset: AssetId
  /** The credit that brought the lot into this wallet by an own transfer; `null` otherwise. */
  readonly transferredBy: string | null
  readonly originalAmount: Money
  readonly remainingAmount: Money
  readonly originalCost: Money
  readonly remainingCost: Money
  /** False when the cost is unknown (an unvalued credit or opening); costs are then zero. */
  readonly costKnown: boolean
}

/** The cost of an opening balance, keyed by wallet (G...) then asset id. */
export type OpeningCosts = Readonly<Record<string, Readonly<Record<string, Money>>>>

export interface UnvaluedOpening {
  readonly openingId: string
  readonly account: string
  readonly network: string
  readonly occurredAt: Date
  readonly amount: Money
}

export interface CostBasisOptions {
  readonly store: Store
  readonly tenantId: string
  readonly entityId?: string
  readonly account?: string
  readonly asset: AssetId
  readonly method?: CostBasisMethod
  readonly from?: Date
  readonly to?: Date
  readonly asOf?: Date
  readonly reportingAsset?: AssetId
  /** What each opening balance cost, by wallet and asset. Nothing is stored. */
  readonly openingCosts?: OpeningCosts
}

export interface CostBasisReport {
  readonly tenantId: string
  readonly entityId: string | null
  readonly account: string | null
  readonly asset: AssetId
  readonly reportingAsset: AssetId
  readonly method: CostBasisMethod
  readonly from: Date | null
  readonly to: Date | null
  readonly asOf: Date | null
  readonly openLots: readonly OpenLot[]
  readonly disposals: readonly Disposal[]
  /** Own transfers in the period that moved lots without a disposal. */
  readonly transfers: readonly LotTransfer[]
  readonly totalProceeds: Money | null
  readonly totalCost: Money
  readonly realizedGain: Money | null
  readonly unvaluedCredits: readonly Movement[]
  /** Openings of the asset with no cost given in `openingCosts`. */
  readonly unvaluedOpenings: readonly UnvaluedOpening[]
}

interface MutableLot {
  order: number
  movementId: string | null
  openingId: string | null
  occurredAt: Date
  account: string
  entityId: string | null
  asset: AssetId
  transferredBy: string | null
  originalAmount: Money
  remainingAmountRaw: bigint
  originalCostRaw: bigint
  remainingCostRaw: bigint
  unknownCost: boolean
}

const PAGE = 500

/** Every movement of the asset in the tenant, oldest first by `seq`, read in pages. */
async function allMovements(store: Store, tenantId: string, asset: AssetId): Promise<Movement[]> {
  const out: Movement[] = []
  let afterSeq: number | undefined
  for (;;) {
    const page = await store.listMovements({ tenantId, asset, limit: PAGE, ...(afterSeq === undefined ? {} : { afterSeq }) })
    for (const m of page) if (m.amount.asset === asset) out.push(m)
    if (page.length < PAGE) return out
    afterSeq = page[page.length - 1]!.seq
  }
}

/** The valuations of these movements, in batches of `PAGE` ids. */
async function valuationsOf(store: Store, tenantId: string, ids: readonly string[]): Promise<Map<string, MovementValuation>> {
  const out = new Map<string, MovementValuation>()
  for (let i = 0; i < ids.length; i += PAGE) {
    for (const v of await store.listValuations({ tenantId, movementIds: ids.slice(i, i + PAGE) })) out.set(v.movementId, v)
  }
  return out
}

type TimelineItem =
  | { readonly type: 'opening'; readonly at: Date; readonly order: number; readonly opening: AccountOpening; readonly amount: Money }
  | { readonly type: 'movement'; readonly at: Date; readonly order: number; readonly movement: Movement }

export async function costBasis(options: CostBasisOptions): Promise<CostBasisReport> {
  const { store, tenantId, entityId, account, asset } = options
  const method = options.method ?? 'fifo'
  if (!isCostBasisMethod(method)) {
    throw new ValidationError('method', `unknown cost basis method ${JSON.stringify(method)}; use ${COST_BASIS_METHODS.join(' or ')}`)
  }
  const cutoff = options.to ?? options.asOf ?? null

  // The full history of the asset, so a transfer with one leg outside the selection still carries cost.
  const movements = await allMovements(store, tenantId, asset)
  const valuations = await valuationsOf(store, tenantId, movements.map((m) => m.id))
  const byId = new Map(movements.map((m) => [m.id, m]))
  const openings = (await store.listAccountOpenings({ tenantId })).flatMap((opening) =>
    opening.balances.filter((b) => b.amount.asset === asset).map((b) => ({ opening, amount: b.amount })),
  )
  const accountEntities = new Map(
    (await store.listAccountEntities({ tenantId })).map((a) => [`${a.network}\0${a.account}`, a.entityId]),
  )

  // Own transfers: both legs present, same asset and amount, one debit and one credit.
  const pairOf = new Map<string, { debit: Movement; credit: Movement }>()
  if (movements.length > 0) {
    const links: readonly InternalTransferLink[] = await store.listInternalTransferLinks({ tenantId })
    for (const link of links) {
      if (!link.sameEntity) continue
      const [a, b] = link.movementIds.map((id) => byId.get(id))
      if (a === undefined || b === undefined || a.direction === b.direction || !a.amount.equals(b.amount)) continue
      const pair = a.direction === 'debit' ? { debit: a, credit: b } : { debit: b, credit: a }
      pairOf.set(a.id, pair)
      pairOf.set(b.id, pair)
    }
  }

  // Reporting currency: as given, else from the first valuation or opening cost.
  let repAsset: AssetId = options.reportingAsset ?? ('USD' as AssetId)
  let repDecimals = STROOP_DECIMALS
  let repDetermined = options.reportingAsset !== undefined
  const useReporting = (value: Money) => {
    if (repDetermined && value.asset !== repAsset) throw new Error('Mixed reporting currencies in cost basis')
    if (!repDetermined) {
      repAsset = value.asset
      repDecimals = value.decimals
      repDetermined = true
    } else if (value.asset === repAsset) {
      repDecimals = value.decimals
    }
  }

  const timeline: TimelineItem[] = [
    ...openings.map(({ opening, amount }, i): TimelineItem => ({ type: 'opening', at: opening.occurredAt, order: i, opening, amount })),
    ...movements.map((movement): TimelineItem => ({ type: 'movement', at: movement.occurredAt, order: movement.seq, movement })),
  ]
  // By time; an opening comes before a movement at the same instant; then by seq.
  timeline.sort((a, b) => a.at.getTime() - b.at.getTime() || (a.type === b.type ? a.order - b.order : a.type === 'opening' ? -1 : 1))

  const lots: MutableLot[] = []
  let lotOrder = 0
  const allDisposals: Disposal[] = []
  const allTransfers: LotTransfer[] = []
  const unvaluedCredits: Movement[] = []
  const unvaluedOpenings: UnvaluedOpening[] = []
  const done = new Set<string>()

  const entityOf = (network: string, wallet: string, movement?: Movement): string | null =>
    movement?.entityId ?? accountEntities.get(`${network}\0${wallet}`) ?? null

  /** Take `amountRaw` from `wallet`'s lots by the method. */
  const take = (wallet: string, amountRaw: bigint, decimals: number) => {
    let needed = amountRaw
    const slices: { lot: MutableLot; amountRaw: bigint; costRaw: bigint }[] = []
    const candidates = lots
      .filter((l) => l.account === wallet && l.remainingAmountRaw > 0n)
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.order - b.order)
    if (method === 'lifo') candidates.reverse()
    for (const lot of candidates) {
      if (needed === 0n) break
      const takeRaw = lot.remainingAmountRaw < needed ? lot.remainingAmountRaw : needed
      let costRaw: bigint
      if (takeRaw === lot.remainingAmountRaw) {
        costRaw = lot.remainingCostRaw
      } else {
        // Integer round-half-up: (takeRaw * originalCostRaw + originalAmountRaw / 2n) / originalAmountRaw
        costRaw = (takeRaw * lot.originalCostRaw + lot.originalAmount.raw / 2n) / lot.originalAmount.raw
        if (costRaw > lot.remainingCostRaw) costRaw = lot.remainingCostRaw
      }
      lot.remainingAmountRaw -= takeRaw
      lot.remainingCostRaw -= costRaw
      needed -= takeRaw
      slices.push({ lot, amountRaw: takeRaw, costRaw })
    }
    const unknownRaw = slices.filter((s) => s.lot.unknownCost).reduce((sum, s) => sum + s.amountRaw, 0n)
    const lotSlices: LotSlice[] = slices.map((s) =>
      Object.freeze({
        lotMovementId: s.lot.movementId,
        lotOpeningId: s.lot.openingId,
        acquiredAt: s.lot.occurredAt,
        amount: Money.fromRaw(s.amountRaw, asset, decimals),
        cost: Money.fromRaw(s.costRaw, repAsset, repDecimals),
        costKnown: !s.lot.unknownCost,
      }),
    )
    return { slices, lotSlices, unknownRaw, uncoveredRaw: needed, costRaw: slices.reduce((sum, s) => sum + s.costRaw, 0n) }
  }

  const openLot = (lot: Omit<MutableLot, 'order'>) => lots.push({ ...lot, order: lotOrder++ })

  const dispose = (m: Movement) => {
    const val = valuations.get(m.id) ?? null
    const taken = take(m.account, m.amount.raw, m.amount.decimals)
    const cost = Money.fromRaw(taken.costRaw, repAsset, repDecimals)
    const proceeds = val !== null ? val.value : null
    const missingCostAmount = Money.fromRaw(taken.unknownRaw + taken.uncoveredRaw, asset, m.amount.decimals)
    const gain = proceeds !== null && missingCostAmount.isZero() ? proceeds.subtract(cost) : null
    allDisposals.push(Object.freeze({
      movementId: m.id,
      occurredAt: m.occurredAt,
      account: m.account,
      entityId: entityOf(m.network, m.account, m),
      asset: m.amount.asset,
      amount: m.amount,
      proceeds,
      cost,
      gain,
      missingCostAmount,
      lotsUsed: Object.freeze(taken.lotSlices),
    }))
  }

  const credit = (m: Movement) => {
    const val = valuations.get(m.id) ?? null
    if (val === null) unvaluedCredits.push(m)
    openLot({
      movementId: m.id,
      openingId: null,
      occurredAt: m.occurredAt,
      account: m.account,
      entityId: entityOf(m.network, m.account, m),
      asset,
      transferredBy: null,
      originalAmount: m.amount,
      remainingAmountRaw: m.amount.raw,
      originalCostRaw: val?.value.raw ?? 0n,
      remainingCostRaw: val?.value.raw ?? 0n,
      unknownCost: val === null,
    })
  }

  const transfer = ({ debit, credit: receipt }: { debit: Movement; credit: Movement }) => {
    const taken = take(debit.account, debit.amount.raw, debit.amount.decimals)
    // The receiving wallet gets the same slices, with their original dates and costs.
    for (const s of taken.slices) {
      openLot({
        movementId: s.lot.movementId,
        openingId: s.lot.openingId,
        occurredAt: s.lot.occurredAt,
        account: receipt.account,
        entityId: entityOf(receipt.network, receipt.account, receipt),
        asset,
        transferredBy: receipt.id,
        originalAmount: Money.fromRaw(s.amountRaw, asset, receipt.amount.decimals),
        remainingAmountRaw: s.amountRaw,
        originalCostRaw: s.costRaw,
        remainingCostRaw: s.costRaw,
        unknownCost: s.lot.unknownCost,
      })
    }
    // Sent with no lot behind it: it arrives as a lot of unknown cost.
    if (taken.uncoveredRaw > 0n) {
      openLot({
        movementId: receipt.id,
        openingId: null,
        occurredAt: receipt.occurredAt,
        account: receipt.account,
        entityId: entityOf(receipt.network, receipt.account, receipt),
        asset,
        transferredBy: receipt.id,
        originalAmount: Money.fromRaw(taken.uncoveredRaw, asset, receipt.amount.decimals),
        remainingAmountRaw: taken.uncoveredRaw,
        originalCostRaw: 0n,
        remainingCostRaw: 0n,
        unknownCost: true,
      })
    }
    allTransfers.push(Object.freeze({
      debitMovementId: debit.id,
      creditMovementId: receipt.id,
      occurredAt: debit.occurredAt,
      fromAccount: debit.account,
      toAccount: receipt.account,
      fromEntityId: entityOf(debit.network, debit.account, debit),
      toEntityId: entityOf(receipt.network, receipt.account, receipt),
      asset,
      amount: debit.amount,
      cost: Money.fromRaw(taken.costRaw, repAsset, repDecimals),
      missingCostAmount: Money.fromRaw(taken.unknownRaw + taken.uncoveredRaw, asset, debit.amount.decimals),
      lotsMoved: Object.freeze(taken.lotSlices),
    }))
  }

  // Settle the reporting currency first, so every Money below uses it.
  for (const v of valuations.values()) useReporting(v.value)
  for (const { opening } of openings) {
    const given = options.openingCosts?.[opening.account]?.[asset]
    if (given !== undefined) useReporting(given)
  }

  for (const item of timeline) {
    if (cutoff !== null && item.at.getTime() >= cutoff.getTime()) break
    if (item.type === 'opening') {
      const { opening, amount } = item
      if (amount.isZero()) continue
      const given = options.openingCosts?.[opening.account]?.[asset]
      if (given === undefined) {
        unvaluedOpenings.push(Object.freeze({ openingId: opening.id, account: opening.account, network: opening.network, occurredAt: opening.occurredAt, amount }))
      }
      openLot({
        movementId: null,
        openingId: opening.id,
        occurredAt: opening.occurredAt,
        account: opening.account,
        entityId: entityOf(opening.network, opening.account),
        asset,
        transferredBy: null,
        originalAmount: amount,
        remainingAmountRaw: amount.raw,
        originalCostRaw: given?.raw ?? 0n,
        remainingCostRaw: given?.raw ?? 0n,
        unknownCost: given === undefined,
      })
      continue
    }
    const m = item.movement
    if (done.has(m.id)) continue
    const pair = pairOf.get(m.id)
    if (pair !== undefined) {
      done.add(pair.debit.id)
      done.add(pair.credit.id)
      transfer(pair)
      continue
    }
    if (m.direction === 'credit') credit(m)
    else dispose(m)
  }

  // Filter to the selection: wallet, entity and period.
  const selected = (wallet: string, entity: string | null) =>
    (account === undefined || wallet === account) && (entityId === undefined || entity === entityId)
  const inPeriod = (at: Date) =>
    (options.from === undefined || at.getTime() >= options.from.getTime()) && (options.to === undefined || at.getTime() < options.to.getTime())

  const reportDisposals = allDisposals.filter((d) => selected(d.account, d.entityId) && inPeriod(d.occurredAt))
  const reportTransfers = allTransfers.filter(
    (t) => (selected(t.fromAccount, t.fromEntityId) || selected(t.toAccount, t.toEntityId)) && inPeriod(t.occurredAt),
  )

  const openLots: OpenLot[] = lots
    .filter((l) => l.remainingAmountRaw > 0n && selected(l.account, l.entityId))
    .map((l) =>
      Object.freeze({
        movementId: l.movementId,
        openingId: l.openingId,
        occurredAt: l.occurredAt,
        account: l.account,
        entityId: l.entityId,
        asset: l.asset,
        transferredBy: l.transferredBy,
        originalAmount: l.originalAmount,
        remainingAmount: Money.fromRaw(l.remainingAmountRaw, l.asset, l.originalAmount.decimals),
        originalCost: Money.fromRaw(l.originalCostRaw, repAsset, repDecimals),
        remainingCost: Money.fromRaw(l.remainingCostRaw, repAsset, repDecimals),
        costKnown: !l.unknownCost,
      }),
    )

  let totalCostRaw = 0n
  let totalProceedsRaw: bigint | null = 0n
  let realizedGainRaw: bigint | null = 0n
  for (const d of reportDisposals) {
    totalCostRaw += d.cost.raw
    totalProceedsRaw = d.proceeds !== null && totalProceedsRaw !== null ? totalProceedsRaw + d.proceeds.raw : null
    realizedGainRaw = d.gain !== null && realizedGainRaw !== null ? realizedGainRaw + d.gain.raw : null
  }

  return {
    tenantId,
    entityId: entityId ?? null,
    account: account ?? null,
    asset,
    reportingAsset: repAsset,
    method,
    from: options.from ?? null,
    to: options.to ?? null,
    asOf: options.asOf ?? null,
    openLots: Object.freeze(openLots),
    disposals: Object.freeze(reportDisposals),
    transfers: Object.freeze(reportTransfers),
    totalProceeds: totalProceedsRaw !== null ? Money.fromRaw(totalProceedsRaw, repAsset, repDecimals) : null,
    totalCost: Money.fromRaw(totalCostRaw, repAsset, repDecimals),
    realizedGain: realizedGainRaw !== null ? Money.fromRaw(realizedGainRaw, repAsset, repDecimals) : null,
    unvaluedCredits: Object.freeze(unvaluedCredits.filter((m) => selected(m.account, entityOf(m.network, m.account, m)) && (cutoff === null || m.occurredAt.getTime() < cutoff.getTime()))),
    unvaluedOpenings: Object.freeze(unvaluedOpenings.filter((o) => selected(o.account, entityOf(o.network, o.account)))),
  }
}

const sliceJson = (s: LotSlice) => ({
  lotMovementId: s.lotMovementId,
  lotOpeningId: s.lotOpeningId,
  acquiredAt: s.acquiredAt.toISOString(),
  amount: s.amount.toString(),
  cost: s.cost.toString(),
  costKnown: s.costKnown,
})

/**
 * The wire shape of a gains report, shared by the command line and the HTTP
 * API: every amount an exact decimal string with the asset's full precision.
 */
export function costBasisJson(report: CostBasisReport) {
  return {
    tenantId: report.tenantId,
    entityId: report.entityId,
    account: report.account,
    asset: report.asset,
    reportingAsset: report.reportingAsset,
    method: report.method,
    from: report.from?.toISOString() ?? null,
    to: report.to?.toISOString() ?? null,
    realizedGain: report.realizedGain?.toString() ?? null,
    totalProceeds: report.totalProceeds?.toString() ?? null,
    totalCost: report.totalCost.toString(),
    unvaluedCredits: report.unvaluedCredits.length,
    unvaluedCreditIds: report.unvaluedCredits.map((m) => m.id),
    unvaluedOpenings: report.unvaluedOpenings.map((o) => ({
      openingId: o.openingId,
      account: o.account,
      network: o.network,
      occurredAt: o.occurredAt.toISOString(),
      amount: o.amount.toString(),
    })),
    openLots: report.openLots.map((l) => ({
      movementId: l.movementId,
      openingId: l.openingId,
      transferredBy: l.transferredBy,
      occurredAt: l.occurredAt.toISOString(),
      account: l.account,
      entityId: l.entityId,
      originalAmount: l.originalAmount.toString(),
      remainingAmount: l.remainingAmount.toString(),
      originalCost: l.originalCost.toString(),
      remainingCost: l.remainingCost.toString(),
      costKnown: l.costKnown,
    })),
    disposals: report.disposals.map((d) => ({
      movementId: d.movementId,
      occurredAt: d.occurredAt.toISOString(),
      account: d.account,
      entityId: d.entityId,
      amount: d.amount.toString(),
      proceeds: d.proceeds?.toString() ?? null,
      cost: d.cost.toString(),
      gain: d.gain?.toString() ?? null,
      missingCostAmount: d.missingCostAmount.toString(),
      lotsUsed: d.lotsUsed.map(sliceJson),
    })),
    transfers: report.transfers.map((t) => ({
      debitMovementId: t.debitMovementId,
      creditMovementId: t.creditMovementId,
      occurredAt: t.occurredAt.toISOString(),
      fromAccount: t.fromAccount,
      toAccount: t.toAccount,
      amount: t.amount.toString(),
      cost: t.cost.toString(),
      missingCostAmount: t.missingCostAmount.toString(),
      lotsMoved: t.lotsMoved.map(sliceJson),
    })),
  }
}
