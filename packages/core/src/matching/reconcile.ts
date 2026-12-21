/**
 * Reconcile pending movements against expectations.
 *
 * `reconcile()` is the step after `sync()`: it takes movements still marked
 * `pending`, decides each with the pure engine, and records the outcome:
 * an allocation, an exception for a person, or an explicit ignore. Every
 * movement it touches leaves `pending` with a disposition that satisfies
 * invariant I1 (the store refuses one that does not).
 *
 * The journal is posted in the same transaction as each decision, so the
 * books never lag the decisions (see `postMovement`).
 *
 * Each movement is handled in its own transaction, and the movement is
 * re-read there with a locking read, so two reconcilers running at once skip
 * what the other has done instead of colliding. Bounded like `sync()`: call
 * it again for the next batch.
 *
 * Candidates are the account's open and part-paid expectations in the same
 * direction, plus any expectation (whatever its status, except cancelled)
 * whose muxed id the movement carries in its address or its memo id, and any
 * expectation whose normalised reference or requested text memo equals the
 * movement's normalised text memo. The last two find settled invoices too, so
 * a second payment is caught as DUPLICATE_PAYMENT whether the payer used the
 * muxed address or quoted the reference again. Settled candidates have nothing
 * owing, which the engine already refuses; no engine change is needed.
 */
import { recogniseRefund } from './refunds.js'
import type { ConfirmAboveRule, MovementConfirmer } from '../ingest/confirm.js'
import { confirmPendingMovements, needsConfirmation } from '../ingest/confirm.js'
import type { PostOptions } from '../journal/index.js'
import { chartForPosting, postMovement } from '../journal/index.js'
import type { Direction, ExceptionCode, Expectation, Movement } from '../model/index.js'
import { tradeLeg } from '../model/index.js'
import { Money } from '../money/index.js'
import type { Store, StoreTx } from '../store/index.js'
import { ConstraintError } from '../store/index.js'
import type { DecideOptions } from './engine.js'
import { decide } from './engine.js'
import { snapshotDecision, snapshotSpecialDecision } from './decisions.js'
import { DEFAULT_STRATEGIES } from './strategies/index.js'
import type { Candidate } from './types.js'
import { normalizeReference } from './reference.js'
import { isPoolAsset } from '../money/index.js'

export interface ReconcileOptions extends DecideOptions, PostOptions {
  readonly store: Store
  readonly tenantId: string
  /** Pending movements to take per call. Default 100. */
  readonly limit?: number
  /** Optional second-Horizon confirmer and threshold rules (#182). */
  readonly confirmer?: MovementConfirmer
  readonly confirmAbove?: readonly ConfirmAboveRule[]
  readonly network?: string
  readonly now?: () => Date
}

export interface ReconcileReport {
  /** Movements this call decided. */
  readonly processed: number
  /** Fully allocated. */
  readonly allocated: number
  /** Allocated, with an overpayment exception for the rest. */
  readonly partial: number
  /** Exceptions raised, by code. */
  readonly exceptions: Readonly<Partial<Record<ExceptionCode, number>>>
  readonly ignored: number
  /** Journal entries posted for the movements decided. */
  readonly journalEntries: number
  /** Already handled by another reconciler by the time this one got to it. */
  readonly skipped: number
  readonly errors: readonly {
    readonly movementId: string
    readonly error: Error
  }[]
}

const EXPECTATION_EVENTS = new Set([
  'expectation.created',
  'expectation.amended',
  'expectation.partially_paid',
  'expectation.settled',
  'expectation.cancelled',
])

const RETRYABLE_ALLOCATION_CONSTRAINTS = new Set([
  'allocation_over_expectation',
  'allocation_expectation_cancelled',
  'expectation_not_open',
])

function remainingOf(expectation: Expectation, allocatedRaw: bigint | undefined): Money {
  const paid = allocatedRaw ?? 0n
  const left = expectation.amount.raw - paid
  return Money.fromRaw(left < 0n ? 0n : left, expectation.amount.asset, expectation.amount.decimals)
}

