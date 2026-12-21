/**
 * Accounting reports (issues #56 and #57).
 *
 * All amounts are computed with exact bigint arithmetic, so they are correct
 * on every store — including SQLite, where `journal_lines.amount` is TEXT and
 * SQL SUM cannot add it up exactly.
 *
 * ## Trial balance (issue #56)
 *
 * `trialBalance({ store, tenantId, asOf?, knownAt? })` returns, per account and asset:
 *   - total debits
 *   - total credits
 *   - net balance (debits − credits, as a signed bigint)
 * plus an overall check that every asset balances across all accounts.
 *
 * ## Account ledger (issue #56)
 *
 * `accountLedger({ store, tenantId, account, asset, from?, to?, knownAt? })` returns:
 *   - an opening balance (net before `from`)
 *   - each line within the range, with its entry, movement id and tx hash
 *   - a running balance after each line
 *
 * ## Balance sheet (issue #57)
 *
 * `balanceSheet({ store, tenantId, asOf?, knownAt?, kindMap? })` groups accounts by
 * kind (asset, liability, equity) and adds a "current earnings" computed line
 * (income − expenses) so the sheet balances. One column per asset — no cross-
 * asset arithmetic, as nostro has no exchange rates.
 *
 * ## Income statement (issue #57)
 *
 * `incomeStatement({ store, tenantId, from?, to?, knownAt?, kindMap? })` groups income
 * and expense accounts. One column per asset.
 *
 * ## Report changes (issue #219)
 *
 * `reportChanges({ store, tenantId, asOf, knownAt, knownAtBefore })` lists the
 * entries posted after `knownAtBefore` and at or before `knownAt`, i.e. the
 * entries that explain the difference between two snapshots of the same report.
 *
 * ## Consolidation (issue #218)
 *
 * With `consolidated: true`, the trial balance and balance sheet remove the
 * `due_from` (Dr) and `due_to` (Cr) amounts that match, entity against
 * entity, and report what was removed per account and asset. Money one entity
 * of the group owes another is not an asset or a liability of the group, so
 * eliminating both sides leaves the sheet balanced. A due amount with no
 * matching other side stays visible. Consolidation cannot be combined with an
 * entity filter; `intercompany.ts` shows the pair-by-pair detail.
 *
 * ## Units, issuers and classification (issue #210)
 *
 * Library results keep `bigint` amounts with their `decimals`. The `*Json`
 * functions here give the wire shape the CLI and the HTTP API share: every
 * amount an exact decimal string with the asset's full precision, every asset
 * its full id (`USDC:GA5Z…`), so two issuers of one code never merge.
 *
 * The balance sheet and the income statement refuse a code they cannot
 * classify: `UnclassifiedAccountError` lists every such code. Pass
 * `kindMap` (the CLI's `--kinds <file.json>`, the server's `accountKinds`).
 *
 * ## Date semantics
 *
 * All reports work by `effectiveAt`. `correction` entries take the original
 * entry's effective date, so a report as of 31 October can change if a
 * correction is later posted with that original date. This is consistent with
 * standard accrual-basis accounting.
 *
 * Adding `knownAt` limits further: only entries whose `postedAt` is at or
 * before `knownAt` are considered. That lets you reproduce the report exactly
 * as it was first seen.
 */
import type { JournalEntry, LineRole } from '../model/index.js'
import { ValidationError } from '../model/index.js'
import type { AssetId } from '../money/index.js'
import { Money, STROOP_DECIMALS } from '../money/index.js'
import type { Store } from '../store/index.js'
import type { AccountKind, AccountKindMap, ChartOfAccounts } from './chart.js'
import { DEFAULT_CHART, kindFromPrefix } from './chart.js'

/** An exact decimal string of a raw amount, with the asset's full precision. */
export function decimalString(raw: bigint, decimals: number): string {
  return Money.fromRaw(raw, 'native' as AssetId, decimals).toString()
}

/**
 * A report met account codes it cannot place on the balance sheet or the
 * income statement: no standard prefix (`assets:`, `liabilities:`, `equity:`,
 * `income:`, `expenses:`) and no entry in the kind map. Every such code is
 * listed, so one kinds file can fix them all.
 */
export class UnclassifiedAccountError extends Error {
  readonly codes: readonly string[]
  constructor(codes: readonly string[]) {
    const sorted = [...new Set(codes)].sort()
    super(
      `${sorted.length === 1 ? 'Account code' : 'Account codes'} ${sorted.map((c) => JSON.stringify(c)).join(', ')} ` +
        'cannot be classified: no standard prefix (assets:, liabilities:, equity:, income:, expenses:) and no kind given. ' +
        'Give each one a kind (asset, liability, equity, income or expense) in a kinds file: ' +
        '`nostro report --kinds <file.json>`, `nostro serve --kinds <file.json>` or `createServer({ accountKinds })`.',
    )
    this.name = 'UnclassifiedAccountError'
    this.codes = Object.freeze(sorted)
  }
}

