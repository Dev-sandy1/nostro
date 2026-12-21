/**
 * Read-only tools for asking what a different engine or different options would
 * have decided. Both take a `StoreReader`, so they cannot write by construction.
 */
import { decide } from './engine.js'
import type { DecideOptions, Decision } from './engine.js'
import type { MatchStrategy } from './types.js'
import type { DecisionQuery } from '../store/store.js'
import { decodeInputs, decisionResult, ENGINE_VERSION, resolveStrategies } from './decisions.js'
import type { DecisionSnapshot } from '../model/index.js'
import type { Json } from '../model/index.js'
import type { StoreReader } from '../store/index.js'

export interface ExplainOptions {
  readonly store: StoreReader
  readonly tenantId: string
  readonly movementId: string
  /** Custom strategies must be supplied to replay a snapshot that used them. */
  readonly strategies?: readonly import('./types.js').MatchStrategy[]
}

export interface ExplainReport {
  readonly movementId: string
  readonly status: 'agree' | 'disagree' | 'unreplayable'
  readonly engineVersion: string
  readonly recordedEngineVersion: string
  readonly recorded: Json
  /** What today's engine decides; null when the snapshot cannot be replayed. */
  readonly current: Json | null
  readonly reason: string | null
}

interface ResultShape {
  readonly outcome?: string
  readonly code?: string | null
  readonly expectationId?: string | null
  readonly amount?: string | null
  readonly residual?: string | null
  readonly reason?: string | null
}

function sameOutcome(recorded: Json, proposed: Json): boolean {
  const a = (recorded ?? {}) as ResultShape
  const b = (proposed ?? {}) as ResultShape
  if (a.outcome !== b.outcome) return false
  if (a.outcome === 'allocate') {
    return (
      a.expectationId === b.expectationId &&
      a.amount === b.amount &&
      (a.residual ?? null) === (b.residual ?? null)
    )
  }
  if (a.outcome === 'exception') {
    return a.code === b.code && (a.expectationId ?? null) === (b.expectationId ?? null)
  }
  if (a.outcome === 'ignore') {
    return (a.reason ?? null) === (b.reason ?? null)
  }
  return JSON.stringify(a) === JSON.stringify(b)
}

function replay(snapshot: DecisionSnapshot, options: DecideOptions): { decision: Decision; options: DecideOptions } | string {
  const recordedOutcome = (snapshot.result as { outcome?: string } | null)?.outcome
  if (recordedOutcome === 'internal_transfer' || recordedOutcome === 'refund') {
    return `this movement was decided as ${recordedOutcome}, outside matching strategies`
  }
  let inputs
  try {
    inputs = decodeInputs(snapshot.inputs)
  } catch (err) {
    return `recorded inputs cannot be decoded: ${(err as Error).message}`
  }
  if (options.strategies !== undefined) {
    const recordedNames = new Set(snapshot.options.strategies)
    const missing = options.strategies.filter((s) => !recordedNames.has(s.name))
    if (missing.length > 0) {
      return `strategy ${missing.map((s) => s.name).join(', ')} was not in the recorded strategy list`
    }
  }
  const strategies = options.strategies ?? resolveStrategies(snapshot.options.strategies)
  if (strategies === null) return 'the strategies used for this decision are not available'
  const resolved: DecideOptions = {
    threshold: options.threshold ?? snapshot.options.threshold,
    margin: options.margin ?? snapshot.options.margin,
    strategies,
  }
  const considered = snapshot.inputs.considered ?? inputs.candidates.length
  return { decision: decide(inputs.movement, inputs.candidates, resolved, considered), options: resolved }
}

/** Re-run the recorded decision with today's engine and say whether it agrees. */
export async function explainMovement(options: ExplainOptions): Promise<ExplainReport> {
  const { store, tenantId, movementId } = options
  const record = await store.getDecision(tenantId, movementId)
  if (record === null) {
    return {
      movementId,
      status: 'unreplayable',
      engineVersion: ENGINE_VERSION,
      recordedEngineVersion: 'unknown',
      recorded: null,
      current: null,
      reason: 'no recorded decision for this movement',
    }
  }
  const snapshot = record.snapshot
  const outcome = replay(snapshot, options.strategies === undefined ? {} : { strategies: options.strategies })
  if (typeof outcome === 'string') {
    return {
      movementId,
      status: 'unreplayable',
      engineVersion: ENGINE_VERSION,
      recordedEngineVersion: snapshot.engineVersion,
      recorded: snapshot.result,
      current: null,
      reason: outcome,
    }
  }
  const current = decisionResult(outcome.decision)
  const agrees = sameOutcome(snapshot.result, current)
  return {
    movementId,
    status: agrees ? 'agree' : 'disagree',
    engineVersion: ENGINE_VERSION,
    recordedEngineVersion: snapshot.engineVersion,
    recorded: snapshot.result,
    current,
    reason: agrees ? null : 'the current engine would decide this movement differently',
  }
}

export interface ReplayOptions {
  readonly store: StoreReader
  readonly tenantId: string
  readonly from?: Date | undefined
  readonly to?: Date | undefined
  /** Options to try. Omitted fields keep the values recorded with each decision. */
  readonly options?: DecideOptions | undefined
  readonly strategies?: readonly MatchStrategy[] | undefined
  readonly limit?: number | undefined
}