/**
 * Per-reconcile() view of open and partially paid expectations, keyed by
 * (account, direction). Synced at the start of each movement's transaction via
 * the event log so only expectations that changed are reloaded.
 */
class ExpectationCache {
  private readonly buckets = new Map<string, Map<string, Candidate>>()
  private readonly loaded = new Set<string>()
  private lastEventSeq: number | null = null

  constructor(private readonly tenantId: string) {}

  invalidate(): void {
    this.buckets.clear()
    this.loaded.clear()
    this.lastEventSeq = null
  }

  async sync(tx: StoreTx): Promise<void> {
    if (this.lastEventSeq === null) {
      this.lastEventSeq = await tx.getLatestEventSeq(this.tenantId)
      return
    }
    if (this.loaded.size === 0) {
      this.lastEventSeq = await tx.getLatestEventSeq(this.tenantId)
      return
    }
    const prunedThrough = await tx.getEventsPrunedThrough(this.tenantId)
    if (this.lastEventSeq < prunedThrough) {
      this.buckets.clear()
      this.loaded.clear()
      this.lastEventSeq = await tx.getLatestEventSeq(this.tenantId)
      return
    }
    const changedIds = new Set<string>()
    for (;;) {
      const events = await tx.listEvents({ tenantId: this.tenantId, afterSeq: this.lastEventSeq, limit: 500 })
      for (const ev of events) {
        this.lastEventSeq = ev.seq
        if (EXPECTATION_EVENTS.has(ev.type)) {
          changedIds.add(ev.subjectId)
        }
      }
      if (events.length < 500) break
    }
    if (changedIds.size === 0) return

    const ids = [...changedIds]
    const reloaded = await tx.listExpectations({ tenantId: this.tenantId, ids })
    const sums = reloaded.length === 0 ? new Map<string, bigint>() : await tx.sumAllocations({ tenantId: this.tenantId, expectationIds: reloaded.map((e) => e.id) })
    const byId = new Map(reloaded.map((e) => [e.id, e]))

    for (const id of ids) {
      for (const bucket of this.buckets.values()) {
        bucket.delete(id)
      }
      const exp = byId.get(id)
      if (exp !== undefined && (exp.status === 'open' || exp.status === 'partially_paid')) {
        const key = `${exp.account}\0${exp.direction}`
        if (this.loaded.has(key)) {
          let bucket = this.buckets.get(key)
          if (!bucket) {
            bucket = new Map()
            this.buckets.set(key, bucket)
          }
          bucket.set(exp.id, { expectation: exp, remaining: remainingOf(exp, sums.get(exp.id)) })
        }
      }
    }
  }
  async openFor(tx: StoreTx, account: string, direction: Direction): Promise<Map<string, Candidate>> {
    const key = `${account}\0${direction}`
    if (!this.loaded.has(key)) {
      const exps = await tx.listExpectations({
        tenantId: this.tenantId,
        account,
        direction,
        status: ['open', 'partially_paid'],
      })
      const sums = exps.length === 0
        ? new Map<string, bigint>()
        : await tx.sumAllocations({ tenantId: this.tenantId, expectationIds: exps.map((e) => e.id) })
      const bucket = new Map<string, Candidate>()
      for (const e of exps) {
        bucket.set(e.id, { expectation: e, remaining: remainingOf(e, sums.get(e.id)) })
      }
      this.buckets.set(key, bucket)
      this.loaded.add(key)
    }
    return this.buckets.get(key)!
  }
}

