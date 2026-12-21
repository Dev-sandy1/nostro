/**
 * The chart of accounts: which account code each journal role posts to.
 *
 * Journal arithmetic works on roles, not codes, so changing the chart only
 * affects lines posted from then on; it never re-posts history.
 *
 * | role                  | default                          | used for                                   |
 * |-----------------------|----------------------------------|--------------------------------------------|
 * | cash                  | assets:stellar:<network>:<G...>  | every movement on a wallet                 |
 * | issued                | liabilities:issued               | the issuer's own asset (no wallet balance) |
 * | receivable            | assets:receivable                | incoming payments applied to expectations  |
 * | payable               | liabilities:payable              | outgoing payments applied to payouts       |
 * | customer_credit       | liabilities:customer-credit      | overpaid or paid twice: owed back          |
 * | unapplied             | liabilities:unapplied-receipts   | money in, not yet explained                |
 * | unexplained           | assets:suspense                  | money out, not yet explained               |
 * | network_fees          | expenses:network-fees            | transaction fees                           |
 * | uncategorized_income  | income:uncategorized             | ignored incoming movements                 |
 * | uncategorized_expense | expenses:uncategorized           | ignored outgoing movements                 |
 *
 * Money out that nobody explained is a suspense *asset*, not a liability:
 * it was usually exchanged for something (a DEX trade, a bill booked
 * elsewhere), and netting it against unexplained receipts would hide both.
 *
 * ## Posting rules (issues #54 and #212)
 *
 * Ordered rules are checked before the chart. The first rule whose predicate
 * matches wins and returns the account code; the chart is the fallback.
 * Rules are pure and deterministic: the same movement, expectation and rule
 * list always give the same account. A rule never re-posts history:
 * `planPosting` keeps every slot in the account it was first posted to.
 *
 * A rule may match on:
 *   - `role`         — the line role
 *   - `asset`        — full asset id (e.g. "USDC:GA5Z...")
 *   - `account`      — the watched Stellar account
 *   - `counterparty` — the other side of the payment
 *   - `direction`    — "credit" or "debit"
 *   - `kind`         — movement kind (transfer, fee, …)
 *   - `expectationRefPrefix` — the start of the expectation's reference
 *                        (lines with an expectation only)
 *   - `metadataKey` + `metadataValue` — an exact metadata entry on the
 *                        expectation (lines with an expectation only)
 *
 * The expectation's reference and metadata are read as they are when the
 * line is posted; amending the invoice later moves nothing.
 *
 * All specified fields must match (AND semantics). An empty rule matches
 * everything. A rule never changes a `cash` or `issued` line: such a match is
 * ignored, so cash accounts still read like the chain.
 *
 * Every posted line has a `rule` field: the label of the rule that chose its
 * account, `#<index>` (0-based) for a rule without a label, or `null` when the
 * chart was the fallback. Labels must be unique in a rule list and
 * `account_code` must not be empty; `validateRules` checks both before
 * anything is posted.
 */
import type { Direction, LineRole, MovementKind } from '../model/index.js'
import { ValidationError } from '../model/index.js'
import type { AssetId } from '../money/index.js'

export interface ChartOfAccounts {
  /**
   * The cash account of a wallet, as a template: `{network}` and `{account}`
   * are replaced by the movement's network label and wallet, e.g.
   * `assets:stellar:{network}:{account}`. Until 0.2 this was a function; use
   * `cashTemplate()` to turn one into a template.
   */
  readonly cash: string
  readonly issued: string
  readonly receivable: string
  readonly payable: string
  readonly customer_credit: string
  readonly unapplied: string
  readonly unexplained: string
  readonly network_fees: string
  readonly uncategorized_income: string
  readonly conversion: string
  readonly refund_clearing: string
  readonly deposit_clearing: string
  readonly redemption_payable: string
  readonly clawback: string
  readonly due_to: string
  readonly due_from: string
  readonly in_transit: string
  readonly opening_balance: string
  readonly other: string
  readonly uncategorized_expense: string
}

/** Every role of the chart except `cash`, which is a template. */
export type ChartRole = Exclude<keyof ChartOfAccounts, 'cash'>

export const CHART_ROLES: readonly ChartRole[] = [
  'issued',
  'receivable',
  'payable',
  'customer_credit',
  'unapplied',
  'unexplained',
  'network_fees',
  'uncategorized_income',
  'uncategorized_expense',
  'conversion',
  'refund_clearing',
  'deposit_clearing',
  'redemption_payable',
  'clawback',
  'due_to',
  'due_from',
  'in_transit',
  'opening_balance',
  'other',
]

export const DEFAULT_CASH_TEMPLATE = 'assets:stellar:{network}:{account}'

