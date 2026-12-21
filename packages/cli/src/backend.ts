/**
 * The local/remote split. Commands call a small Backend interface, so the
 * decision to use the database or the HTTP API is made once, here, rather than
 * as an `if` in every command. The Backend returns domain values (Money,
 * Dates, records), which is why the two modes print identical text and JSON.
 */
import type {
  Allocation,
  AssetId,
  ExceptionDecision,
  ExceptionRecord,
  Expectation,
  ExpectationChanges,
  Movement,
  NewExpectation,
  ResolutionReport,
} from '@nostro-labs/nostro'
import {
  ConstraintError,
  Money,
  NATIVE,
  NotFoundError,
  PrecisionError,
  UnregisteredTokenError,
  ValidationError,
  allocationJson,
  contractAsset,
  decideException,
  decideExceptions,
  exceptionJson,
  isContractAsset,
  isValidContractAddress,
  journalCsvRows,
  journalEntryJson,
  movementDetail,
  movementJson,
  parseAsset,
  resolveAssetForAmount,
  sumAmounts,
} from '@nostro-labs/nostro'
import type { MigratableStore, Store } from '@nostro-labs/nostro'
import type { CreateExpectationBody } from '@nostro-labs/client'
import {
  allocationFromJson,
  createClient,
  exceptionFromJson,
  expectationFromJson,
  journalEntryFromJson,
  movementFromJson,
} from '@nostro-labs/client'
import type { Args } from './args.js'
import { database } from './args.js'
import { CliError, UsageError } from './errors.js'
import { stringSetting } from './config.js'
import type { Io } from './io.js'
import { assertCurrent, openStore } from './store.js'

export interface ExpectationFilter {
  readonly tenantId: string
  readonly limit: number
  readonly afterSeq?: number
  readonly order?: 'asc' | 'desc'
  readonly status?: readonly string[]
  readonly account?: string
  readonly asset?: string
  readonly direction?: 'credit' | 'debit'
  readonly amount?: string
  readonly minAmount?: string
  readonly maxAmount?: string
  readonly decimals?: number
  readonly dueFrom?: Date
  readonly dueTo?: Date
  readonly overdue?: boolean
  readonly referencePrefix?: string
}

export interface ExceptionFilter {
  readonly tenantId: string
  readonly limit: number
  readonly afterSeq?: number
  readonly status?: string
  readonly code?: string
}

export interface BatchReport {
  readonly applied: number
  readonly errors: number
  readonly results: readonly {
    readonly index: number
    readonly exceptionId: string
    readonly result?: ResolutionReport
    readonly error?: { readonly code: string; readonly detail: string }
  }[]
}

export interface JournalFilter {
  readonly tenantId: string
  readonly from?: Date
  readonly to?: Date
  readonly entityId?: string
  readonly dimensions?: readonly string[]
}

export interface MovementFilter {
  readonly tenantId: string
  readonly limit: number
  readonly afterSeq?: number
  readonly order?: 'asc' | 'desc' | 'newest'
  readonly disposition?: string
  readonly account?: string
  readonly asset?: string
  readonly direction?: 'credit' | 'debit'
  readonly amount?: string
  readonly minAmount?: string
  readonly maxAmount?: string
  readonly decimals?: number
  readonly txHash?: string
  readonly counterparty?: string
  readonly kind?: string
  readonly memo?: string
  readonly from?: Date
  readonly to?: Date
  readonly fromLedger?: number
  readonly toLedger?: number
}

export interface MovementDetailResult {
  readonly movement: Movement
  readonly allocations: readonly Allocation[]
  readonly exceptions: readonly ExceptionRecord[]
  readonly journal: readonly unknown[]
  readonly refunds: readonly Movement[]
  readonly decision: unknown | null
  readonly sourceRecords?: readonly unknown[]
}

export interface ExceptionDetailResult {
  readonly exception: ExceptionRecord
  readonly movement: Movement | null
  readonly expectation: Expectation | null
}