async function candidatesFor(tx: StoreTx, movement: Movement, cache?: ExpectationCache): Promise<Candidate[]> {
  const { tenantId, account, direction } = movement
  const candidatesById = new Map<string, Candidate>()
  const extraById = new Map<string, Expectation>()

  if (cache !== undefined) {
    const open = await cache.openFor(tx, account, direction)
    for (const [id, c] of open) candidatesById.set(id, c)
  } else {
    const open = await tx.listExpectations({ tenantId, account, direction, status: ['open', 'partially_paid'] })
    for (const e of open) extraById.set(e.id, e)
  }

  const addExtra = (list: readonly Expectation[], includeCancelled = false) => {
    for (const e of list) {
      // A muxed id only means something on its own base account.
      if (
        (includeCancelled || e.status !== 'cancelled') &&
        e.account === account &&
        e.direction === direction &&
        !candidatesById.has(e.id)
      ) {
        extraById.set(e.id, e)
      }
    }
  }
  if (movement.muxedId !== null) {
    addExtra(await tx.listExpectations({ tenantId, account, direction, muxedId: movement.muxedId }), true)
  }
  // A claimed balance's creation memo is tried first, unless the account claimed its own balance back (#179).
  const memos = [
    ...(movement.origin?.memo != null && movement.origin.creator !== account ? [movement.origin.memo] : []),
    ...(movement.memo != null ? [movement.memo] : []),
  ]
  for (const memo of memos) {
    if (memo.type === 'id') {
      addExtra(await tx.listExpectations({ tenantId, account, direction, memo: { type: 'id', value: memo.value } }), true)
      addExtra(await tx.listExpectations({ tenantId, account, direction, muxedId: memo.value }), true)
      addExtra(await tx.getExpectationsByNormalizedReference(tenantId, memo.value.toString()), true)
    }
    if (memo.type === 'hash') {
      addExtra(await tx.listExpectations({ tenantId, account, direction, memo: { type: 'hash', value: memo.value } }), true)
    }
    if (memo.type !== 'text') continue
    addExtra(await tx.listExpectations({ tenantId, account, direction, memo: { type: 'text', value: memo.value } }), true)
    const normalized = normalizeReference(memo.value)
    if (normalized !== '') {
      addExtra(await tx.getExpectationsByNormalizedReference(tenantId, normalized), true)
      if (/^\d{1,20}$/.test(normalized)) {
        const asId = BigInt(normalized)
        if (asId <= 18446744073709551615n) {
          addExtra(await tx.listExpectations({ tenantId, account, direction, memo: { type: 'id', value: asId } }), true)
          addExtra(await tx.listExpectations({ tenantId, account, direction, muxedId: asId }), true)
        }
      }
    }
  }

  if (extraById.size > 0) {
    const sums = await tx.sumAllocations({ tenantId, expectationIds: [...extraById.keys()] })
    for (const e of extraById.values()) {
      candidatesById.set(e.id, { expectation: e, remaining: remainingOf(e, sums.get(e.id)) })
    }
  }
  return [...candidatesById.values()]
}

type Outcome = 'allocated' | 'partial' | 'ignored' | 'skipped' | ExceptionCode

function tradeLegReason(movement: Movement): string {
  const trade = tradeLeg(movement)!
  return `Horizon trade ${trade.tradeId} (${trade.side} leg) recorded as a conversion.`
}

async function reclassifyLegacyTrade(
  tx: StoreTx,
  tenantId: string,
  movementId: string,
  options: ReconcileOptions,
): Promise<number | null> {
  const movement = await tx.getMovement(tenantId, movementId)
  if (movement === null || movement.disposition !== 'exception' || tradeLeg(movement) === null) return null
  if ((await tx.listAllocations({ tenantId, movementId })).length > 0) return null
  const reason = tradeLegReason(movement)
  const exceptions = await tx.listExceptions({ tenantId, movementId, status: 'open' })
  const tradeExceptions = exceptions.filter((e) => e.code === 'UNEXPECTED_DEBIT' || e.code === 'UNEXPECTED_CREDIT')
  if (tradeExceptions.length === 0) return null
  for (const exception of tradeExceptions) {
    await tx.resolveException(tenantId, exception.id, { status: 'dismissed', note: reason })
  }
  await tx.setDisposition(tenantId, movementId, 'ignored', reason)
  return Number((await postMovement(tx, tenantId, movementId, options)) !== null)
}