export const DEFAULT_CHART: ChartOfAccounts = {
  cash: DEFAULT_CASH_TEMPLATE,
  issued: 'liabilities:issued',
  receivable: 'assets:receivable',
  payable: 'liabilities:payable',
  customer_credit: 'liabilities:customer-credit',
  unapplied: 'liabilities:unapplied-receipts',
  unexplained: 'assets:suspense',
  network_fees: 'expenses:network-fees',
  uncategorized_income: 'income:uncategorized',
  uncategorized_expense: 'expenses:uncategorized',
  conversion: 'equity:conversion',
  other: 'equity:adjustments',
  refund_clearing: 'liabilities:refund-clearing',
  deposit_clearing: 'liabilities:deposits-received',
  redemption_payable: 'liabilities:redemptions-payable',
  clawback: 'equity:clawback',
  due_to: 'liabilities:due-to',
  due_from: 'assets:due-from',
  in_transit: 'assets:in-transit',
  opening_balance: 'equity:opening-balances',
}

/** The cash account of `account` on `network` under a cash template. */
export function cashAccount(template: string, network: string, account: string): string {
  return template.split('{network}').join(network).split('{account}').join(account)
}

/**
 * Turn the function form of `cash` used before 0.2 into a template, by
 * calling it with the placeholders: `cashTemplate((n, a) => "1000:" + a)`
 * gives `1000:{account}`. The function must build the code from its
 * arguments alone.
 */
export function cashTemplate(cash: (network: string, account: string) => string): string {
  return cash('{network}', '{account}')
}

/** The account a role posts to for a movement on `account` in `network`. */
export function accountFor(chart: ChartOfAccounts, role: LineRole, network: string, account: string): string {
  return role === 'cash' ? cashAccount(chart.cash, network, account) : chart[role]
}

// ---------------------------------------------------------------------------
// Stored charts (issue #213)
// ---------------------------------------------------------------------------

/**
 * A tenant's chart as stored: one code per role, the cash template and the
 * posting rules. This is the JSON `nostro chart set` reads and
 * `GET /v1/chart` returns.
 */
export interface StoredChart extends ChartOfAccounts {
  readonly rules: readonly PostingRule[]
}

/** One version of a tenant's chart. Versions are never changed. */
export interface TenantChart {
  readonly tenantId: string
  /** 1 for the first chart a tenant sets, then 2, 3, ... */
  readonly version: number
  readonly chart: StoredChart
  readonly note: string | null
  readonly createdAt: Date
}

export interface NewTenantChart {
  readonly tenantId: string
  readonly chart: StoredChart
  readonly note?: string | null
}

const RULE_FIELDS: ReadonlySet<string> = new Set([
  'label', 'role', 'asset', 'account', 'counterparty', 'direction', 'kind',
  'expectationRefPrefix', 'metadataKey', 'metadataValue', 'account_code',
])

/**
 * Check a chart before it is stored and return it in canonical form: every
 * role in a fixed order, then the rules. Refuses an empty code, a cash
 * template without `{account}`, a missing or unknown role, and a cash code
 * that another role uses (two other roles may share a code). Rules are
 * checked as `validateRules` does.
 */
export function validateChart(input: unknown): StoredChart {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('chart', 'must be an object with one code per role, a cash template and rules')
  }
  const raw = input as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (key !== 'cash' && key !== 'rules' && !(CHART_ROLES as readonly string[]).includes(key)) {
      throw new ValidationError(`chart.${key}`, 'is not a role of the chart')
    }
  }
  const code = (field: string): string => {
    const value = raw[field]
    if (value === undefined) throw new ValidationError(`chart.${field}`, 'is missing: every role needs a code')
    if (typeof value !== 'string' || value.trim() === '') throw new ValidationError(`chart.${field}`, 'must be a non-empty account code')
    if (value.length > 200) throw new ValidationError(`chart.${field}`, 'must be at most 200 characters')
    return value
  }
  const cash = code('cash')
  if (!cash.includes('{account}')) {
    throw new ValidationError('chart.cash', 'must contain {account}, or every wallet would share one cash account')
  }
  const roles = {} as Record<ChartRole, string>
  for (const role of CHART_ROLES) roles[role] = code(role)
  const cashPattern = new RegExp(
    `^${cash.split(/(\{network\}|\{account\})/).map((part) => (part === '{network}' || part === '{account}' ? '.+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}$`,
  )
  for (const role of CHART_ROLES) {
    if (roles[role] === cash || cashPattern.test(roles[role])) {
      throw new ValidationError(`chart.${role}`, `"${roles[role]}" is a cash account under the cash template; cash must not share a code with another role`)
    }
  }
  const rulesRaw = raw.rules ?? []
  if (!Array.isArray(rulesRaw)) throw new ValidationError('chart.rules', 'must be an array of posting rules')
  const rules = rulesRaw.map((rule: unknown, i: number): PostingRule => {
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) throw new ValidationError(`rules[${i}]`, 'must be an object')
    for (const [key, value] of Object.entries(rule)) {
      if (!RULE_FIELDS.has(key)) throw new ValidationError(`rules[${i}].${key}`, 'is not a field of a posting rule')
      if (typeof value !== 'string') throw new ValidationError(`rules[${i}].${key}`, 'must be a string')
    }
    return { ...(rule as PostingRule) }
  })
  validateRules(rules)
  return Object.freeze({ cash, ...roles, rules: Object.freeze(rules.map((r) => Object.freeze(r))) })
}