export interface Backend {
  readonly kind: 'local' | 'remote'
  resolveAsset(rawAsset: string | undefined, network?: string): Promise<{ readonly asset: AssetId; readonly decimals: number }>
  listExpectations(filter: ExpectationFilter): Promise<readonly Expectation[]>
  getExpectation(tenantId: string, id: string): Promise<Expectation | null>
  getExpectationByReference(tenantId: string, reference: string): Promise<Expectation | null>
  listAllocations(tenantId: string, expectationId: string): Promise<readonly Allocation[]>
  createExpectation(input: NewExpectation): Promise<Expectation>
  cancelExpectation(tenantId: string, reference: string, reason: string): Promise<{ expectation: Expectation; paid: Money }>
  amendExpectation(tenantId: string, reference: string, reason: string, changes: ExpectationChanges): Promise<{ expectation: Expectation; paid: Money }>
  listMovements(filter: MovementFilter): Promise<readonly Movement[]>
  getMovement(tenantId: string, id: string): Promise<MovementDetailResult | null>
  listSourceRecords(tenantId: string, movementId: string): Promise<readonly unknown[]>
  listExceptions(filter: ExceptionFilter): Promise<readonly ExceptionRecord[]>
  getException(tenantId: string, id: string): Promise<ExceptionDetailResult | null>
  resolveException(tenantId: string, exceptionId: string, decision: ExceptionDecision): Promise<ResolutionReport>
  resolveExceptions(tenantId: string, decisions: readonly { exceptionId: string; decision: ExceptionDecision }[], mode: 'atomic' | 'row'): Promise<BatchReport>
  importExpectations(tenantId: string, items: readonly NewExpectation[], dryRun: boolean): Promise<ImportReport>
  journalCsv(filter: JournalFilter): Promise<string>
  close(): Promise<void>
}

export interface ImportReport {
  readonly dryRun: boolean
  readonly created: number
  readonly wouldCreate: number
  readonly skipped: number
  readonly conflicts: readonly { readonly line: number; readonly reference: string; readonly reason: string }[]
  readonly refused: readonly { readonly line: number; readonly error: string }[]
}

/** Commands that can run against the API. Everything else needs the database. */
export const REMOTE_COMMANDS = new Set(['expectations', 'expect', 'exceptions', 'resolve', 'export', 'audit', 'movements', 'show', 'review', 'cancel', 'amend', 'import'])

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/i
const MAX_PAGE = 500

export interface Remote {
  readonly url: string
  readonly key: string
}