async function legacyTradeMovementIds(store: Store, tenantId: string, limit: number): Promise<string[]> {
  const ids = new Set<string>()
  for (const code of ['UNEXPECTED_DEBIT', 'UNEXPECTED_CREDIT'] as const) {
    let afterSeq = 0
    while (ids.size < limit) {
      const page = await store.listExceptions({ tenantId, status: 'open', code, afterSeq, limit: 100 })
      if (page.length === 0) break
      afterSeq = page[page.length - 1]!.seq
      const movements = await store.listMovements({
        tenantId,
        ids: page.flatMap((exception) => (exception.movementId === null ? [] : [exception.movementId])),
      })
      const allocated = new Set(
        (await store.listAllocations({ tenantId, movementIds: movements.map((movement) => movement.id) })).map(
          (allocation) => allocation.movementId,
        ),
      )
      for (const movement of movements) {
        if (movement.disposition === 'exception' && tradeLeg(movement) !== null && !allocated.has(movement.id))
          ids.add(movement.id)
      }
    }
    if (ids.size >= limit) break
  }
  return [...ids].slice(0, limit)
}

const INTERNAL_TRANSFER_REASON = 'internal transfer between watched accounts'
const POOL_REASON = 'liquidity pool'

/**
 * A pool deposit, withdrawal or revocation (issue #174): when any movement of
 * the operation is in pool shares, every movement of it is ignored with the
 * reason `liquidity pool` and posted against the conversion role. None of them
 * reaches matching or opens an exception. Returns the ids it decided, or null.
 */
async function recognisePoolOperation(
  tx: StoreTx,
  movement: Movement,
  options: ReconcileOptions,
): Promise<{ ids: string[]; posted: number } | null> {
  const tenantId = movement.tenantId
  const group = movement.operationId === null
    ? [movement]
    : (await tx.listMovements({ tenantId, account: movement.account })).filter(
        (m) => m.network === movement.network && m.operationId === movement.operationId,
      )
  if (!group.some((m) => isPoolAsset(m.amount.asset))) return null
  const ids: string[] = []
  let posted = 0
  for (const m of group) {
    if (m.disposition !== 'pending') continue
    await tx.setDisposition(tenantId, m.id, 'ignored', POOL_REASON)
    ids.push(m.id)
    if ((await postMovement(tx, tenantId, m.id, options)) !== null) posted++
  }
  return { ids, posted }
}

async function isAimedAtExpectation(tx: StoreTx, movement: Movement, options: DecideOptions, cache?: ExpectationCache): Promise<boolean> {
  const candidates = await candidatesFor(tx, movement, cache)
  if (candidates.length === 0) return false
  if (decide(movement, candidates, options).outcome === 'allocate') return true
  const strategies = options.strategies ?? DEFAULT_STRATEGIES
  for (const candidate of candidates) {
    for (const strategy of strategies) {
      const signals = strategy.evaluate(movement, candidate, candidates)
      if (signals !== null) {
        const list = Array.isArray(signals) ? signals : [signals]
        if (list.some((s) => s.family === 'identifier')) return true
      }
    }
  }
  return false
}

async function hasPersonDecision(tx: StoreTx, tenantId: string, movement: Movement): Promise<boolean> {
  if (movement.disposition !== 'exception') return false
  const exceptions = await tx.listExceptions({ tenantId, movementId: movement.id })
  return exceptions.some((e) => e.status !== 'open') || !exceptions.some((e) => e.status === 'open')
}

