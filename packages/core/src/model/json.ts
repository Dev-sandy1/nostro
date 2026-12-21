/**
 * Records as plain JSON: what an API returns and a client can parse.
 *
 * `JSON.stringify` cannot take a record as it is: muxed ids and id memos
 * are bigints, which it refuses, and `Money` would come out as raw units.
 * Here every amount is an exact decimal string beside its asset
 * (`"25.0000000"`, `"native"`), every uint64 is a decimal string, and every
 * date is an ISO 8601 string. Nothing is a float, and nothing is rounded.
 * Tenant ids are left out: whoever is asking already knows which tenant.
 */
import type { RefundLink } from '../store/store.js'
import type {
  ClaimableBalance,
  ConfirmationStatus,
  MovementConfirmation,
  MovementOrigin,
  Schedule,
  TokenRegistration,
} from './types.js'
import type { AssetId } from '../money/index.js'
import { moneyFromJson } from '../money/money.js'
import type {
  Allocation,
  ClaimableStatus,
  DecisionSnapshot,
  Direction,
  Disposition,
  Enrichment,
  ExceptionCode,
  ExceptionRecord,
  ExceptionStatus,
  Expectation,
  ExpectationStatus,
  JournalEntry,
  JournalEntryKind,
  Json,
  LineRole,
  Memo,
  Movement,
  MovementKind,
  Side,
  WalletLimit,
  DiscoveryRule,
} from './types.js'

export interface MemoJson {
  readonly type: Memo['type']
  /** Text as sent; an id as a decimal string; a hash as hex. */
  readonly value: string
}

export interface MovementJson {
  readonly id: string
  readonly seq: number
  readonly network: string
  readonly source: string
  readonly externalId: string
  readonly revision: number
  readonly account: string
  readonly entityId: string | null
  readonly direction: Direction
  readonly kind: MovementKind
  readonly amount: string
  readonly asset: AssetId
  readonly counterAmount: string | null
  readonly counterAsset: AssetId | null
  readonly counterparty: string | null
  readonly muxedId: string | null
  readonly memo: MemoJson | null
  readonly origin: MovementOriginJson | null
  readonly ledger: number
  readonly txHash: string | null
  readonly operationId: string | null
  readonly occurredAt: string
  readonly enrichment: Enrichment
  readonly disposition: Disposition
  readonly ignoredReason: string | null
  readonly createdAt: string
}