/** The chart's codes and rules as plain JSON, in canonical order. */
export function chartJson(chart: StoredChart): StoredChart {
  const roles = {} as Record<ChartRole, string>
  for (const role of CHART_ROLES) roles[role] = chart[role]
  return { cash: chart.cash, ...roles, rules: chart.rules.map((r) => ({ ...r })) }
}

/** The default chart, with no rules, in stored form. */
export const DEFAULT_STORED_CHART: StoredChart = Object.freeze({ ...DEFAULT_CHART, rules: Object.freeze([]) })

/** Whether two charts give every role the same code. */
export function sameCodes(a: ChartOfAccounts, b: ChartOfAccounts): boolean {
  return a.cash === b.cash && CHART_ROLES.every((role) => a[role] === b[role])
}

const canonicalRule = (rule: PostingRule): string =>
  JSON.stringify(Object.keys(rule).sort().map((k) => [k, (rule as unknown as Record<string, unknown>)[k]]).filter(([, v]) => v !== undefined))

/** Whether two rule lists are the same rules in the same order. */
export function sameRules(a: readonly PostingRule[], b: readonly PostingRule[]): boolean {
  return a.length === b.length && a.every((rule, i) => canonicalRule(rule) === canonicalRule(b[i]!))
}

export function tenantChartJson(chart: TenantChart) {
  return {
    version: chart.version,
    note: chart.note,
    createdAt: chart.createdAt.toISOString(),
    chart: chartJson(chart.chart),
  }
}

// ---------------------------------------------------------------------------
// Posting rules
// ---------------------------------------------------------------------------

/**
 * Context supplied to each rule predicate when a line is about to be posted.
 * All fields come from facts that are already known at posting time.
 */
export interface PostingRuleContext {
  /** The line role being posted. */
  readonly role: LineRole
  /** The full asset id of the line amount, e.g. "USDC:GA5Z..." or "native". */
  readonly asset: AssetId
  /** The watched Stellar account (G...). */
  readonly account: string
  /** The network label, e.g. "testnet". */
  readonly network: string
  /** Credit or debit, from the movement's perspective. */
  readonly direction: Direction
  /** The movement kind: transfer, fee, etc. */
  readonly kind: MovementKind
  /** The other side of the payment, if the movement has one. */
  readonly counterparty: string | null
  /** The expectation's reference, if this line is tied to an expectation. */
  readonly expectationRef: string | null
  /** The expectation's metadata, if this line is tied to an expectation. */
  readonly expectationMetadata: Readonly<Record<string, string>> | null
}

/**
 * A single posting rule. All specified filter fields must match for the rule
 * to fire (AND semantics). An unspecified field is a wildcard.
 *
 * When the rule matches, `account` is used as the line's account code.
 */
export interface PostingRule {
  /** Human-readable label for audit logs and the `rule` field on a line. */
  readonly label?: string
  /** Match on line role. */
  readonly role?: LineRole
  /** Match on asset id (exact string match). */
  readonly asset?: AssetId
  /** Match on the watched account (exact). */
  readonly account?: string
  /** Match on the counterparty account (exact). */
  readonly counterparty?: string
  /** Match on movement direction. */
  readonly direction?: Direction
  /** Match on movement kind. */
  readonly kind?: MovementKind
  /** Match if the expectation reference starts with this string. */
  readonly expectationRefPrefix?: string
  /** Match if the expectation has this metadata key. */
  readonly metadataKey?: string
  /** Match if the expectation has this metadata key set to exactly this value.
   *  Only meaningful when `metadataKey` is also set. */
  readonly metadataValue?: string
  /** The account code to use when this rule matches. */
  readonly account_code: string
}

/**
 * Returns `true` when `rule` matches `ctx`.
 *
 * Every field that is set on the rule must match the context value. Fields
 * that are `undefined` are wildcards.
 */