/** The kind of every code, or `UnclassifiedAccountError` listing each one that has none. */
export function classifyAccounts(codes: Iterable<string>, kindMap: AccountKindMap = {}): ReadonlyMap<string, AccountKind> {
  const kinds = new Map<string, AccountKind>()
  const missing: string[] = []
  for (const code of codes) {
    if (kinds.has(code)) continue
    const kind = Object.prototype.hasOwnProperty.call(kindMap, code) ? kindMap[code]! : kindFromPrefix(code)
    if (kind === null) missing.push(code)
    else kinds.set(code, kind)
  }
  if (missing.length > 0) throw new UnclassifiedAccountError(missing)
  return kinds
}

const ACCOUNT_KINDS: readonly AccountKind[] = ['asset', 'liability', 'equity', 'income', 'expense']

/**
 * Check a kinds file's content: `{"<account code>": "asset" | "liability" |
 * "equity" | "income" | "expense"}`.
 */
export function validateAccountKinds(input: unknown): AccountKindMap {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('kinds', 'must be an object mapping account codes to kinds, e.g. {"2100-unapplied": "liability"}')
  }
  const out: Record<string, AccountKind> = {}
  for (const [code, kind] of Object.entries(input as Record<string, unknown>)) {
    if (code.trim() === '') throw new ValidationError('kinds', 'an account code cannot be empty')
    if (typeof kind !== 'string' || !(ACCOUNT_KINDS as readonly string[]).includes(kind)) {
      throw new ValidationError(`kinds.${code}`, `must be one of ${ACCOUNT_KINDS.join(', ')}`)
    }
    out[code] = kind as AccountKind
  }
  return Object.freeze(out)
}

/**
 * Refuse the combination the issue names: a consolidated report is by
 * definition the whole group, so an entity filter cannot apply to it.
 */