export interface ExpectationJson {
  readonly id: string
  readonly seq: number
  readonly reference: string
  readonly account: string
  readonly direction: Direction
  readonly amount: string
  readonly asset: AssetId
  readonly muxedId: string | null
  readonly memo: MemoJson | null
  readonly payers: readonly string[]
  readonly dueAt: string | null
  readonly expiresAt: string | null
  readonly status: ExpectationStatus
  readonly cancelReason: string | null
  readonly scheduleId?: string | null
  readonly schedulePeriod?: string | null
  readonly metadata: Readonly<Record<string, string>>
  readonly fingerprintSuffix: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface AllocationJson {
  readonly reversedAt?: string | null
  readonly reversalReason?: string | null
  readonly id: string
  readonly movementId: string
  readonly expectationId: string
  readonly amount: string
  readonly asset: AssetId
  readonly strategy: string
  readonly score: number | null
  /** Why the engine made this allocation; null for manual or migrated rows. */
  readonly decision: DecisionSnapshot | null
  readonly createdAt: string
}

export interface ExceptionJson {
  readonly id: string
  readonly seq: number
  readonly code: ExceptionCode
  readonly status: ExceptionStatus
  readonly movementId: string | null
  readonly expectationId: string | null
  readonly account: string | null
  readonly amount: string | null
  readonly asset: AssetId | null
  readonly detail: string
  readonly evidence: Json
  readonly openedAt: string
  readonly resolvedAt: string | null
  readonly resolutionNote: string | null
}

export interface JournalLineJson {
  readonly account: string
  readonly entityId: string | null
  readonly role: LineRole
  readonly side: Side
  readonly amount: string
  readonly asset: AssetId
  readonly expectationId: string | null
  readonly exceptionId: string | null
  /** The linked expectation's metadata at posting time (issue #217). */
  readonly dimensions?: Readonly<Record<string, string>> | null
  /** The posting rule that chose the account, or `null` for the chart (issue #212). */
  readonly rule?: string | null
}

export interface JournalEntryJson {
  readonly id: string
  readonly seq: number
  readonly movementId: string | null
  readonly expectationId: string | null
  readonly reversesEntryId: string | null
  readonly postingNo: number | null
  readonly kind: JournalEntryKind
  readonly effectiveAt: string
  readonly postedAt: string
  readonly description: string
  readonly lines: readonly JournalLineJson[]
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString())

export function memoJson(memo: Memo | null): MemoJson | null {
  return memo === null ? null : { type: memo.type, value: String(memo.value) }
}

export function movementJson(m: Movement): MovementJson {
  return {
    id: m.id,
    seq: m.seq,
    network: m.network,
    source: m.source,
    externalId: m.externalId,
    revision: m.revision,
    account: m.account,
    entityId: m.entityId ?? null,
    direction: m.direction,
    kind: m.kind,
    amount: m.amount.toString(),
    asset: m.amount.asset,
    counterAmount: m.counterAmount === null ? null : m.counterAmount.toString(),
    counterAsset: m.counterAmount === null ? null : m.counterAmount.asset,
    counterparty: m.counterparty,
    muxedId: m.muxedId === null ? null : m.muxedId.toString(),
    memo: memoJson(m.memo),
    origin: originJson(m.origin),
    ledger: m.ledger,
    txHash: m.txHash,
    operationId: m.operationId,
    occurredAt: m.occurredAt.toISOString(),
    enrichment: m.enrichment,
    disposition: m.disposition,
    ignoredReason: m.ignoredReason,
    createdAt: m.createdAt.toISOString(),
  }
}

export function expectationJson(e: Expectation): ExpectationJson {
  return {
    id: e.id,
    seq: e.seq,
    reference: e.reference,
    account: e.account,
    direction: e.direction,
    amount: e.amount.toString(),
    asset: e.amount.asset,
    muxedId: e.muxedId === null ? null : e.muxedId.toString(),
    memo: memoJson(e.memo),
    payers: [...e.payers],
    dueAt: iso(e.dueAt),
    expiresAt: iso(e.expiresAt),
    status: e.status,
    cancelReason: e.cancelReason,
    ...(e.scheduleId ? { scheduleId: e.scheduleId, schedulePeriod: e.schedulePeriod ?? null } : {}),
    metadata: { ...e.metadata },
    fingerprintSuffix: e.fingerprintSuffix === null ? null : e.fingerprintSuffix.toString(),
    createdAt: e.createdAt.toISOString(),
    updatedAt: e.updatedAt.toISOString(),
  }
}

export function allocationJson(a: Allocation): AllocationJson {
  return {
    id: a.id,
    movementId: a.movementId,
    expectationId: a.expectationId,
    amount: a.amount.toString(),
    asset: a.amount.asset,
    ...(a.reversedAt ? { reversedAt: a.reversedAt.toISOString(), reversalReason: a.reversalReason ?? null } : {}),
    strategy: a.strategy,
    score: a.score,
    decision: a.decision ?? null,
    createdAt: a.createdAt.toISOString(),
  }
}

export function exceptionJson(x: ExceptionRecord): ExceptionJson {
  return {
    id: x.id,
    seq: x.seq,
    code: x.code,
    status: x.status,
    movementId: x.movementId,
    expectationId: x.expectationId,
    account: x.account,
    amount: x.amount === null ? null : x.amount.toString(),
    asset: x.amount === null ? null : x.amount.asset,
    detail: x.detail,
    evidence: x.evidence,
    openedAt: x.openedAt.toISOString(),
    resolvedAt: iso(x.resolvedAt),
    resolutionNote: x.resolutionNote,
  }
}

export function journalEntryJson(j: JournalEntry): JournalEntryJson {
  return {
    id: j.id,
    seq: j.seq,
    movementId: j.movementId,
    expectationId: j.expectationId,
    reversesEntryId: j.reversesEntryId,
    postingNo: j.postingNo,
    kind: j.kind,
    effectiveAt: j.effectiveAt.toISOString(),
    postedAt: j.postedAt.toISOString(),
    description: j.description,
    lines: j.lines.map((l) => ({
      account: l.account,
      entityId: l.entityId ?? null,
      role: l.role,
      side: l.side,
      amount: l.amount.toString(),
      asset: l.amount.asset,
      expectationId: l.expectationId,
      exceptionId: l.exceptionId,
      ...(l.dimensions === undefined ? {} : { dimensions: l.dimensions }),
      rule: l.rule ?? null,
    })),
  }
}

export interface ScheduleJson {
  dueAfterDays: number
  expiresAfterDays: number | null
  id: string
  referencePattern: string
  account: string
  direction: Schedule['direction']
  amount: string
  asset: string
  memo: MemoJson | null
  payers: readonly string[]
  cadence: Schedule['cadence']
  startAt: string
  endAt: string | null
  endedAt: string | null
  createdAt: string
  updatedAt: string
}

export function scheduleJson(s: Schedule): ScheduleJson {
  return {
    id: s.id,
    referencePattern: s.referencePattern,
    dueAfterDays: s.dueAfterDays,
    expiresAfterDays: s.expiresAfterDays,
    account: s.account,
    direction: s.direction,
    amount: s.amount.toString(),
    asset: s.amount.asset,
    memo: memoJson(s.memo),
    payers: s.payers,
    cadence: s.cadence,
    startAt: s.startAt.toISOString(),
    endAt: iso(s.endAt),
    endedAt: iso(s.endedAt),
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  }
}

// ---- Parse-back: JSON wire format to domain records -----------------------

/** A memo's id value is a decimal string on the wire, a bigint in the domain. */
export function memoFromJson(j: MemoJson | null): Memo | null {
  if (j === null) return null
  switch (j.type) {
    case 'text':
      return { type: 'text', value: j.value }
    case 'id':
      return { type: 'id', value: BigInt(j.value) }
    case 'hash':
      return { type: 'hash', value: j.value }
    case 'return':
      return { type: 'return', value: j.value }
  }
}

const dateOrNull = (value: string | null): Date | null => (value === null ? null : new Date(value))

/**
 * The inverse of the `*Json` functions above. Amounts come back as exact
 * `Money`, dates as `Date`, uint64 strings as bigints. Tenant ids are absent
 * from the wire by design; a caller that knows its tenant may pass it as the
 * optional second argument.
 */
export function movementFromJson(j: MovementJson, tenantId = ''): Movement {
  return {
    id: j.id,
    tenantId,
    seq: j.seq,
    network: j.network,
    source: j.source,
    externalId: j.externalId,
    revision: j.revision,
    account: j.account,
    entityId: j.entityId ?? null,
    direction: j.direction,
    kind: j.kind,
    amount: moneyFromJson(j.amount, j.asset),
    counterAmount:
      j.counterAmount != null && j.counterAsset != null ? moneyFromJson(j.counterAmount, j.counterAsset) : null,
    counterparty: j.counterparty,
    muxedId: j.muxedId === null ? null : BigInt(j.muxedId),
    memo: memoFromJson(j.memo),
    origin: originFromJson(j.origin),
    ledger: j.ledger,
    txHash: j.txHash,
    operationId: j.operationId,
    occurredAt: new Date(j.occurredAt),
    enrichment: j.enrichment,
    disposition: j.disposition,
    ignoredReason: j.ignoredReason,
    createdAt: new Date(j.createdAt),
  }
}

export function expectationFromJson(j: ExpectationJson, tenantId = ''): Expectation {
  return {
    id: j.id,
    tenantId,
    seq: j.seq,
    reference: j.reference,
    account: j.account,
    direction: j.direction,
    amount: moneyFromJson(j.amount, j.asset),
    muxedId: j.muxedId === null ? null : BigInt(j.muxedId),
    memo: memoFromJson(j.memo),
    payers: [...j.payers],
    dueAt: dateOrNull(j.dueAt),
    expiresAt: dateOrNull(j.expiresAt),
    status: j.status,
    cancelReason: j.cancelReason,
    scheduleId: j.scheduleId ?? null,
    schedulePeriod: j.schedulePeriod ?? null,
    metadata: { ...j.metadata },
    fingerprintSuffix: j.fingerprintSuffix == null ? null : BigInt(j.fingerprintSuffix),
    createdAt: new Date(j.createdAt),
    updatedAt: new Date(j.updatedAt),
  }
}

export function allocationFromJson(j: AllocationJson, tenantId = ''): Allocation {
  return {
    id: j.id,
    tenantId,
    movementId: j.movementId,
    expectationId: j.expectationId,
    amount: moneyFromJson(j.amount, j.asset),
    ...(j.reversedAt ? { reversedAt: new Date(j.reversedAt), reversalReason: j.reversalReason ?? null } : {}),
    strategy: j.strategy,
    score: j.score,
    decision: j.decision ?? null,
    createdAt: new Date(j.createdAt),
  }
}

export function exceptionFromJson(j: ExceptionJson, tenantId = ''): ExceptionRecord {
  return {
    id: j.id,
    tenantId,
    seq: j.seq,
    code: j.code,
    status: j.status,
    movementId: j.movementId,
    expectationId: j.expectationId,
    account: j.account,
    amount: j.amount === null || j.asset === null ? null : moneyFromJson(j.amount, j.asset),
    detail: j.detail,
    evidence: j.evidence,
    openedAt: new Date(j.openedAt),
    resolvedAt: dateOrNull(j.resolvedAt),
    resolutionNote: j.resolutionNote,
  }
}

export function journalEntryFromJson(j: JournalEntryJson, tenantId = ''): JournalEntry {
  return {
    id: j.id,
    tenantId,
    seq: j.seq,
    movementId: j.movementId,
    expectationId: j.expectationId,
    reversesEntryId: j.reversesEntryId,
    postingNo: j.postingNo,
    kind: j.kind,
    effectiveAt: new Date(j.effectiveAt),
    postedAt: new Date(j.postedAt),
    description: j.description,
    lines: j.lines.map((l) => ({
      account: l.account,
      entityId: l.entityId ?? null,
      role: l.role,
      side: l.side,
      amount: moneyFromJson(l.amount, l.asset),
      expectationId: l.expectationId,
      exceptionId: l.exceptionId,
      ...(l.dimensions === undefined ? {} : { dimensions: l.dimensions }),
      rule: l.rule ?? null,
    })),
  }
}

export function scheduleFromJson(j: ScheduleJson, tenantId = ''): Schedule {
  return {
    id: j.id,
    tenantId,
    referencePattern: j.referencePattern,
    dueAfterDays: j.dueAfterDays ?? 0,
    expiresAfterDays: j.expiresAfterDays ?? null,
    generatedThrough: null,
    account: j.account,
    direction: j.direction,
    amount: moneyFromJson(j.amount, j.asset as AssetId),
    memo: memoFromJson(j.memo),
    payers: [...j.payers],
    cadence: j.cadence,
    startAt: new Date(j.startAt),
    endAt: dateOrNull(j.endAt),
    endedAt: dateOrNull(j.endedAt),
    createdAt: new Date(j.createdAt),
    updatedAt: new Date(j.updatedAt),
  }
}

export function refundLinkJson(link: RefundLink) {
  return {id:link.id,creditMovementId:link.creditMovementId,refundMovementId:link.refundMovementId,
    asset:link.amount.asset,amount:link.amount.toString(),residualAmount:link.residualAmount.toString(),createdAt:link.createdAt.toISOString()}
}

export interface WalletLimitJson {
  readonly id: string
  readonly account: string
  readonly asset: AssetId
  readonly minAmount: string | null
  readonly maxAmount: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface MovementOriginJson {
  readonly balanceId: string | null
  readonly creator: string | null
  readonly memo: MemoJson | null
  readonly txHash: string | null
  readonly ledger: number | null
}

/** Where a movement came from, when its ledger event names another (#179). */
export function originJson(o: MovementOrigin | null): MovementOriginJson | null {
  return o === null ? null : {
    balanceId: o.balanceId,
    creator: o.creator,
    memo: memoJson(o.memo),
    txHash: o.txHash,
    ledger: o.ledger,
  }
}

/** The inverse of `originJson`. */
export function originFromJson(j: MovementOriginJson | null): MovementOrigin | null {
  return j === null ? null : {
    balanceId: j.balanceId,
    creator: j.creator,
    memo: memoFromJson(j.memo),
    txHash: j.txHash,
    ledger: j.ledger,
  }
}

export interface TokenRegistrationJson {
  readonly network: string
  readonly asset: AssetId
  readonly canonicalAsset: AssetId | null
  readonly contractId: string | null
  readonly decimals: number
  readonly symbol: string | null
  readonly name: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** A registered token (#178). */
export function tokenJson(t: TokenRegistration): TokenRegistrationJson {
  return {
    network: t.network,
    asset: t.asset,
    canonicalAsset: t.canonicalAsset,
    contractId: t.contractId,
    decimals: t.decimals,
    symbol: t.symbol,
    name: t.name,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  }
}

/** The inverse of `tokenJson`; the tenant is the caller's to supply. */
export function tokenFromJson(j: TokenRegistrationJson): TokenRegistration {
  return {
    network: j.network,
    asset: j.asset,
    canonicalAsset: j.canonicalAsset,
    contractId: j.contractId,
    decimals: j.decimals,
    symbol: j.symbol,
    name: j.name,
    createdAt: new Date(j.createdAt),
    updatedAt: new Date(j.updatedAt),
  }
}

export interface ClaimableBalanceJson {
  readonly id: string
  readonly seq: number
  readonly network: string
  readonly account: string
  readonly balanceId: string
  readonly amount: string
  readonly asset: AssetId
  readonly creator: string | null
  readonly memo: MemoJson | null
  readonly txHash: string | null
  readonly ledger: number | null
  readonly claimableFrom: string | null
  readonly claimableUntil: string | null
  readonly conditions: Json | null
  readonly status: ClaimableStatus
  readonly createdAt: string
  readonly updatedAt: string
}

/** A waiting claimable balance (#180). */
export function claimableBalanceJson(c: ClaimableBalance): ClaimableBalanceJson {
  return {
    id: c.id,
    seq: c.seq,
    network: c.network,
    account: c.account,
    balanceId: c.balanceId,
    amount: c.amount.toString(),
    asset: c.asset,
    creator: c.creator,
    memo: memoJson(c.memo),
    txHash: c.txHash,
    ledger: c.ledger,
    claimableFrom: iso(c.claimableFrom),
    claimableUntil: iso(c.claimableUntil),
    conditions: c.conditions,
    status: c.status,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  }
}

/** The inverse of `claimableBalanceJson`. */
export function claimableBalanceFromJson(j: ClaimableBalanceJson, tenantId = ''): ClaimableBalance {
  return {
    id: j.id,
    tenantId,
    seq: j.seq,
    network: j.network,
    account: j.account,
    balanceId: j.balanceId,
    amount: moneyFromJson(j.amount, j.asset),
    asset: j.asset,
    creator: j.creator,
    memo: memoFromJson(j.memo),
    txHash: j.txHash,
    ledger: j.ledger,
    claimableFrom: dateOrNull(j.claimableFrom),
    claimableUntil: dateOrNull(j.claimableUntil),
    conditions: j.conditions,
    status: j.status,
    createdAt: new Date(j.createdAt),
    updatedAt: new Date(j.updatedAt),
  }
}

export interface MovementConfirmationJson {
  readonly status: ConfirmationStatus
  readonly horizon: string
  readonly checkedAt: string
  readonly firstAttemptAt: string
  readonly attempts: number
  readonly evidence: Json | null
}

/** What a second Horizon said about a movement (#182). */
export function confirmationJson(c: MovementConfirmation | null): MovementConfirmationJson | null {
  return c === null
    ? null
    : {
        status: c.status,
        horizon: c.horizon,
        checkedAt: c.checkedAt.toISOString(),
        firstAttemptAt: c.firstAttemptAt.toISOString(),
        attempts: c.attempts,
        evidence: c.evidence,
      }
}

/** The inverse of `confirmationJson`; the tenant and movementId are the caller's to supply. */
export function confirmationFromJson(
  j: MovementConfirmationJson | null,
  tenantId = '',
  movementId = '',
): MovementConfirmation | null {
  return j === null
    ? null
    : {
        tenantId,
        movementId,
        status: j.status,
        horizon: j.horizon,
        checkedAt: new Date(j.checkedAt),
        firstAttemptAt: new Date(j.firstAttemptAt),
        attempts: j.attempts,
        evidence: j.evidence,
      }
}

export function walletLimitJson(l: WalletLimit): WalletLimitJson {
  return {
    id: l.id,
    account: l.account,
    asset: l.asset,
    minAmount: l.minAmount === null ? null : l.minAmount.toString(),
    maxAmount: l.maxAmount === null ? null : l.maxAmount.toString(),
    createdAt: l.createdAt.toISOString(),
    updatedAt: l.updatedAt.toISOString(),
  }
}

export interface DiscoveryRuleJson {
  readonly id: string
  readonly sponsor: string
  readonly maxAccounts: number
  readonly lastRunAt: string | null
  readonly lastCount: number | null
  readonly lastError: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export function discoveryRuleJson(r: DiscoveryRule): DiscoveryRuleJson {
  return {
    id: r.id,
    sponsor: r.sponsor,
    maxAccounts: r.maxAccounts,
    lastRunAt: iso(r.lastRunAt),
    lastCount: r.lastCount,
    lastError: r.lastError,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }
}