/** --api / NOSTRO_API_URL, or undefined for local mode. The key is env-only. */
export function remote(args: Args, io: Io): Remote | undefined {
  const raw = stringSetting('api', args, io).value
  if (raw === undefined) return undefined
  const key = io.env.NOSTRO_API_KEY
  if (key === undefined || key === '') {
    throw new CliError('Remote mode needs NOSTRO_API_KEY; the key is never a flag.')
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new UsageError('--api must be a URL, not a bare host.')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new UsageError('--api must not contain credentials; put the key in NOSTRO_API_KEY.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UsageError('--api must be an http(s) URL.')
  }
  if (parsed.protocol === 'http:' && !LOOPBACK.test(parsed.hostname) && !parsed.hostname.endsWith('.localhost')) {
    throw new UsageError('http:// is only allowed for localhost; use https:// for a remote API.')
  }
  return { url: parsed.toString(), key }
}

/** Problem codes that are the caller's mistake, as in local CLI usage errors. */
const USAGE_CODES = new Set(['invalid_request', 'invalid_expectation', 'invalid_account', 'invalid_resolution', 'invalid_replay'])

/** Turn an RFC 9457 problem into a CLI error carrying its code and the right exit status. */
export function problemError(err: unknown): unknown {
  if (typeof err !== 'object' || err === null) return err
  const p = err as { code?: unknown; detail?: unknown; status?: unknown }
  if (typeof p.code !== 'string' || typeof p.status !== 'number' || typeof p.detail !== 'string') return err
  const message = `${p.code}: ${p.detail}`
  return USAGE_CODES.has(p.code) ? new UsageError(message) : new CliError(message)
}

class LocalBackend implements Backend {
  readonly kind = 'local' as const
  constructor(private readonly store: MigratableStore) {}

  async resolveAsset(rawAsset: string | undefined, network?: string): Promise<{ readonly asset: AssetId; readonly decimals: number }> {
    try {
      return await resolveAssetForAmount(this.store, rawAsset, network)
    } catch (err) {
      if (err instanceof UnregisteredTokenError) throw new UsageError(err.message)
      throw err
    }
  }

  listExpectations(filter: ExpectationFilter): Promise<readonly Expectation[]> {
    const assetId = filter.asset === undefined ? undefined : (filter.asset === 'native' ? NATIVE : parseAsset(filter.asset))
    const parseMoney = (v: string | undefined) => (v === undefined ? undefined : Money.parse(v, assetId!, filter.decimals))
    const amount = parseMoney(filter.amount)
    const minAmount = parseMoney(filter.minAmount)
    const maxAmount = parseMoney(filter.maxAmount)
    return this.store.listExpectations({
      tenantId: filter.tenantId,
      limit: filter.limit,
      ...(filter.afterSeq === undefined ? {} : { afterSeq: filter.afterSeq }),
      ...(filter.order === undefined ? {} : { order: filter.order }),
      ...(filter.status === undefined ? {} : { status: filter.status as never }),
      ...(filter.account === undefined ? {} : { account: filter.account }),
      ...(assetId === undefined ? {} : { asset: assetId }),
      ...(filter.direction === undefined ? {} : { direction: filter.direction }),
      ...(amount === undefined ? {} : { amount }),
      ...(minAmount === undefined ? {} : { minAmount }),
      ...(maxAmount === undefined ? {} : { maxAmount }),
      ...(filter.dueFrom === undefined ? {} : { dueFrom: filter.dueFrom }),
      ...(filter.dueTo === undefined ? {} : { dueTo: filter.dueTo }),
      ...(filter.overdue === true ? { overdueBefore: new Date() } : {}),
      ...(filter.referencePrefix === undefined ? {} : { referencePrefix: filter.referencePrefix }),
    })
  }

  getExpectation(tenantId: string, id: string): Promise<Expectation | null> {
    return this.store.getExpectation(tenantId, id)
  }

  getExpectationByReference(tenantId: string, reference: string): Promise<Expectation | null> {
    return this.store.getExpectationByReference(tenantId, reference)
  }

  listAllocations(tenantId: string, expectationId: string): Promise<readonly Allocation[]> {
    return this.store.listAllocations({ tenantId, expectationId })
  }

  async createExpectation(input: NewExpectation): Promise<Expectation> {
    return this.store.transaction(async (tx) => {
      try {
        return await tx.insertExpectation(input)
      } catch (err) {
        if (err instanceof ValidationError) throw new UsageError(err.message)
        if (err instanceof ConstraintError && err.constraint === 'expectation_reference_unique') {
          throw new CliError(`${input.reference} is already recorded in this tenant; references are unique.`)
        }
        if (err instanceof ConstraintError && err.constraint === 'expectation_muxed_id_unique') {
          throw new CliError(err.message)
        }
        if (err instanceof ConstraintError && err.constraint === 'expectation_fingerprint_unique') {
          throw new CliError(err.message)
        }
        throw err
      }
    })
  }

  async cancelExpectation(tenantId: string, reference: string, reason: string): Promise<{ expectation: Expectation; paid: Money }> {
    const e = await this.store.getExpectationByReference(tenantId, reference)
    if (e === null) throw new CliError(`No expectation ${reference}.`)
    try {
      const cancelled = await this.store.transaction((tx) => tx.cancelExpectation(tenantId, e.id, reason))
      return { expectation: cancelled, paid: Money.zero(cancelled.amount.asset, cancelled.amount.decimals) }
    } catch (err) {
      if (err instanceof NotFoundError) throw new CliError(`No expectation ${reference}.`)
      if (err instanceof ConstraintError) throw new CliError(err.message)
      if (err instanceof ValidationError) throw new UsageError(err.message)
      throw err
    }
  }

  async amendExpectation(tenantId: string, reference: string, reason: string, changes: ExpectationChanges): Promise<{ expectation: Expectation; paid: Money }> {
    const e = await this.store.getExpectationByReference(tenantId, reference)
    if (e === null) throw new CliError(`No expectation ${reference}.`)
    try {
      return await this.store.transaction(async (tx) => {
        const current = await tx.getExpectation(tenantId, e.id)
        if (current === null) throw new NotFoundError('expectation', e.id)
        const amended = await tx.amendExpectation(tenantId, e.id, changes, reason)
        const allocations = await tx.listAllocations({ tenantId, expectationId: e.id })
        return { expectation: amended, paid: sumAmounts(allocations.map((a) => a.amount), amended.amount) }
      })
    } catch (err) {
      if (err instanceof NotFoundError) throw new CliError(`No expectation ${reference}.`)
      if (err instanceof ConstraintError) throw new CliError(err.message)
      if (err instanceof ValidationError) throw new UsageError(err.message)
      throw err
    }
  }

  async listMovements(filter: MovementFilter): Promise<readonly Movement[]> {
    const assetId = filter.asset === undefined ? undefined : (filter.asset === 'native' ? NATIVE : parseAsset(filter.asset))
    const parseMoney = (v: string | undefined) => (v === undefined ? undefined : Money.parse(v, assetId!, filter.decimals))
    return this.store.listMovements({
      tenantId: filter.tenantId,
      limit: filter.limit,
      ...(filter.order === undefined ? {} : { order: filter.order }),
      ...(filter.afterSeq === undefined ? {} : { afterSeq: filter.afterSeq }),
      ...(filter.disposition === undefined ? {} : { disposition: filter.disposition as never }),
      ...(filter.account === undefined ? {} : { account: filter.account }),
      ...(assetId === undefined ? {} : { asset: assetId }),
      ...(filter.direction === undefined ? {} : { direction: filter.direction }),
      ...(filter.amount === undefined ? {} : { amount: parseMoney(filter.amount) }),
      ...(filter.minAmount === undefined ? {} : { minAmount: parseMoney(filter.minAmount) }),
      ...(filter.maxAmount === undefined ? {} : { maxAmount: parseMoney(filter.maxAmount) }),
      ...(filter.txHash === undefined ? {} : { txHash: filter.txHash }),
      ...(filter.counterparty === undefined ? {} : { counterparty: filter.counterparty }),
      ...(filter.kind === undefined ? {} : { kind: filter.kind as never }),
      ...(filter.memo === undefined ? {} : { memo: filter.memo }),
      ...(filter.from === undefined ? {} : { occurredFrom: filter.from }),
      ...(filter.to === undefined ? {} : { occurredBefore: filter.to }),
      ...(filter.fromLedger === undefined ? {} : { fromLedger: filter.fromLedger }),
      ...(filter.toLedger === undefined ? {} : { toLedger: filter.toLedger }),
    } as any)
  }

  async getMovement(tenantId: string, id: string): Promise<MovementDetailResult | null> {
    const movement = await this.store.getMovement(tenantId, id)
    if (movement === null) return null
    const detail = await movementDetail({ store: this.store, tenantId, movement }) as any
    return {
      ...detail,
      movement: movementJson(detail.movement),
      allocations: (detail.allocations ?? []).map((a: any) => allocationJson(a)),
      exceptions: (detail.exceptions ?? []).map((x: any) => exceptionJson(x)),
      refunds: (detail.refunds ?? []).map((m: any) => movementJson(m)),
      journal: (detail.journal ?? []).map((e: any) => journalEntryJson(e)),
    } as unknown as MovementDetailResult
  }

  async listSourceRecords(tenantId: string, movementId: string): Promise<readonly unknown[]> {
    return this.store.listMovementSourceRecords(tenantId, movementId)
  }

  async getException(tenantId: string, id: string): Promise<ExceptionDetailResult | null> {
    const exception = await this.store.getException(tenantId, id)
    if (exception === null) return null
    const movement = exception.movementId === null ? null : await this.store.getMovement(tenantId, exception.movementId)
    const expectation = exception.expectationId === null ? null : await this.store.getExpectation(tenantId, exception.expectationId)
    return { exception, movement, expectation }
  }

  async importExpectations(tenantId: string, items: readonly NewExpectation[], dryRun: boolean): Promise<ImportReport> {
    // Local import keeps existing all-or-nothing semantics in command; this is only used by remote.
    const conflicts: { line: number; reference: string; reason: string }[] = []
    const refused: { line: number; error: string }[] = []
    const seen = new Map<string, NewExpectation>()
    let wouldCreate = 0
    let skipped = 0
    for (let i = 0; i < items.length; i++) {
      const input = items[i]!
      const earlier = seen.get(input.reference) ?? (await this.store.getExpectationByReference(tenantId, input.reference)) ?? null
      if (earlier === null) { seen.set(input.reference, input); wouldCreate++; continue }
      const same = earlier.account === input.account && (earlier.direction ?? 'credit') === (input.direction ?? 'credit') && earlier.amount.toString() === input.amount.toString() && earlier.amount.asset === input.amount.asset
      if (same) skipped++
      else conflicts.push({ line: i + 1, reference: input.reference, reason: 'differs from the recorded expectation; the recorded expectation is unchanged' })
    }
    if (dryRun || refused.length > 0 || conflicts.length > 0) return { dryRun, created: 0, wouldCreate, skipped, conflicts, refused }
    let created = 0
    await this.store.transaction(async (tx) => {
      for (const input of items) {
        const existing = await tx.getExpectationByReference(tenantId, input.reference)
        if (existing !== null) continue
        await tx.insertExpectation(input); created++
      }
    })
    return { dryRun, created, wouldCreate, skipped, conflicts, refused }
  }

  listExceptions(filter: ExceptionFilter): Promise<readonly ExceptionRecord[]> {
    return this.store.listExceptions({
      tenantId: filter.tenantId,
      limit: filter.limit,
      ...(filter.afterSeq === undefined ? {} : { afterSeq: filter.afterSeq }),
      ...(filter.status === undefined || filter.status === 'all' ? {} : { status: filter.status as never }),
      ...(filter.code === undefined ? {} : { code: filter.code as never }),
    })
  }

  async resolveException(tenantId: string, exceptionId: string, decision: ExceptionDecision): Promise<ResolutionReport> {
    try {
      return await decideException({
        store: this.store,
        tenantId,
        exceptionId,
        decision,
      })
    } catch (err) {
      if (err instanceof NotFoundError) throw new CliError(`No ${err.entity} ${err.id}.`)
      if (err instanceof ConstraintError) throw new CliError(err.message)
      if (err instanceof ValidationError || err instanceof PrecisionError) throw new UsageError(err.message)
      throw err
    }
  }

  async resolveExceptions(tenantId: string, decisions: readonly { exceptionId: string; decision: ExceptionDecision }[], mode: 'atomic' | 'row'): Promise<BatchReport> {
    try {
      return await decideExceptions({
        store: this.store as Store,
        tenantId,
        decisions: [...decisions],
        mode,
      })
    } catch (err) {
      if (err instanceof ValidationError || err instanceof PrecisionError) throw new UsageError(err.message)
      throw err
    }
  }

  async journalCsv(filter: JournalFilter): Promise<string> {
    let text = ''
    for await (const row of journalCsvRows({
      store: this.store as Store,
      tenantId: filter.tenantId,
      ...(filter.from === undefined ? {} : { from: filter.from }),
      ...(filter.to === undefined ? {} : { to: filter.to }),
      ...(filter.entityId === undefined ? {} : { entityId: filter.entityId }),
      ...(filter.dimensions === undefined ? {} : { dimensions: filter.dimensions }),
    })) {
      text += row
    }
    return text
  }

  async close(): Promise<void> {
    await this.store.close()
  }
}

class ApiBackend implements Backend {
  readonly kind = 'remote' as const
  private readonly client: ReturnType<typeof createClient>
  constructor(remoteConfig: Remote) {
    this.client = createClient({
      baseUrl: remoteConfig.url,
      apiKey: remoteConfig.key,
    })
  }

  async resolveAsset(rawAsset: string | undefined, network?: string): Promise<{ readonly asset: AssetId; readonly decimals: number }> {
    if (rawAsset === undefined || rawAsset === 'native' || rawAsset.toUpperCase() === 'XLM') {
      return { asset: 'native' as AssetId, decimals: 7 }
    }
    const candidate = isValidContractAddress(rawAsset) ? contractAsset(rawAsset) : (rawAsset as AssetId)
    if (!isContractAsset(candidate)) {
      return { asset: candidate, decimals: 7 }
    }
    const { data } = await this.client.listTokens(network === undefined ? {} : { network })
    const matches = data.filter((t) => t.asset === candidate)
    if (matches.length === 0) {
      throw new UsageError(new UnregisteredTokenError(candidate, network ?? null).message)
    }
    const match = matches[0]!
    return { asset: (match.canonicalAsset ?? match.asset) as AssetId, decimals: match.decimals }
  }

  /** Collect up to `limit` rows, following `next` when a page is short. */
  private async collect<T>(page: { data: T[]; next: string | number | null }, limit: number, more: (after: string | number) => Promise<{ data: T[]; next: string | number | null }>): Promise<T[]> {
    const out: T[] = []
    let cursor = page
    while (out.length < limit) {
      out.push(...cursor.data.slice(0, limit - out.length))
      if (cursor.next === null || cursor.next === undefined || out.length >= limit) break
      cursor = await more(cursor.next)
    }
    return out
  }

  async listExpectations(filter: ExpectationFilter): Promise<readonly Expectation[]> {
    const query = {
      limit: Math.min(filter.limit, MAX_PAGE),
      ...(filter.afterSeq === undefined ? {} : { after: filter.afterSeq }),
      ...(filter.order === undefined ? {} : { order: filter.order }),
      ...(filter.status === undefined ? {} : { status: filter.status.join(',') }),
      ...(filter.account === undefined ? {} : { account: filter.account }),
      ...(filter.asset === undefined ? {} : { asset: filter.asset }),
      ...(filter.direction === undefined ? {} : { direction: filter.direction }),
      ...(filter.amount === undefined ? {} : { amount: filter.amount }),
      ...(filter.minAmount === undefined ? {} : { minAmount: filter.minAmount }),
      ...(filter.maxAmount === undefined ? {} : { maxAmount: filter.maxAmount }),
      ...(filter.decimals === undefined ? {} : { decimals: filter.decimals }),
      ...(filter.dueFrom === undefined ? {} : { dueFrom: filter.dueFrom.toISOString() }),
      ...(filter.dueTo === undefined ? {} : { dueTo: filter.dueTo.toISOString() }),
      ...(filter.overdue === true ? { overdue: 'true' as const } : {}),
      ...(filter.referencePrefix === undefined ? {} : { referencePrefix: filter.referencePrefix }),
    }
    const first = await this.client.listExpectations(query).page()
    const rows = await this.collect(first, filter.limit, (after) => this.client.listExpectations({ ...query, after }).page())
    return rows.map((e) => expectationFromJson(e))
  }

  async getExpectation(tenantId: string, id: string): Promise<Expectation | null> {
    void tenantId
    try {
      const detail = await this.client.getExpectation(id)
      return expectationFromJson((detail as { expectation: unknown }).expectation as never)
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { status?: number }).status === 404) return null
      throw problemError(err)
    }
  }

  async getExpectationByReference(tenantId: string, reference: string): Promise<Expectation | null> {
    void tenantId
    try {
      const detail = await this.client.getExpectationByReference({ reference })
      return expectationFromJson((detail as { expectation: unknown }).expectation as never)
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { status?: number }).status === 404) return null
      throw problemError(err)
    }
  }

  async listAllocations(tenantId: string, expectationId: string): Promise<readonly Allocation[]> {
    void tenantId
    const detail = await this.client.getExpectation(expectationId)
    const allocations = (detail as { allocations?: unknown[] }).allocations ?? []
    return allocations.map((a) => allocationFromJson(a as never))
  }

  private toCreateBody(input: NewExpectation): CreateExpectationBody {
    return {
      reference: input.reference,
      account: input.account,
      amount: input.amount.toString(),
      asset: input.amount.asset,
      direction: input.direction ?? 'credit',
      ...(input.muxedId === undefined || input.muxedId === null
        ? {}
        : {
            muxedId: input.muxedId === 'issue' ? 'issue' : input.muxedId.toString(),
          }),
      ...(input.memo === undefined || input.memo === null
        ? {}
        : {
            memo: {
              type: input.memo.type as 'text' | 'id' | 'hash',
              value: String(input.memo.value),
            },
          }),
      ...(input.payers === undefined || input.payers.length === 0 ? {} : { payers: [...input.payers] }),
      ...(input.dueAt === undefined || input.dueAt === null ? {} : { dueAt: input.dueAt.toISOString() }),
      ...(input.expiresAt === undefined || input.expiresAt === null ? {} : { expiresAt: input.expiresAt.toISOString() }),
      ...(input.metadata === undefined || Object.keys(input.metadata).length === 0
        ? {}
        : { metadata: { ...input.metadata } }),
      ...(input.fingerprintSuffix === 'allocate' ? { fingerprint: true } : {}),
    }
  }

  async createExpectation(input: NewExpectation): Promise<Expectation> {
    try {
      return expectationFromJson(await this.client.createExpectation(this.toCreateBody(input)))
    } catch (err) {
      throw problemError(err)
    }
  }

  async cancelExpectation(tenantId: string, reference: string, reason: string): Promise<{ expectation: Expectation; paid: Money }> {
    void tenantId
    const current = await this.getExpectationByReference(tenantId, reference)
    if (current === null) throw new CliError(`No expectation ${reference}.`)
    try {
      const cancelled = expectationFromJson(await this.client.cancelExpectation(current.id, { reason }) as never)
      return { expectation: cancelled, paid: Money.zero(cancelled.amount.asset, cancelled.amount.decimals) }
    } catch (err) {
      throw problemError(err)
    }
  }

  async amendExpectation(tenantId: string, reference: string, reason: string, changes: ExpectationChanges): Promise<{ expectation: Expectation; paid: Money }> {
    void tenantId
    const current = await this.getExpectationByReference(tenantId, reference)
    if (current === null) throw new CliError(`No expectation ${reference}.`)
    const body: Record<string, unknown> = { reason }
    if (changes.amount !== undefined) body.amount = changes.amount.toString()
    if (changes.muxedId !== undefined) body.muxedId = changes.muxedId === null ? null : changes.muxedId.toString()
    if (changes.memo !== undefined) body.memo = changes.memo === null ? null : { type: changes.memo.type, value: String(changes.memo.value) }
    if (changes.payers !== undefined) body.payers = [...changes.payers]
    if (changes.dueAt !== undefined) body.dueAt = changes.dueAt === null ? null : changes.dueAt.toISOString()
    if (changes.expiresAt !== undefined) body.expiresAt = changes.expiresAt === null ? null : changes.expiresAt.toISOString()
    if (changes.metadata !== undefined) body.metadata = { ...changes.metadata }
    try {
      const amended = expectationFromJson(await this.client.amendExpectation(current.id, body as never) as never)
      const allocations = await this.listAllocations(tenantId, amended.id)
      return { expectation: amended, paid: sumAmounts(allocations.map((a) => a.amount), amended.amount) }
    } catch (err) {
      throw problemError(err)
    }
  }

  async listMovements(filter: MovementFilter): Promise<readonly Movement[]> {
    const newest = filter.order === 'newest'
    const query = {
      limit: Math.min(filter.limit, MAX_PAGE),
      ...(filter.afterSeq === undefined ? {} : { after: filter.afterSeq }),
      ...(filter.order === undefined ? {} : { order: newest ? 'asc' : filter.order }),
      ...(filter.disposition === undefined ? {} : { disposition: filter.disposition }),
      ...(filter.account === undefined ? {} : { account: filter.account }),
      ...(filter.asset === undefined ? {} : { asset: filter.asset }),
      ...(filter.direction === undefined ? {} : { direction: filter.direction }),
      ...(filter.amount === undefined ? {} : { amount: filter.amount }),
      ...(filter.minAmount === undefined ? {} : { minAmount: filter.minAmount }),
      ...(filter.maxAmount === undefined ? {} : { maxAmount: filter.maxAmount }),
      ...(filter.decimals === undefined ? {} : { decimals: filter.decimals }),
      ...(filter.txHash === undefined ? {} : { txHash: filter.txHash }),
      ...(filter.counterparty === undefined ? {} : { counterparty: filter.counterparty }),
      ...(filter.kind === undefined ? {} : { kind: filter.kind }),
      ...(filter.memo === undefined ? {} : { memo: filter.memo }),
      ...(filter.from === undefined ? {} : { from: filter.from.toISOString() }),
      ...(filter.to === undefined ? {} : { to: filter.to.toISOString() }),
      ...(filter.fromLedger === undefined ? {} : { fromLedger: filter.fromLedger }),
      ...(filter.toLedger === undefined ? {} : { toLedger: filter.toLedger }),
    }
    const first = await this.client.listMovements(query as never).page()
    const rowsJson = await this.collect(first, newest ? Number.MAX_SAFE_INTEGER : filter.limit, (after) => this.client.listMovements({ ...(query as object), after } as never).page())
    const rows = rowsJson.map((m) => movementFromJson(m as never))
    if (!newest) return rows
    return [...rows].sort((a, b) => b.ledger - a.ledger || b.seq - a.seq).slice(0, filter.limit)
  }

  async getMovement(tenantId: string, id: string): Promise<MovementDetailResult | null> {
    void tenantId
    try {
      const detail = await this.client.getMovement(id) as unknown as MovementDetailResult
      return detail
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { status?: number }).status === 404) return null
      throw problemError(err)
    }
  }

  async listSourceRecords(tenantId: string, movementId: string): Promise<readonly unknown[]> {
    void tenantId
    try {
      return await this.client.getMovementSourceRecords(movementId) as unknown as readonly unknown[]
    } catch (err) {
      throw problemError(err)
    }
  }

  async getException(tenantId: string, id: string): Promise<ExceptionDetailResult | null> {
    void tenantId
    try {
      const detail = await this.client.getException(id) as unknown as { exception: unknown; movement: unknown | null; expectation: unknown | null }
      return {
        exception: exceptionFromJson(detail.exception as never),
        movement: detail.movement == null ? null : movementFromJson(detail.movement as never),
        expectation: detail.expectation == null ? null : expectationFromJson(detail.expectation as never),
      }
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { status?: number }).status === 404) return null
      throw problemError(err)
    }
  }

  async importExpectations(tenantId: string, items: readonly NewExpectation[], dryRun: boolean): Promise<ImportReport> {
    void tenantId
    if (dryRun) {
      let wouldCreate = 0; let skipped = 0; const conflicts: { line: number; reference: string; reason: string }[] = []; const refused: { line: number; error: string }[] = []
      const seen = new Map<string, NewExpectation>()
      for (let i = 0; i < items.length; i++) {
        const input = items[i]!
        const earlier = seen.get(input.reference) ?? (await this.getExpectationByReference(tenantId, input.reference)) ?? null
        if (earlier === null) { seen.set(input.reference, input); wouldCreate++; continue }
        const same = earlier.account === input.account && (earlier.direction ?? 'credit') === (input.direction ?? 'credit') && earlier.amount.toString() === input.amount.toString() && earlier.amount.asset === input.amount.asset
        if (same) skipped++
        else conflicts.push({ line: i + 1, reference: input.reference, reason: 'differs from the recorded expectation; the recorded expectation is unchanged' })
      }
      return { dryRun: true, created: 0, wouldCreate, skipped, conflicts, refused }
    }
    let created = 0; let skipped = 0; const conflicts: { line: number; reference: string; reason: string }[] = []; const refused: { line: number; error: string }[] = []
    const res = await this.client.batchCreateExpectations(items.map((i) => this.toCreateBody(i))) as unknown as { data: { index: number; reference: string | null; status: string; problem?: { code: string; detail: string } }[] }
    for (const row of res.data ?? []) {
      const line = row.index + 1
      if (row.status === 'created') created++
      else if (row.status === 'unchanged') skipped++
      else if (row.status === 'conflict') conflicts.push({ line, reference: row.reference ?? '', reason: 'differs from the recorded expectation; the recorded expectation is unchanged' })
      else refused.push({ line, error: row.problem?.detail ?? row.status })
    }
    return { dryRun: false, created, wouldCreate: created, skipped, conflicts, refused }
  }

  async listExceptions(filter: ExceptionFilter): Promise<readonly ExceptionRecord[]> {
    const query = {
      limit: Math.min(filter.limit, MAX_PAGE),
      ...(filter.afterSeq === undefined ? {} : { after: filter.afterSeq }),
      ...(filter.status === undefined || filter.status === 'all'
        ? {}
        : { status: filter.status as 'open' | 'resolved' | 'dismissed' }),
      ...(filter.code === undefined ? {} : { code: filter.code }),
    }
    const first = await this.client.listExceptions(query).page()
    const rows = await this.collect(first, filter.limit, (after) => this.client.listExceptions({ ...query, after }).page())
    return rows.map((e) => exceptionFromJson(e))
  }

  async resolveException(tenantId: string, exceptionId: string, decision: ExceptionDecision): Promise<ResolutionReport> {
    void tenantId
    try {
      const report = await this.client.resolveException(exceptionId, decision as never)
      return resolutionFromJson(report as never)
    } catch (err) {
      throw problemError(err)
    }
  }

  async resolveExceptions(tenantId: string, decisions: readonly { exceptionId: string; decision: ExceptionDecision }[], mode: 'atomic' | 'row'): Promise<BatchReport> {
    void tenantId
    try {
      const report = await this.client.resolveExceptions({
        mode,
        decisions: decisions.map((d) => ({ exceptionId: d.exceptionId, decision: d.decision })),
      })
      const r = report as {
        applied: number
        errors: number
        results: readonly { index: number; exceptionId: string; result?: unknown; error?: { code: string; detail: string } }[]
      }
      return {
        applied: r.applied,
        errors: r.errors,
        results: r.results.map((row) => ({
          index: row.index,
          exceptionId: row.exceptionId,
          ...(row.result === undefined || row.result === null ? {} : { result: resolutionFromJson(row.result as never) }),
          ...(row.error === undefined || row.error === null ? {} : { error: row.error }),
        })),
      }
    } catch (err) {
      throw problemError(err)
    }
  }

  async journalCsv(filter: JournalFilter): Promise<string> {
    return this.client.exportJournal({
      ...(filter.from === undefined ? {} : { from: filter.from.toISOString() }),
      ...(filter.to === undefined ? {} : { to: filter.to.toISOString() }),
      ...(filter.entityId === undefined ? {} : { entityId: filter.entityId }),
      ...(filter.dimensions === undefined ? {} : { dimension: filter.dimensions }),
    })
  }

  async close(): Promise<void> {
    // The client holds no connection.
  }
}