async function recogniseInternalTransfer(
  tx: StoreTx,
  movement: Movement,
  options: ReconcileOptions,
  cache?: ExpectationCache,
): Promise<number | null> {
  if (movement.txHash === null || movement.kind !== 'transfer' || tradeLeg(movement) !== null) return null
  const tenantId = movement.tenantId
  if (await isAimedAtExpectation(tx, movement, options, cache)) return null
  if ((await tx.listAllocations({ tenantId, movementId: movement.id })).length > 0) return null
  if ((await tx.listRefundLinks({ tenantId, movementIds: [movement.id] })).length > 0) return null
  if ((await tx.listInternalTransferLinks({ tenantId, movementIds: [movement.id] })).length > 0) return null
  if (await hasPersonDecision(tx, tenantId, movement)) return null
  const partners = (await tx.listMovements({ tenantId, txHash: movement.txHash })).filter(
    (m) =>
      m.id !== movement.id &&
      m.kind === 'transfer' &&
      tradeLeg(m) === null &&
      (m.disposition === 'pending' || m.disposition === 'exception') &&
      m.network === movement.network &&
      m.account === movement.counterparty &&
      m.counterparty === movement.account &&
      m.direction !== movement.direction &&
      m.amount.asset === movement.amount.asset &&
      m.amount.decimals === movement.amount.decimals &&
      m.amount.equals(movement.amount) &&
      (movement.operationId === null || m.operationId === null || m.operationId === movement.operationId),
  )
  if (partners.length !== 1) return null
  const partner = partners[0]!
  if (await isAimedAtExpectation(tx, partner, options, cache)) return null
  if ((await tx.listAllocations({ tenantId, movementId: partner.id })).length > 0) return null
  if ((await tx.listRefundLinks({ tenantId, movementIds: [partner.id] })).length > 0) return null
  if ((await tx.listInternalTransferLinks({ tenantId, movementIds: [partner.id] })).length > 0) return null
  if (await hasPersonDecision(tx, tenantId, partner)) return null

  const sameEntity = movement.entityId === partner.entityId
  await tx.linkInternalTransfer({
    tenantId,
    network: movement.network,
    txHash: movement.txHash,
    movementIds: [movement.id, partner.id],
    sameEntity,
  })
  const decidedAt = new Date()
  await tx.recordDecision({
    tenantId,
    movementId: movement.id,
    decidedAt,
    snapshot: snapshotSpecialDecision(
      movement,
      { outcome: 'internal_transfer', partnerMovementId: partner.id, txHash: movement.txHash, sameEntity },
      { partnerMovementId: partner.id, txHash: movement.txHash, sameEntity },
      options,
      decidedAt,
    ),
  })
  await tx.recordDecision({
    tenantId,
    movementId: partner.id,
    decidedAt,
    snapshot: snapshotSpecialDecision(
      partner,
      { outcome: 'internal_transfer', partnerMovementId: movement.id, txHash: movement.txHash, sameEntity },
      { partnerMovementId: movement.id, txHash: movement.txHash, sameEntity },
      options,
      decidedAt,
    ),
  })
  await tx.setDisposition(tenantId, movement.id, 'ignored', INTERNAL_TRANSFER_REASON)
  await tx.setDisposition(tenantId, partner.id, 'ignored', INTERNAL_TRANSFER_REASON)
  for (const id of [movement.id, partner.id]) {
    const open = (await tx.listExceptions({ tenantId, movementId: id })).filter((e) => e.status === 'open')
    for (const exception of open) {
      await tx.resolveException(tenantId, exception.id, {
        status: 'dismissed',
        note: INTERNAL_TRANSFER_REASON,
      })
    }
  }
  let posted = 0
  if ((await postMovement(tx, tenantId, movement.id, options)) !== null) posted++
  if ((await postMovement(tx, tenantId, partner.id, options)) !== null) posted++
  return posted
}

async function reconcileOne(
  tx: StoreTx,
  tenantId: string,
  id: string,
  options: ReconcileOptions,
  cache?: ExpectationCache,
): Promise<{ outcome: Outcome; posted: number; group?: readonly string[] }> {
  await cache?.sync(tx)
  const movement = await tx.getMovement(tenantId, id)
  if (movement === null || movement.disposition !== 'pending') return { outcome: 'skipped', posted: 0 }
  const pool = await recognisePoolOperation(tx, movement, options)
  if (pool !== null) return { outcome: 'ignored', posted: pool.posted, group: pool.ids }
  const internal = await recogniseInternalTransfer(tx, movement, options, cache)
  if (internal !== null) return { outcome: 'ignored', posted: internal }

  let extraPostings = 0
  const outcome = await decideOne(tx, tenantId, id, options, () => {
    extraPostings++
  }, cache)
  if (outcome === 'skipped') return { outcome, posted: 0 }
  return {
    outcome,
    posted: extraPostings + Number((await postMovement(tx, tenantId, id, options)) !== null),
  }
}