export function assertNotEntityScoped(entityId: string | undefined, consolidated: boolean | undefined): void {
  if (entityId !== undefined && consolidated === true) {
    throw new ValidationError('consolidated', 'a consolidated report covers the whole group; it cannot be filtered to one entity.')
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PAGE = 500

/** Scan every journal entry for a tenant, paged; shared by the reports and the intercompany pairing. */
export async function* scanEntries(
  store: Store,
  tenantId: string,
  effectiveBefore?: Date,
  entityId?: string,
  postedBefore?: Date,
): AsyncGenerator<JournalEntry> {
  let afterSeq: number | undefined
  for (;;) {
    const page = await store.listJournalEntries({
      tenantId,
      ...(entityId === undefined ? {} : { entityId }),
      limit: PAGE,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(effectiveBefore !== undefined ? { effectiveBefore } : {}),
      ...(postedBefore !== undefined ? { postedBefore } : {}),
    })
    for (const e of page) yield e
    if (page.length < PAGE) break
    afterSeq = page[page.length - 1]!.seq
  }
}

/** Signed raw unit balance of a line: debit = positive, credit = negative. */
const signedRaw = (side: 'debit' | 'credit', raw: bigint): bigint => (side === 'debit' ? raw : -raw)

const linesFor = (entry: JournalEntry, entityId?: string) =>
  entityId === undefined ? entry.lines : entry.lines.filter((line) => line.entityId === entityId)

// ---------------------------------------------------------------------------
// Trial balance (issue #56)
// ---------------------------------------------------------------------------

export interface TrialBalanceLine {
  /** Account code. */
  readonly account: string
  /** Dimension value when trialBalance is called with `by` (issue #217). */
  readonly dimension?: string | null
  /** Asset id (e.g. "native", "USDC:GA5Z…"). */
  readonly asset: string
  readonly decimals: number
  /** Sum of all debit amounts (always ≥ 0). */
  readonly totalDebits: bigint
  /** Sum of all credit amounts (always ≥ 0). */
  readonly totalCredits: bigint
  /** Net balance = totalDebits − totalCredits. Positive = debit balance. */
  readonly netBalance: bigint
}

export interface TrialBalanceReport {
  readonly lines: readonly TrialBalanceLine[]
  /**
   * Whether the trial balance balances: per asset, the sum of all net balances
   * must be zero (every debit has a corresponding credit). `true` = balanced.
   */
  readonly balanced: boolean
  /** The asset-level totals used in the balance check. */
  readonly assetTotals: readonly { readonly asset: string; readonly net: bigint; readonly decimals: number }[]
  /** Whether matching intercompany amounts were removed (issue #218). */
  readonly consolidated: boolean
  /** Intercompany amounts removed by consolidation; empty unless `consolidated`. */
  readonly eliminations: readonly ConsolidationElimination[]
}

export interface TrialBalanceOptions {
  readonly store: Store
  readonly tenantId: string
  readonly entityId?: string
  /**
   * Balance as of this instant (exclusive upper bound on effectiveAt).
   * Omit for a balance that includes everything posted so far.
   */
  readonly asOf?: Date
  /** Split each account by this stored dimension key (issue #217). */
  readonly by?: string
  /**
   * Reproduce the report as it was known at this instant. Only journal
   * entries posted at or before this time are included, regardless of their
   * effective date. When combined with `asOf`, both filters apply.
   */
  readonly knownAt?: Date
  /**
   * Remove matching `due_from`/`due_to` amounts between entities of the
   * tenant (issue #218). Cannot be combined with `entityId`.
   */
  readonly consolidated?: boolean
}

/** One intercompany amount removed from a consolidated report (issue #218). */
export interface ConsolidationElimination {
  readonly account: string
  readonly asset: string
  readonly role: Extract<LineRole, 'due_from' | 'due_to'>
  readonly decimals: number
  /** Raw amount removed from this account's balance. */
  readonly removed: bigint
}

/**
 * The wire shape of one elimination: an exact decimal string with the asset's
 * full precision. The CLI, the HTTP API and the client all agree on it.
 */
export const eliminationJson = (e: ConsolidationElimination): { account: string; asset: string; role: 'due_from' | 'due_to'; removed: string } =>
  ({ account: e.account, asset: e.asset, role: e.role, removed: decimalString(e.removed, e.decimals) })


export async function trialBalance(options: TrialBalanceOptions): Promise<TrialBalanceReport> {
  const { store, tenantId, asOf, entityId, consolidated, by } = options
  assertNotEntityScoped(entityId, consolidated)
  if (by !== undefined && consolidated === true) {
    throw new ValidationError('by', 'a consolidated report cannot also be split by a dimension.')
  }
  const postedBefore = options.knownAt !== undefined ? new Date(options.knownAt.getTime() + 1) : undefined

  // key: `account\0asset/decimals\0dimension`
  interface Slot {
    totalDebits: bigint
    totalCredits: bigint
    account: string
    asset: string
    decimals: number
    dimension: string | null
  }
  const slots = new Map<string, Slot>()
  /** Net signed raw amount per due role and asset, debit-positive (issue #218). */
  const dueRoleNet = new Map<string, bigint>()
  /** Net signed raw amount per (account, asset, due role), for elimination (issue #218). */
  const dueSlotNet = new Map<string, { net: bigint; decimals: number; account: string; asset: string; role: 'due_from' | 'due_to' }>()
  const DUE_ROLES: readonly ('due_from' | 'due_to')[] = ['due_from', 'due_to']

  for await (const entry of scanEntries(store, tenantId, asOf, entityId, postedBefore)) {
    for (const line of linesFor(entry, entityId)) {
      const dimension = by === undefined ? null : (line.dimensions?.[by] ?? null)
      const key = `${line.account}\0${line.amount.asset}/${line.amount.decimals}\0${dimension ?? ''}`
      let slot = slots.get(key)
      if (slot === undefined) {
        slot = {
          totalDebits: 0n,
          totalCredits: 0n,
          account: line.account,
          asset: line.amount.asset,
          decimals: line.amount.decimals,
          dimension,
        }
        slots.set(key, slot)
      }
      if (line.side === 'debit') slot.totalDebits += line.amount.raw
      else slot.totalCredits += line.amount.raw
      if ((DUE_ROLES as readonly string[]).includes(line.role)) {
        const role = line.role as 'due_from' | 'due_to'
        const signed = line.side === 'debit' ? line.amount.raw : -line.amount.raw
        const roleKey = `${role}\0${line.amount.asset}`
        dueRoleNet.set(roleKey, (dueRoleNet.get(roleKey) ?? 0n) + signed)
        const slotKey = `${line.account}\0${line.amount.asset}\0${role}`
        const dueSlot = dueSlotNet.get(slotKey) ?? {
          net: 0n,
          decimals: line.amount.decimals,
          account: line.account,
          asset: line.amount.asset,
          role,
        }
        dueSlot.net += signed
        dueSlotNet.set(slotKey, dueSlot)
      }
    }
  }

  const eliminations: ConsolidationElimination[] = []
  if (consolidated === true) {
    const assets = [...new Set([...dueRoleNet.keys()].map((key) => key.slice(key.indexOf('\0') + 1)))].sort()
    for (const asset of assets) {
      const dueFrom = dueRoleNet.get(`due_from\0${asset}`) ?? 0n
      const dueTo = -(dueRoleNet.get(`due_to\0${asset}`) ?? 0n)
      // Only the portion both sides state is eliminated; the rest stays visible.
      const matched = dueFrom < dueTo ? dueFrom : dueTo
      if (matched <= 0n) continue
      for (const role of DUE_ROLES) {
        // Each side gives up the same matched total, so the books stay balanced.
        let budget = matched
        const claim = [...dueSlotNet.values()]
          .filter((s) => s.role === role && s.asset === asset)
          .sort((a, b) => a.account.localeCompare(b.account))
        for (const dueSlot of claim) {
          if (budget === 0n) break
          // due_from claims are debit-normal, due_to claims credit-normal.
          const magnitude = dueSlot.net < 0n && role === 'due_from'
            ? 0n
            : dueSlot.net > 0n && role === 'due_to'
              ? 0n
              : dueSlot.net < 0n
                ? -dueSlot.net
                : dueSlot.net
          const removable = magnitude < budget ? magnitude : budget
          if (removable === 0n) continue
          const slot = slots.get(`${dueSlot.account}\0${asset}/${dueSlot.decimals}\0`)
          if (slot === undefined) continue
          if (role === 'due_from') slot.totalDebits -= removable
          else slot.totalCredits -= removable
          budget -= removable
          eliminations.push({ account: dueSlot.account, asset, role, decimals: dueSlot.decimals, removed: removable })
        }
      }
    }
  }

  const lines: TrialBalanceLine[] = []
  const assetNetMap = new Map<string, { net: bigint; decimals: number }>()

  for (const slot of slots.values()) {
    const netBalance = slot.totalDebits - slot.totalCredits
    lines.push({
      account: slot.account,
      ...(by === undefined ? {} : { dimension: slot.dimension }),
      asset: slot.asset,
      decimals: slot.decimals,
      totalDebits: slot.totalDebits,
      totalCredits: slot.totalCredits,
      netBalance,
    })
    const total = assetNetMap.get(slot.asset)
    if (total === undefined) assetNetMap.set(slot.asset, { net: netBalance, decimals: slot.decimals })
    else total.net += netBalance
  }

  lines.sort(
    (a, b) =>
      a.account.localeCompare(b.account) ||
      a.asset.localeCompare(b.asset) ||
      (a.dimension ?? '').localeCompare(b.dimension ?? ''),
  )

  const assetTotals = [...assetNetMap.entries()]
    .map(([asset, { net, decimals }]) => ({ asset, net, decimals }))
    .sort((a, b) => a.asset.localeCompare(b.asset))

  const balanced = assetTotals.every((t) => t.net === 0n)
  return { lines, balanced, assetTotals, consolidated: consolidated === true, eliminations }
}

// ---------------------------------------------------------------------------
// Account ledger (issue #56)
// ---------------------------------------------------------------------------

export interface LedgerEntryLine {
  readonly entryId: string
  readonly seq: number
  readonly kind: string
  readonly effectiveAt: Date
  readonly postedAt: Date
  readonly description: string
  readonly side: 'debit' | 'credit'
  readonly amount: Money
  readonly movementId: string | null
  readonly txHash: string | null
  /** Running balance after this line (debit-positive). */
  readonly runningBalance: bigint
}

export interface AccountLedgerReport {
  readonly account: string
  readonly asset: string
  /** The asset's decimals: from its lines, else Stellar's 7. */
  readonly decimals: number
  /** Opening balance (debit-positive) before `from`. */
  readonly openingBalance: bigint
  readonly lines: readonly LedgerEntryLine[]
  /** Closing balance after the last line. */
  readonly closingBalance: bigint
}

export interface AccountLedgerOptions {
  readonly store: Store
  readonly tenantId: string
  readonly entityId?: string
  readonly account: string
  /** The full asset id to report on (e.g. "native" or "USDC:GA5Z…"). */
  readonly asset: string
  /** Start of the range (inclusive). Opening balance is computed before this. */
  readonly from?: Date
  /** End of the range (exclusive). */
  readonly to?: Date
  /**
   * Reproduce the ledger as it was known at this instant. Only journal
   * entries posted at or before this time are included.
   */
  readonly knownAt?: Date
}

/** Every entry with a line on `account`, read from the store by account, paged. */
async function* entriesOnAccount(
  store: Store,
  tenantId: string,
  account: string,
  range: { readonly effectiveFrom?: Date; readonly effectiveBefore?: Date; readonly postedBefore?: Date; readonly entityId?: string },
): AsyncGenerator<JournalEntry> {
  let afterSeq: number | undefined
  for (;;) {
    const page = await store.listJournalEntries({
      tenantId,
      account,
      limit: PAGE,
      ...(range.entityId === undefined ? {} : { entityId: range.entityId }),
      ...(range.effectiveFrom === undefined ? {} : { effectiveFrom: range.effectiveFrom }),
      ...(range.effectiveBefore === undefined ? {} : { effectiveBefore: range.effectiveBefore }),
      ...(range.postedBefore === undefined ? {} : { postedBefore: range.postedBefore }),
      ...(afterSeq === undefined ? {} : { afterSeq }),
    })
    for (const e of page) yield e
    if (page.length < PAGE) return
    afterSeq = page[page.length - 1]!.seq
  }
}

export async function accountLedger(options: AccountLedgerOptions): Promise<AccountLedgerReport> {
  const { store, tenantId, entityId, account, asset } = options
  const postedBefore = options.knownAt !== undefined ? new Date(options.knownAt.getTime() + 1) : undefined
  const scope = {
    ...(entityId === undefined ? {} : { entityId }),
    ...(postedBefore === undefined ? {} : { postedBefore }),
  }
  let decimals: number | null = null

  // --- Opening balance: sum everything before `from` ---
  let openingBalance = 0n
  if (options.from !== undefined) {
    for await (const entry of entriesOnAccount(store, tenantId, account, { ...scope, effectiveBefore: options.from })) {
      for (const line of linesFor(entry, entityId)) {
        if (line.account !== account || line.amount.asset !== asset) continue
        decimals ??= line.amount.decimals
        openingBalance += signedRaw(line.side, line.amount.raw)
      }
    }
  }

  // --- Lines within the range ---
  const found: { entry: JournalEntry; line: JournalEntry['lines'][number] }[] = []
  const range = {
    ...scope,
    ...(options.from === undefined ? {} : { effectiveFrom: options.from }),
    ...(options.to === undefined ? {} : { effectiveBefore: options.to }),
  }
  for await (const entry of entriesOnAccount(store, tenantId, account, range)) {
    for (const line of linesFor(entry, entityId)) {
      if (line.account !== account || line.amount.asset !== asset) continue
      found.push({ entry, line })
    }
  }

  // --- Transaction hashes: the movements, read in batches ---
  const txHashes = new Map<string, string | null>()
  const movementIds = [...new Set(found.map((f) => f.entry.movementId).filter((id): id is string => id !== null))]
  for (let i = 0; i < movementIds.length; i += PAGE) {
    const ids = movementIds.slice(i, i + PAGE)
    for (const m of await store.listMovements({ tenantId, ids, limit: ids.length })) txHashes.set(m.id, m.txHash ?? null)
  }

  const ledgerLines: LedgerEntryLine[] = []
  let runningBalance = openingBalance
  for (const { entry, line } of found) {
    decimals ??= line.amount.decimals
    runningBalance += signedRaw(line.side, line.amount.raw)
    ledgerLines.push({
      entryId: entry.id,
      seq: entry.seq,
      kind: entry.kind,
      effectiveAt: entry.effectiveAt,
      postedAt: entry.postedAt,
      description: entry.description,
      side: line.side,
      amount: line.amount,
      movementId: entry.movementId,
      txHash: entry.movementId === null ? null : (txHashes.get(entry.movementId) ?? null),
      runningBalance,
    })
  }

  return { account, asset, decimals: decimals ?? STROOP_DECIMALS, openingBalance, lines: ledgerLines, closingBalance: runningBalance }
}

// ---------------------------------------------------------------------------
// Balance sheet (issue #57)
// ---------------------------------------------------------------------------

export interface BalanceSheetSection {
  readonly kind: AccountKind
  /** Per account, per asset: net balance (debit-positive). */
  readonly accounts: readonly { readonly account: string; readonly asset: string; readonly balance: bigint; readonly decimals: number }[]
}

/** One receivable or payable balance, shown apart from the sections (issue #210). */
export interface PaymentsAppliedLine {
  readonly account: string
  readonly role: 'receivable' | 'payable'
  /** Where the line counts in the balance check. */
  readonly kind: AccountKind
  readonly asset: string
  readonly balance: bigint
  readonly decimals: number
}

/** The line printed with the "Payments applied" section. */
export const PAYMENTS_APPLIED_NOTE =
  'nostro books the payment side of receivables and payables: a receivable shows the payments received ' +
  'against invoices (a credit balance), a payable the payments made (a debit balance). They are not the ' +
  'amounts still open; the aging report shows those.'

export interface BalanceSheetReport {
  readonly asOf: Date | null
  /** Asset, liability and equity accounts, without the receivable and payable accounts. */
  readonly sections: readonly BalanceSheetSection[]
  /** The chart's receivable and payable accounts, kept apart with `paymentsAppliedNote`. */
  readonly paymentsApplied: readonly PaymentsAppliedLine[]
  readonly paymentsAppliedNote: string
  /**
   * Current earnings per asset (income − expenses, positive = profit).
   * This is a computed line, not from an equity account, since nostro does
   * not close income/expense to equity.
   */
  readonly currentEarnings: readonly { readonly asset: string; readonly amount: bigint; readonly decimals: number }[]
  /**
   * Whether the sheet balances per asset:
   * assets = liabilities + equity + currentEarnings (after sign conventions).
   */
  readonly balanced: boolean
  /** Whether matching intercompany amounts were removed (issue #218). */
  readonly consolidated: boolean
  /** Intercompany amounts removed by consolidation; empty unless `consolidated`. */
  readonly eliminations: readonly ConsolidationElimination[]
}

export interface BalanceSheetOptions {
  readonly store: Store
  readonly tenantId: string
  readonly entityId?: string
  /** Balance as of this instant. Omit for all-time. */
  readonly asOf?: Date
  /**
   * Reproduce the sheet as it was known at this instant. Only journal
   * entries posted at or before this time are included.
   */
  readonly knownAt?: Date
  /**
   * Remove matching `due_from`/`due_to` amounts between entities of the
   * tenant (issue #218). Cannot be combined with `entityId`.
   */
  readonly consolidated?: boolean
  /**
   * Explicit kind map for account codes without a standard prefix.
   * Codes that have a standard prefix (assets:, liabilities:, etc.) do not
   * need an entry here. Any other code is refused with `UnclassifiedAccountError`.
   */
  readonly kindMap?: AccountKindMap
  /** Which codes are the receivable and payable accounts; default: the tenant's stored chart, else the default chart. */
  readonly chart?: Pick<ChartOfAccounts, 'receivable' | 'payable'>
}

export async function balanceSheet(options: BalanceSheetOptions): Promise<BalanceSheetReport> {
  const { store, tenantId, kindMap = {} } = options
  const tb = await trialBalance({
    store,
    tenantId,
    ...(options.entityId === undefined ? {} : { entityId: options.entityId }),
    ...(options.asOf === undefined ? {} : { asOf: options.asOf }),
    ...(options.knownAt === undefined ? {} : { knownAt: options.knownAt }),
    ...(options.consolidated === undefined ? {} : { consolidated: options.consolidated }),
  })

  const kinds = classifyAccounts(tb.lines.map((l) => l.account), kindMap)
  const chart = options.chart ?? (await store.getTenantChart(tenantId))?.chart ?? DEFAULT_CHART
  const paymentRole = (code: string): 'receivable' | 'payable' | null =>
    code === chart.receivable ? 'receivable' : code === chart.payable ? 'payable' : null

  // Group by kind
  interface AccountAssetBalance { account: string; asset: string; balance: bigint; decimals: number }
  const byKind = new Map<AccountKind, AccountAssetBalance[]>()
  const incomeNet = new Map<string, { amount: bigint; decimals: number }>() // asset → net
  const paymentsApplied: PaymentsAppliedLine[] = []

  for (const line of tb.lines) {
    const kind = kinds.get(line.account)!
    const role = paymentRole(line.account)
    if (role !== null && kind !== 'income' && kind !== 'expense') {
      paymentsApplied.push({ account: line.account, role, kind, asset: line.asset, balance: line.netBalance, decimals: line.decimals })
      continue
    }

    if (kind === 'income' || kind === 'expense') {
      // Accumulate for currentEarnings: income credits are positive earnings,
      // expense debits are negative earnings. Use the convention that
      // income accounts normally have credit balances (netBalance < 0 in our
      // debit-positive scheme), so we negate them for the earnings line.
      const existing = incomeNet.get(line.asset)
      // income: credit normal → netBalance = debits - credits, normally negative → earnings += -netBalance
      // expense: debit normal → netBalance = debits - credits, normally positive → earnings += -netBalance
      const earningsContrib = -line.netBalance
      if (existing === undefined) {
        incomeNet.set(line.asset, { amount: earningsContrib, decimals: line.decimals })
      } else {
        existing.amount += earningsContrib
      }
      continue
    }

    if (!byKind.has(kind)) byKind.set(kind, [])
    byKind.get(kind)!.push({ account: line.account, asset: line.asset, balance: line.netBalance, decimals: line.decimals })
  }

  const sections: BalanceSheetSection[] = []
  for (const kind of ['asset', 'liability', 'equity'] as const) {
    sections.push({ kind, accounts: byKind.get(kind) ?? [] })
  }

  const currentEarnings = [...incomeNet.entries()]
    .map(([asset, v]) => ({ asset, amount: v.amount, decimals: v.decimals }))
    .sort((a, b) => a.asset.localeCompare(b.asset))

  // Balance check: total assets = total liabilities + equity + currentEarnings (per asset)
  const assetSums = new Map<string, bigint>()
  const liabEquitySums = new Map<string, bigint>()
  for (const row of paymentsApplied) {
    const sums = row.kind === 'asset' ? assetSums : liabEquitySums
    sums.set(row.asset, (sums.get(row.asset) ?? 0n) + row.balance)
  }
  for (const section of sections) {
    for (const row of section.accounts) {
      if (section.kind === 'asset') {
        assetSums.set(row.asset, (assetSums.get(row.asset) ?? 0n) + row.balance)
      } else {
        // liabilities and equity: credit normal → stored as negative in debit-positive
        liabEquitySums.set(row.asset, (liabEquitySums.get(row.asset) ?? 0n) + row.balance)
      }
    }
  }
  for (const e of currentEarnings) {
    // currentEarnings is credit-normal (positive earnings = more liabilities side)
    // In debit-positive, liabilities have negative net; earnings add to that side
    liabEquitySums.set(e.asset, (liabEquitySums.get(e.asset) ?? 0n) - e.amount)
  }

  const allAssets = new Set([...assetSums.keys(), ...liabEquitySums.keys()])
  let balanced = true
  for (const asset of allAssets) {
    const a = assetSums.get(asset) ?? 0n
    const l = liabEquitySums.get(asset) ?? 0n
    if (a + l !== 0n) { balanced = false; break }
  }

  return {
    asOf: options.asOf ?? null,
    sections,
    paymentsApplied,
    paymentsAppliedNote: PAYMENTS_APPLIED_NOTE,
    currentEarnings,
    balanced,
    consolidated: tb.consolidated,
    eliminations: tb.eliminations,
  }
}

// ---------------------------------------------------------------------------
// Income statement (issue #57)
// ---------------------------------------------------------------------------

export interface IncomeStatementLine {
  readonly account: string
  readonly kind: 'income' | 'expense'
  readonly asset: string
  readonly decimals: number
  /**
   * Net amount for this account in the period.
   * Positive = net income for income accounts; net expense for expense accounts.
   * Both use natural sign (income accounts credit-normal → positive = credits > debits).
   */
  readonly amount: bigint
}

export interface IncomeStatementReport {
  readonly from: Date | null
  readonly to: Date | null
  readonly lines: readonly IncomeStatementLine[]
  /**
   * Net result per asset: income − expenses.
   * Positive = net profit.
   */
  readonly netResult: readonly { readonly asset: string; readonly amount: bigint; readonly decimals: number }[]
}

export interface IncomeStatementOptions {
  readonly store: Store
  readonly tenantId: string
  readonly entityId?: string
  /** Start of period (inclusive). */
  readonly from?: Date
  /** End of period (exclusive). */
  readonly to?: Date
  /**
   * Reproduce the statement as it was known at this instant. Only journal
   * entries posted at or before this time are included.
   */
  readonly knownAt?: Date
  readonly kindMap?: AccountKindMap
}

export async function incomeStatement(options: IncomeStatementOptions): Promise<IncomeStatementReport> {
  const { store, tenantId, kindMap = {} } = options
  const tb = await trialBalance({
    store,
    tenantId,
    ...(options.entityId === undefined ? {} : { entityId: options.entityId }),
    ...(options.to === undefined ? {} : { asOf: options.to }),
    ...(options.knownAt === undefined ? {} : { knownAt: options.knownAt }),
  })

  // For income accounts we also need to subtract anything before `from` to get
  // just the period. We do this by computing a "before" trial balance and diffing.
  let tbBefore: TrialBalanceReport | null = null
  if (options.from !== undefined) {
    tbBefore = await trialBalance({
      store,
      tenantId,
      ...(options.entityId === undefined ? {} : { entityId: options.entityId }),
      asOf: options.from,
      ...(options.knownAt === undefined ? {} : { knownAt: options.knownAt }),
    })
  }

  const beforeMap = new Map<string, bigint>()
  if (tbBefore !== null) {
    for (const line of tbBefore.lines) {
      beforeMap.set(`${line.account}\0${line.asset}`, line.netBalance)
    }
  }

  const statLines: IncomeStatementLine[] = []
  const netResultMap = new Map<string, { amount: bigint; decimals: number }>()

  const kinds = classifyAccounts([...tb.lines, ...(tbBefore?.lines ?? [])].map((l) => l.account), kindMap)
  for (const line of tb.lines) {
    const kind = kinds.get(line.account)!
    if (kind !== 'income' && kind !== 'expense') continue

    const beforeNet = beforeMap.get(`${line.account}\0${line.asset}`) ?? 0n
    const periodNet = line.netBalance - beforeNet

    // For income: credit-normal, so positive amount = -periodNet (credits > debits)
    // For expense: debit-normal, so positive amount = periodNet
    const amount = kind === 'income' ? -periodNet : periodNet

    statLines.push({ account: line.account, kind, asset: line.asset, decimals: line.decimals, amount })

    // Net result: income contributes positively, expense negatively
    const contribution = kind === 'income' ? amount : -amount
    const existing = netResultMap.get(line.asset)
    if (existing === undefined) netResultMap.set(line.asset, { amount: contribution, decimals: line.decimals })
    else existing.amount += contribution
  }

  statLines.sort((a, b) => a.kind.localeCompare(b.kind) || a.account.localeCompare(b.account) || a.asset.localeCompare(b.asset))

  const netResult = [...netResultMap.entries()]
    .map(([asset, v]) => ({ asset, amount: v.amount, decimals: v.decimals }))
    .sort((a, b) => a.asset.localeCompare(b.asset))

  return { from: options.from ?? null, to: options.to ?? null, lines: statLines, netResult }
}

// ---------------------------------------------------------------------------
// Report changes (issue #219)
// ---------------------------------------------------------------------------

/**
 * One entry that caused the report to change between two `knownAt` snapshots.
 * The `accountEffects` map shows the net debit/credit impact per
 * `account\0asset` key — positive means a net debit was added, negative a
 * net credit.
 */
export interface ReportChangeEntry {
  readonly id: string
  readonly seq: number
  readonly kind: string
  readonly postedAt: Date
  readonly effectiveAt: Date
  readonly description: string
  readonly movementId: string | null
  /** Net per-account effect (account + '\0' + asset → signed bigint, debit-positive). */
  readonly accountEffects: Readonly<Record<string, bigint>>
  /** The same effects as a list, each with its asset's decimals. */
  readonly effects: readonly { readonly account: string; readonly asset: string; readonly decimals: number; readonly amount: bigint }[]
}

export interface ReportChangesReport {
  /** The earlier snapshot boundary (entries with postedAt > knownAtBefore). */
  readonly knownAtBefore: Date | null
  /** The later snapshot boundary (entries with postedAt ≤ knownAt). */
  readonly knownAt: Date
  /** Entries effective within `asOf` that were posted between the two snapshots. */
  readonly entries: readonly ReportChangeEntry[]
}

export interface ReportChangesOptions {
  readonly store: Store
  readonly tenantId: string
  readonly entityId?: string
  /**
   * The effective-date ceiling for the report being compared (inclusive upper
   * bound on effectiveAt). Pass the same value as `asOf` for the report you
   * want to explain. Omit to include all effective dates.
   */
  readonly asOf?: Date
  /**
   * The later knowledge boundary: entries posted at or before this instant
   * are included. Required.
   */
  readonly knownAt: Date
  /**
   * The earlier knowledge boundary: only entries posted after this instant
   * are returned. Omit to return every entry up to `knownAt`.
   */
  readonly knownAtBefore?: Date
}

export async function reportChanges(options: ReportChangesOptions): Promise<ReportChangesReport> {
  const { store, tenantId, entityId } = options
  const postedBefore = new Date(options.knownAt.getTime() + 1)

  const changeEntries: ReportChangeEntry[] = []
  let afterSeq: number | undefined
  for (;;) {
    const page = await store.listJournalEntries({
      tenantId,
      ...(entityId === undefined ? {} : { entityId }),
      limit: PAGE,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(options.asOf !== undefined ? { effectiveBefore: options.asOf } : {}),
      postedBefore,
    })
    for (const entry of page) {
      // Skip entries that were already in the earlier snapshot
      if (options.knownAtBefore !== undefined && entry.postedAt.getTime() <= options.knownAtBefore.getTime()) continue

      const accountEffects: Record<string, bigint> = {}
      const effects = new Map<string, { account: string; asset: string; decimals: number; amount: bigint }>()
      for (const line of entityId === undefined ? entry.lines : entry.lines.filter((l) => l.entityId === entityId)) {
        const key = `${line.account}\0${line.amount.asset}`
        const signed = signedRaw(line.side, line.amount.raw)
        accountEffects[key] = (accountEffects[key] ?? 0n) + signed
        const effect = effects.get(key)
        if (effect === undefined) effects.set(key, { account: line.account, asset: line.amount.asset, decimals: line.amount.decimals, amount: signed })
        else effect.amount += signed
      }

      changeEntries.push({
        id: entry.id,
        seq: entry.seq,
        kind: entry.kind,
        postedAt: entry.postedAt,
        effectiveAt: entry.effectiveAt,
        description: entry.description,
        movementId: entry.movementId,
        accountEffects: Object.freeze(accountEffects),
        effects: Object.freeze([...effects.values()].map((e) => Object.freeze(e))),
      })
    }
    if (page.length < PAGE) break
    afterSeq = page[page.length - 1]!.seq
  }

  changeEntries.sort((a, b) => a.seq - b.seq)

  return {
    knownAtBefore: options.knownAtBefore ?? null,
    knownAt: options.knownAt,
    entries: Object.freeze(changeEntries),
  }
}

// ---------------------------------------------------------------------------
// Wire shapes (issue #210): shared by the CLI's --json and the HTTP API
// ---------------------------------------------------------------------------

/** Trial balance JSON: every amount a decimal string with the asset's full precision. */
export function trialBalanceJson(report: TrialBalanceReport, options: { readonly by?: string } = {}) {
  return {
    balanced: report.balanced,
    consolidated: report.consolidated,
    eliminations: report.eliminations.map(eliminationJson),
    assetTotals: report.assetTotals.map((t) => ({ asset: t.asset, net: decimalString(t.net, t.decimals) })),
    lines: report.lines.map((l) => ({
      account: l.account,
      ...(options.by === undefined ? {} : { dimension: l.dimension ?? '' }),
      asset: l.asset,
      totalDebits: decimalString(l.totalDebits, l.decimals),
      totalCredits: decimalString(l.totalCredits, l.decimals),
      netBalance: decimalString(l.netBalance, l.decimals),
    })),
  }
}

/** Account ledger JSON, with each line's transaction hash. */
export function accountLedgerJson(ledger: AccountLedgerReport) {
  return {
    account: ledger.account,
    asset: ledger.asset,
    openingBalance: decimalString(ledger.openingBalance, ledger.decimals),
    closingBalance: decimalString(ledger.closingBalance, ledger.decimals),
    lines: ledger.lines.map((l) => ({
      entryId: l.entryId,
      seq: l.seq,
      kind: l.kind,
      effectiveAt: l.effectiveAt.toISOString(),
      postedAt: l.postedAt.toISOString(),
      description: l.description,
      side: l.side,
      amount: l.amount.toString(),
      asset: l.amount.asset,
      movementId: l.movementId,
      txHash: l.txHash,
      runningBalance: decimalString(l.runningBalance, l.amount.decimals),
    })),
  }
}

/** Balance sheet JSON, with the "Payments applied" section and its note. */
export function balanceSheetJson(bs: BalanceSheetReport) {
  return {
    asOf: bs.asOf?.toISOString() ?? null,
    balanced: bs.balanced,
    consolidated: bs.consolidated,
    eliminations: bs.eliminations.map(eliminationJson),
    currentEarnings: bs.currentEarnings.map((e) => ({ asset: e.asset, amount: decimalString(e.amount, e.decimals) })),
    sections: bs.sections.map((s) => ({
      kind: s.kind,
      accounts: s.accounts.map((a) => ({ account: a.account, asset: a.asset, balance: decimalString(a.balance, a.decimals) })),
    })),
    paymentsApplied: {
      note: bs.paymentsAppliedNote,
      accounts: bs.paymentsApplied.map((a) => ({ account: a.account, role: a.role, kind: a.kind, asset: a.asset, balance: decimalString(a.balance, a.decimals) })),
    },
  }
}

/** Income statement JSON. */
export function incomeStatementJson(stmt: IncomeStatementReport) {
  return {
    from: stmt.from?.toISOString() ?? null,
    to: stmt.to?.toISOString() ?? null,
    netResult: stmt.netResult.map((r) => ({ asset: r.asset, amount: decimalString(r.amount, r.decimals) })),
    lines: stmt.lines.map((l) => ({ account: l.account, kind: l.kind, asset: l.asset, amount: decimalString(l.amount, l.decimals) })),
  }
}

/** Report changes JSON: `accountEffects` keyed `account\u0000asset`, plus the same as a list. */
export function reportChangesJson(result: ReportChangesReport) {
  return {
    knownAtBefore: result.knownAtBefore?.toISOString() ?? null,
    knownAt: result.knownAt.toISOString(),
    entries: result.entries.map((e) => ({
      id: e.id,
      seq: e.seq,
      kind: e.kind,
      postedAt: e.postedAt.toISOString(),
      effectiveAt: e.effectiveAt.toISOString(),
      description: e.description,
      movementId: e.movementId,
      accountEffects: Object.fromEntries(e.effects.map((x) => [`${x.account}\0${x.asset}`, decimalString(x.amount, x.decimals)])),
      effects: e.effects.map((x) => ({ account: x.account, asset: x.asset, amount: decimalString(x.amount, x.decimals) })),
    })),
  }
}
