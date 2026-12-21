/**
 * Posting movements to the journal.
 *
 * `postMovement()` brings one movement's journal up to date inside a
 * transaction: it reads the movement (a locking read), its allocations,
 * exceptions and earlier entries, and posts whatever `planPosting()` says is
 * missing, which is often nothing. `reconcile()` calls it in the same
 * transaction as each decision, so the books never lag the decisions.
 *
 * `postJournal()` is the bounded sweep for everything else: movements
 * decided before the journal existed, or changed by hand since (a manual
 * allocation, a resolved exception). Running it again posts nothing new.
 */
import type { Allocation, JournalEntry, JournalEntryKind } from '../model/index.js'
import type { Store, StoreReader, StoreTx } from '../store/index.js'
import { ConstraintError, NotFoundError } from '../store/index.js'
import type { PostingPlanOptions, RuleExpectation } from './lines.js'
import type { ChartOfAccounts, PostingRule } from './chart.js'
import { DEFAULT_CHART, sameCodes, sameRules, validateRules } from './chart.js'
import { planPosting } from './lines.js'
import { isPoolAsset } from '../money/index.js'

/** What a caller may pass when posting: the plan's options, less what the store supplies. */
export type PostOptions = Omit<PostingPlanOptions, 'expectations' | 'poolOperation' | 'refunds' | 'transfers'>

/**
 * The reference and metadata of every expectation the movement is allocated
 * to, read now, in the posting transaction (issue #212).
 */
async function ruleExpectations(
  tx: StoreTx,
  tenantId: string,
  allocations: readonly Allocation[],
): Promise<Map<string, RuleExpectation>> {
  const out = new Map<string, RuleExpectation>()
  for (const a of allocations) {
    if (out.has(a.expectationId)) continue
    const expectation = await tx.getExpectation(tenantId, a.expectationId)
    if (expectation === null) continue
    out.set(a.expectationId, { reference: expectation.reference, metadata: expectation.metadata })
  }
  return out
}

/**
 * The chart and rules to post with (issue #213): the tenant's latest stored
 * chart, read in the caller's transaction, or what the caller passed when the
 * tenant has stored none, or the default. A caller that passes a chart or
 * rules giving different codes from the stored chart is refused with
 * `chart_conflict`: nothing is preferred silently.
 */
export async function chartForPosting(
  reader: Pick<StoreReader, 'getTenantChart'>,
  tenantId: string,
  options: PostOptions = {},
): Promise<{ readonly chart: ChartOfAccounts; readonly rules: readonly PostingRule[]; readonly version: number | null }> {
  if (options.rules !== undefined) validateRules(options.rules)
  const stored = await reader.getTenantChart(tenantId)
  if (stored === null) {
    return { chart: options.chart ?? DEFAULT_CHART, rules: options.rules ?? [], version: null }
  }
  if (options.chart !== undefined && !sameCodes(options.chart, stored.chart)) {
    throw new ConstraintError(
      'chart_conflict',
      `tenant ${tenantId} has a stored chart (version ${stored.version}) and the chart passed gives different codes; drop the chart option or change the stored chart with "nostro chart set"`,
    )
  }
  if (options.rules !== undefined && !sameRules(options.rules, stored.chart.rules)) {
    throw new ConstraintError(
      'chart_conflict',
      `tenant ${tenantId} has a stored chart (version ${stored.version}) and the rules passed differ from its rules; drop the rules option or change the stored chart with "nostro chart set"`,
    )
  }
  return { chart: stored.chart, rules: stored.chart.rules, version: stored.version }
}

export async function postMovement(
  tx: StoreTx,
  tenantId: string,
  movementId: string,
  options: PostOptions = {},
): Promise<JournalEntry | null> {
  const { chart, rules } = await chartForPosting(tx, tenantId, options)
  const period = await tx.lockJournalPeriod(tenantId)
  const movement = await tx.getMovement(tenantId, movementId)
  if (movement === null) throw new NotFoundError('movement', movementId)
  const operationMovements = movement.operationId === null ? [movement] : await tx.listMovements({ tenantId, account: movement.account })
  const poolOperation = operationMovements.some(m => m.network === movement.network && m.operationId === movement.operationId && isPoolAsset(m.amount.asset))
  const allocations = await tx.listAllocations({ tenantId, movementId })
  const plan = planPosting(
    movement,
    allocations,
    await tx.listExceptions({ tenantId, movementId }),
    await tx.listJournalEntries({ tenantId, movementId }),
    {
      chart,
      rules,
      expectations: rules.length > 0 ? await ruleExpectations(tx, tenantId, allocations) : new Map(),
      poolOperation,
      refunds: await tx.listRefundLinks({ tenantId, movementIds: [movementId] }),
      transfers: await tx.listInternalTransferLinks({ tenantId, movementIds: [movementId] }),
    },
  )
  if (plan === null) return null
  if (
    period !== null &&
    plan.effectiveAt !== undefined &&
    plan.effectiveAt.getTime() <= period.through.getTime()
  ) {
    const effectiveAt = new Date(period.through.getTime() + 1)
    if (Number.isNaN(effectiveAt.getTime())) throw new RangeError('No representable instant exists after the period close.')
    return tx.postJournalEntry({
      ...plan,
      effectiveAt,
      description: `${plan.description} (original effective date: ${plan.effectiveAt.toISOString()})`,
    })
  }
  return tx.postJournalEntry(plan)
}

/** Only the posting options of a wider options object, so nothing else leaks into the plan. */
export function postOptions(options: PostOptions): PostOptions {
  return {
    ...(options.chart === undefined ? {} : { chart: options.chart }),
    ...(options.rules === undefined ? {} : { rules: options.rules }),
  }
}

export interface PostJournalOptions extends PostOptions {
  readonly store: Store
  readonly tenantId: string
  /** Start after this movement `seq`; pass the previous report's `lastSeq` to continue. */
  readonly afterSeq?: number
  /** Movements to examine per call. Default 500. */
  readonly limit?: number
}

export interface PostJournalReport {
  readonly examined: number
  readonly posted: Readonly<Record<JournalEntryKind, number>>
  /** The last movement `seq` examined, or `null` if there was nothing to examine. */
  readonly lastSeq: number | null
  readonly errors: readonly {
    readonly movementId: string
    readonly error: Error
  }[]
}

export async function postJournal(options: PostJournalOptions): Promise<PostJournalReport> {
  const { store, tenantId } = options
  // Refuse a bad rule list or a conflicting chart once, before anything is posted.
  await chartForPosting(store, tenantId, options)
  const movements = await store.listMovements({
    tenantId,
    ...(options.afterSeq === undefined ? {} : { afterSeq: options.afterSeq }),
    limit: options.limit ?? 500,
  })
  const posted: Record<JournalEntryKind, number> = {
    initial: 0,
    reclass: 0,
    correction: 0,
    conversion: 0,
    manual: 0,
    opening: 0,
    accrual: 0,
  }
  const errors: { movementId: string; error: Error }[] = []
  for (const m of movements) {
    if (m.disposition === 'pending') continue
    try {
      const entry = await store.transaction((tx) => postMovement(tx, tenantId, m.id, postOptions(options)))
      if (entry !== null) posted[entry.kind] += 1
    } catch (err) {
      errors.push({
        movementId: m.id,
        error: err instanceof Error ? err : new Error(String(err)),
      })
    }
  }
  return {
    examined: movements.length,
    posted,
    lastSeq: movements[movements.length - 1]?.seq ?? null,
    errors,
  }
}