async function decideOne(
  tx: StoreTx,
  tenantId: string,
  id: string,
  options: ReconcileOptions,
  onPost: () => void = () => {},
  cache?: ExpectationCache,
): Promise<Outcome> {
  const movement = await tx.getMovement(tenantId, id)
  if (movement === null || movement.disposition !== 'pending') return 'skipped'

  const trade = tradeLeg(movement)
  const alreadyAllocated = trade !== null && (await tx.listAllocations({ tenantId, movementId: id })).length > 0
  if (trade !== null && !alreadyAllocated) {
    const reason = tradeLegReason(movement)
    const candidates = await candidatesFor(tx, movement, cache)
    const decision = { outcome: 'ignore' as const, reason }
    const decidedAt = new Date()
    await tx.recordDecision({
      tenantId,
      movementId: id,
      decidedAt,
      snapshot: snapshotDecision(movement, candidates, decision, options, decidedAt),
    })
    await tx.setDisposition(tenantId, id, 'ignored', reason)
    return 'ignored'
  }

  if (movement.direction === 'debit' && movement.kind === 'transfer' && movement.memo?.type === 'return') {
    return recogniseRefund(
      tx,
      movement,
      options,
      async (creditId) => {
        await decideOne(tx, tenantId, creditId, options, onPost, cache)
        if (await postMovement(tx, tenantId, creditId, options)) onPost()
      },
      onPost,
    )
  }

  const candidates = await candidatesFor(tx, movement, cache)
  const decision = decide(movement, candidates, options)
  const decidedAt = new Date()
  const snapshot = snapshotDecision(movement, candidates, decision, options, decidedAt)
  await tx.recordDecision({ tenantId, movementId: id, decidedAt, snapshot })
  switch (decision.outcome) {
    case 'ignore':
      await tx.setDisposition(tenantId, id, 'ignored', decision.reason)
      return 'ignored'
    case 'exception':
      await tx.openException({
        tenantId,
        code: decision.code,
        movementId: id,
        expectationId: decision.expectationId,
        account: movement.account,
        amount: decision.amount,
        detail: decision.detail,
        evidence: decision.evidence,
      })
      await tx.setDisposition(tenantId, id, 'exception')
      return decision.code
    case 'allocate': {
      return allocateDecision(tx, movement, decision, snapshot)
    }
  }
}