export function ruleMatches(rule: PostingRule, ctx: PostingRuleContext): boolean {
  if (rule.role !== undefined && rule.role !== ctx.role) return false
  if (rule.asset !== undefined && rule.asset !== ctx.asset) return false
  if (rule.account !== undefined && rule.account !== ctx.account) return false
  if (rule.counterparty !== undefined && rule.counterparty !== ctx.counterparty) return false
  if (rule.direction !== undefined && rule.direction !== ctx.direction) return false
  if (rule.kind !== undefined && rule.kind !== ctx.kind) return false
  if (rule.expectationRefPrefix !== undefined) {
    if (ctx.expectationRef === null) return false
    if (!ctx.expectationRef.startsWith(rule.expectationRefPrefix)) return false
  }
  if (rule.metadataKey !== undefined) {
    if (ctx.expectationMetadata === null) return false
    if (!(rule.metadataKey in ctx.expectationMetadata)) return false
    if (rule.metadataValue !== undefined && ctx.expectationMetadata[rule.metadataKey] !== rule.metadataValue) return false
  }
  return true
}

/** Roles a rule can never change: they must read like the chain. */
const RULE_PROOF_ROLES: ReadonlySet<LineRole> = new Set<LineRole>(['cash', 'issued'])

/** What a posted line records for the rule at `index`: its label, or `#<index>`. */
export function ruleLabel(rule: PostingRule, index: number): string {
  return rule.label ?? `#${index}`
}

/**
 * Refuse a rule list that could not be audited or would post to nowhere:
 * every `account_code` must be a non-empty string and every label unique.
 * Throws a `ValidationError` naming the first offending rule.
 */
export function validateRules(rules: readonly PostingRule[]): void {
  if (!Array.isArray(rules)) throw new ValidationError('rules', 'must be an array of posting rules')
  const seen = new Map<string, number>()
  rules.forEach((rule, i) => {
    if (rule === null || typeof rule !== 'object') throw new ValidationError(`rules[${i}]`, 'must be an object')
    if (typeof rule.account_code !== 'string' || rule.account_code.trim() === '') {
      throw new ValidationError(`rules[${i}].account_code`, 'must be a non-empty account code')
    }
    if (rule.label !== undefined) {
      if (typeof rule.label !== 'string' || rule.label.trim() === '') {
        throw new ValidationError(`rules[${i}].label`, 'must be a non-empty string when given')
      }
    }
    const label = ruleLabel(rule, i)
    const earlier = seen.get(label)
    if (earlier !== undefined) {
      throw new ValidationError(`rules[${i}].label`, `"${label}" is already used by rules[${earlier}]; labels must be unique`)
    }
    seen.set(label, i)
  })
}

/**
 * Find the first rule in `rules` that matches `ctx`.
 * Returns `{ account, ruleIndex, label }` or `null` if no rule matched. A
 * `cash` or `issued` line is never matched.
 */
export function applyRules(
  rules: readonly PostingRule[],
  ctx: PostingRuleContext,
): { account: string; ruleIndex: number; label: string } | null {
  if (RULE_PROOF_ROLES.has(ctx.role)) return null
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!
    if (ruleMatches(rule, ctx)) {
      return { account: rule.account_code, ruleIndex: i, label: ruleLabel(rule, i) }
    }
  }
  return null
}

/**
 * Account kinds — every code belongs to exactly one (issue #57).
 *
 * Codes that start with a known prefix inherit the prefix's kind by default.
 * Custom codes with no recognisable prefix must be given an explicit kind.
 */
export type AccountKind = 'asset' | 'liability' | 'equity' | 'income' | 'expense'

/** Prefix-to-kind mapping for the standard nostro account codes. */
const KIND_BY_PREFIX: ReadonlyMap<string, AccountKind> = new Map([
  ['assets:', 'asset'],
  ['liabilities:', 'liability'],
  ['equity:', 'equity'],
  ['income:', 'income'],
  ['expenses:', 'expense'],
])

/**
 * Infer an `AccountKind` from an account code by its prefix.
 * Returns `null` when no prefix matches (a custom code).
 */
export function kindFromPrefix(code: string): AccountKind | null {
  for (const [prefix, kind] of KIND_BY_PREFIX) {
    if (code.startsWith(prefix)) return kind
  }
  return null
}

/**
 * A registry of explicit kinds for account codes that have no recognisable
 * prefix. If a code has a standard prefix its kind is inferred automatically;
 * listing it here overrides the inference.
 */
export type AccountKindMap = Readonly<Record<string, AccountKind>>

/**
 * Resolve the kind of `code`:
 * 1. Check the explicit `kindMap` first.
 * 2. Fall back to prefix inference.
 * 3. Throw if neither works.
 */
export function resolveKind(code: string, kindMap: AccountKindMap = {}): AccountKind {
  if (code in kindMap) return kindMap[code]!
  const inferred = kindFromPrefix(code)
  if (inferred !== null) return inferred
  throw new Error(
    `Account code "${code}" has no recognisable prefix (assets:, liabilities:, equity:, income:, expenses:) ` +
      `and no explicit kind. Add it to the AccountKindMap.`,
  )
}