function resolutionFromJson(j: {
  movement?: unknown | null
  allocations?: readonly unknown[]
  closed?: readonly unknown[]
  opened?: unknown | null
  journalEntry?: unknown | null
  alreadyApplied?: boolean
}): ResolutionReport {
  return {
    movement: j.movement == null ? null : movementFromJson(j.movement as never),
    allocations: (j.allocations ?? []).map((a) => allocationFromJson(a as never)),
    closed: (j.closed ?? []).map((x) => exceptionFromJson(x as never)),
    opened: j.opened == null ? null : exceptionFromJson(j.opened as never),
    journalEntry: j.journalEntry == null ? null : journalEntryFromJson(j.journalEntry as never),
    alreadyApplied: j.alreadyApplied ?? false,
  }
}

/** Open the store, or build the API client, and close it afterwards. */
export async function withBackend<T>(args: Args, io: Io, fn: (backend: Backend) => Promise<T>): Promise<T> {
  const mode = remote(args, io)
  if (mode === undefined) {
    const opened = await openStore(database(args, io), io, { create: false }, args)
    try {
      await assertCurrent(opened)
      return await fn(new LocalBackend(opened.store))
    } finally {
      await opened.store.close()
    }
  }
  const backend = new ApiBackend(mode)
  try {
    return await fn(backend)
  } finally {
    await backend.close()
  }
}