export async function reconcile(options: ReconcileOptions): Promise<ReconcileReport> {
  const { store, tenantId } = options
  // A bad rule list or a chart that conflicts with the stored one is refused before anything is decided.
  await chartForPosting(store, tenantId, options)
  const limit = options.limit ?? 100
  const confirmRules = options.confirmAbove ?? []

  if (options.confirmer !== undefined && confirmRules.length > 0) {
    await confirmPendingMovements({
      store,
      confirmer: options.confirmer,
      tenantId,
      ...(options.network === undefined ? {} : { network: options.network }),
      rules: confirmRules,
      limit,
      ...(options.now === undefined ? {} : { now: options.now }),
    })
  }

  let pending: Movement[]
  if (confirmRules.length === 0) {
    pending = await store.listMovements({ tenantId, disposition: 'pending', limit })
  } else {
    // Waiting unconfirmed movements must not fill the page of pending ones (#182):
    // scan with `afterSeq` until we collect `limit` movements ready to decide.
    pending = []
    for (let afterSeq: number | undefined; pending.length < limit; ) {
      const page = await store.listMovements({
        tenantId,
        disposition: 'pending',
        limit,
        ...(afterSeq === undefined ? {} : { afterSeq }),
      })
      if (page.length === 0) break
      const needsCheck = page.filter((m) => needsConfirmation(m, confirmRules))
      const confMap = new Map<string, string>()
      if (needsCheck.length > 0) {
        const confirmations = await store.listMovementConfirmations({
          tenantId,
          movementIds: needsCheck.map((m) => m.id),
        })
        for (const c of confirmations) confMap.set(c.movementId, c.status)
      }
      for (const m of page) {
        if (needsConfirmation(m, confirmRules) && confMap.get(m.id) !== 'confirmed') continue
        pending.push(m)
        if (pending.length >= limit) break
      }
      if (page.length < limit) break
      afterSeq = page[page.length - 1]!.seq
    }
  }
  const counts = { allocated: 0, partial: 0, ignored: 0, skipped: 0 }
  let journalEntries = 0
  let processed = 0
  const exceptions: Partial<Record<ExceptionCode, number>> = {}
  const errors: { movementId: string; error: Error }[] = []
  const handledByGroup = new Set<string>()

  const cache = new ExpectationCache(tenantId)

  for (const { id } of pending) {
    if (handledByGroup.has(id)) continue
    try {
      let result: { outcome: Outcome; posted: number; group?: readonly string[] }
      try {
        result = await store.transaction((tx) => reconcileOne(tx, tenantId, id, options, cache))
      } catch (err) {
        if (err instanceof ConstraintError && RETRYABLE_ALLOCATION_CONSTRAINTS.has(err.constraint)) {
          cache.invalidate()
          result = await store.transaction((tx) => reconcileOne(tx, tenantId, id, options, cache))
        } else {
          throw err
        }
      }
      journalEntries += result.posted
      if (result.group !== undefined) {
        // A pool operation decides its other movements too; count each once.
        for (const other of result.group) if (other !== id) handledByGroup.add(other)
        counts.ignored += result.group.filter((other) => other !== id).length
      }
      if (result.outcome in counts) counts[result.outcome as keyof typeof counts] += 1
      else exceptions[result.outcome as ExceptionCode] = (exceptions[result.outcome as ExceptionCode] ?? 0) + 1
    } catch (err) {
      errors.push({
        movementId: id,
        error: err instanceof Error ? err : new Error(String(err)),
      })
    }
  }

  processed += pending.length - counts.skipped - errors.length
  const legacyTradeIds = await legacyTradeMovementIds(store, tenantId, options.limit ?? 100)
  for (const id of legacyTradeIds) {
    try {
      const posted = await store.transaction((tx) => reclassifyLegacyTrade(tx, tenantId, id, options))
      if (posted === null) continue
      counts.ignored++
      processed++
      journalEntries += posted
    } catch (err) {
      errors.push({ movementId: id, error: err instanceof Error ? err : new Error(String(err)) })
    }
  }

  return {
    processed,
    ...counts,
    journalEntries,
    exceptions,
    errors,
  }
}

export interface PairInternalTransfersOptions extends DecideOptions, PostOptions {
  readonly store: Store
  readonly tenantId: string
  /** Movements in exception status to examine per call. Default 100. */
  readonly limit?: number
}

export interface PairInternalTransfersReport {
  readonly examined: number
  readonly paired: number
  readonly skipped: number
  readonly journalEntries: number
  readonly errors: readonly { readonly movementId: string; readonly error: Error }[]
}

/**
 * Pair internal transfers that are already sitting in the exceptions queue.
 * Never touches movements with an allocation, a refund link, or a decision by a person.
 */
export async function pairInternalTransfers(
  options: PairInternalTransfersOptions,
): Promise<PairInternalTransfersReport> {
  const { store, tenantId } = options
  const candidates = await store.listMovements({
    tenantId,
    disposition: 'exception',
    limit: options.limit ?? 100,
  })
  let paired = 0
  let skipped = 0
  let journalEntries = 0
  const errors: { movementId: string; error: Error }[] = []

  for (const { id } of candidates) {
    try {
      const result = await store.transaction(async (tx) => {
        const movement = await tx.getMovement(tenantId, id)
        if (movement === null || movement.disposition !== 'exception') {
          return { paired: false, posted: 0 }
        }
        const posted = await recogniseInternalTransfer(tx, movement, options)
        return posted === null ? { paired: false, posted: 0 } : { paired: true, posted }
      })
      if (result.paired) {
        paired++
        journalEntries += result.posted
      } else {
        skipped++
      }
    } catch (err) {
      errors.push({ movementId: id, error: err instanceof Error ? err : new Error(String(err)) })
    }
  }

  return {
    examined: candidates.length,
    paired,
    skipped,
    journalEntries,
    errors,
  }
}