export type ReplayChange =
  | 'none'
  | 'would_settle'
  | 'would_go_to_person'
  | 'would_change_expectation'
  | 'would_change_exception'
  | 'unreplayable'

export interface ReplayRow {
  readonly movementId: string
  readonly decidedAt: string
  readonly recorded: Json
  readonly proposed: Json | null
  readonly change: ReplayChange
  /** The person's later manual answer, when one exists. */
  readonly laterManual: { readonly expectationId: string; readonly agrees: boolean } | null
  readonly reason: string | null
}

export interface ReplayReport {
  readonly engineVersion: string
  readonly replayed: number
  readonly unchanged: number
  readonly wouldSettle: number
  readonly wouldGoToPerson: number
  readonly wouldChangeExpectation: number
  readonly wouldChangeException: number
  readonly unreplayable: number
  readonly truncated: boolean
  readonly rows: readonly ReplayRow[]
}

function changeOf(recorded: Json, proposed: Json): ReplayChange {
  if (sameOutcome(recorded, proposed)) return 'none'
  const a = recorded as ResultShape
  const b = proposed as ResultShape
  if (a.outcome !== 'allocate' && b.outcome === 'allocate') return 'would_settle'
  if (a.outcome === 'allocate' && b.outcome !== 'allocate') return 'would_go_to_person'
  if (a.outcome === 'allocate' && b.outcome === 'allocate' && a.expectationId !== b.expectationId) {
    return 'would_change_expectation'
  }
  if (a.outcome === 'exception' && b.outcome === 'exception' && a.code !== b.code) {
    return 'would_change_exception'
  }
  return 'would_go_to_person'
}

const REPLAY_PAGE_SIZE = 500

/** Replay every decision in a range under the proposed options, without writing. */
export async function replayDecisions(options: ReplayOptions): Promise<ReplayReport> {
  const { store, tenantId, from, to, limit } = options
  const records = []
  let afterSeq: number | undefined
  let truncated = false
  for (;;) {
    const remaining = limit === undefined ? REPLAY_PAGE_SIZE : limit - records.length + 1
    const pageLimit = Math.min(REPLAY_PAGE_SIZE, remaining)
    const query: DecisionQuery = {
      tenantId,
      limit: pageLimit,
      ...(afterSeq === undefined ? {} : { afterSeq }),
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
    }
    const batch = await store.listDecisions(query)
    if (batch.length === 0) break
    if (limit !== undefined && records.length + batch.length > limit) {
      records.push(...batch.slice(0, limit - records.length))
      truncated = true
      break
    }
    records.push(...batch)
    afterSeq = batch[batch.length - 1]!.seq
    if (batch.length < pageLimit) break
  }

  const movements = records.map((r) => r.movementId)
  const allocations = []
  for (let i = 0; i < movements.length; i += REPLAY_PAGE_SIZE) {
    const chunk = movements.slice(i, i + REPLAY_PAGE_SIZE)
    allocations.push(...(await store.listAllocations({ tenantId, movementIds: chunk })))
  }
  const manual = new Map<string, (typeof allocations)[number]>()
  for (const a of allocations) {
    if (a.strategy !== 'manual') continue
    const decided = records.find((r) => r.movementId === a.movementId)
    if (decided !== undefined && a.createdAt >= decided.decidedAt && !manual.has(a.movementId)) {
      manual.set(a.movementId, a)
    }
  }

  const rows: ReplayRow[] = []
  const totals = {
    unchanged: 0,
    wouldSettle: 0,
    wouldGoToPerson: 0,
    wouldChangeExpectation: 0,
    wouldChangeException: 0,
    unreplayable: 0,
  }
  for (const record of records) {
    const strategies = options.options?.strategies ?? options.strategies
    const outcome = replay(record.snapshot, strategies === undefined ? { ...options.options } : { ...options.options, strategies })
    if (typeof outcome === 'string') {
      totals.unreplayable++
      rows.push({
        movementId: record.movementId,
        decidedAt: record.decidedAt.toISOString(),
        recorded: record.snapshot.result,
        proposed: null,
        change: 'unreplayable',
        laterManual: null,
        reason: outcome,
      })
      continue
    }
    const proposed = decisionResult(outcome.decision)
    const change = changeOf(record.snapshot.result, proposed)
    if (change === 'none') totals.unchanged++
    else if (change === 'would_settle') totals.wouldSettle++
    else if (change === 'would_go_to_person') totals.wouldGoToPerson++
    else if (change === 'would_change_expectation') totals.wouldChangeExpectation++
    else if (change === 'would_change_exception') totals.wouldChangeException++
    const person = manual.get(record.movementId)
    const expected = proposed as { expectationId?: string | null }
    rows.push({
      movementId: record.movementId,
      decidedAt: record.decidedAt.toISOString(),
      recorded: record.snapshot.result,
      proposed,
      change,
      laterManual:
        person === null || person === undefined
          ? null
          : { expectationId: person.expectationId, agrees: person.expectationId === expected.expectationId },
      reason: null,
    })
  }
  return { engineVersion: ENGINE_VERSION, replayed: records.length, ...totals, truncated, rows }
}