async function allocateDecision(
  tx: StoreTx, movement: Movement, decision: Extract<ReturnType<typeof decide>, { outcome: 'allocate' }>,
  snapshot: ReturnType<typeof snapshotDecision>,
): Promise<'allocated' | 'partial'> {
  const { tenantId, id } = movement
  const allocations = decision.allocations ?? [{ expectationId: decision.expectationId, amount: decision.amount }]
  for (const a of allocations) {
    await tx.allocate({
      tenantId,
      movementId: id,
      expectationId: a.expectationId,
      amount: a.amount,
      strategy: decision.strategy,
      score: decision.score,
      decision: snapshot,
    })
  }
  if (decision.residual === null) {
    await tx.setDisposition(tenantId, id, 'allocated')
    return 'allocated'
  }
  await tx.openException({
    tenantId,
    code: 'OVERPAYMENT',
    movementId: id,
    expectationId: allocations[allocations.length - 1]?.expectationId ?? decision.expectationId,
    account: movement.account,
    amount: decision.residual,
    detail:
      `Paid ${movement.amount.toString()}; allocated ${allocations.map((a) => a.amount.toString()).join(' + ')}; ` +
      `${decision.residual.toString()} is left over.`,
    evidence: decision.evidence,
  })
  await tx.setDisposition(tenantId, id, 'partial')
  return 'partial'
}

const retryable = new Set<ExceptionCode>([
  'UNMATCHED_NO_CANDIDATE', 'UNEXPECTED_CREDIT', 'UNEXPECTED_DEBIT', 'MEMO_MISSING', 'AMBIGUOUS_MATCH',
])

/** Revisit only unallocated exceptions explained by a new or amended invoice. */
export async function rematch(options: ReconcileOptions & { all?: boolean }) {
  const { store, tenantId, limit = 100 } = options
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('limit must be positive')
  const key = { tenantId, network: 'nostro', source: 'rematch', account: 'invoices' }
  const { position, latest, pruned } = await store.rematchWindow(key)
  const report = { scanned: 0, allocated: 0, partial: 0 }
  if (!options.all && position !== null && position >= latest) return report

  // A private cursor never pins webhook retention. Recover a pruned gap with a full pass.
  const full = options.all || (position !== null && position < pruned)
  const changed = new Set<string>()
  if (!full && position !== null) {
    let seq = position
    while (seq < latest) {
      const events = await store.listEvents({ tenantId, afterSeq: seq, limit })
      if (!events.length) break
      for (const event of events) {
        seq = event.seq
        if (seq <= latest && (event.type === 'expectation.created' || event.type === 'expectation.amended')) {
          changed.add(event.subjectId)
        }
      }
    }
  }
  let afterSeq = 0
  while (full || changed.size) {
    const page = await store.listExceptions({ tenantId, status: 'open', afterSeq, limit })
    for (const x of page) {
      afterSeq = x.seq
      const id = x.movementId
      if (!id || !retryable.has(x.code)) continue
      report.scanned++
      const outcome = await store.transaction(async tx => {
        const m = await tx.getMovement(tenantId, id)
        if (!m || m.disposition !== 'exception') return
        if ((await tx.listAllocations({ tenantId, movementId: id })).length) return
        const open = await tx.listExceptions({ tenantId, movementId: id, status: 'open' })
        if (open.length !== 1 || open[0]!.id !== x.id) return
        const candidates = await candidatesFor(tx, m)
        const decision = decide(m, candidates, options)
        if (decision.outcome !== 'allocate' || !decision.identifier) return
        if (!full && !changed.has(decision.expectationId)) return
        const decidedAt = new Date()
        const snapshot = snapshotDecision(m, candidates, decision, options, decidedAt)
        await tx.recordDecision({ tenantId, movementId: id, decidedAt, snapshot })
        await tx.resolveException(tenantId, x.id, { status: 'resolved', note: 'Rematched by ' + decision.strategy })
        const result = await allocateDecision(tx, m, decision, snapshot)
        await postMovement(tx, tenantId, id, options)
        return result
      })
      if (outcome) report[outcome]++
    }
    if (page.length < limit) break
  }
  // Advance only after the complete pass. A retry sees already settled movements as ineligible.
  await store.transaction(async tx => {
    const current = await tx.getCursor(key)
    if (current === null || Number(current) < latest) await tx.setCursor(key, String(latest))
  })
  return report
}
