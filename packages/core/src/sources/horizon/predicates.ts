/**
 * Claimable-balance claim predicates: pure evaluation and window extraction.
 *
 * Horizon reports each claimant's condition as a nested predicate over `and`,
 * `or`, `not`, `unconditional` and time bounds (`abs_before`, `rel_before`,
 * `before`, `after`). Two things are needed from it (#180):
 *
 * - `claimableAt(predicate, instant, createdAt?)`: whether the balance could
 *   be claimed at that instant, evaluated directly over the conditions.
 * - `claimWindow(claimants, account?, createdAt?)`: the earliest instant from
 *   which, and the latest instant until which, the claimant's predicate holds —
 *   when that window can be stated exactly. Predicates too complex to reduce
 *   to one interval (an `or` of disjoint bounds, a `not` over a bounded
 *   two-sided interval) yield `null`, and the caller keeps the raw condition
 *   and reports the window as `unknown`.
 */

export interface ClaimablePredicateTime {
  readonly before?: string
  readonly after?: string
  readonly abs_before?: string
  readonly abs_before_epoch?: string
  readonly rel_before?: string
}

export type ClaimablePredicate =
  | { readonly unconditional: true }
  | { readonly and?: readonly ClaimablePredicate[]; readonly or?: readonly ClaimablePredicate[] }
  | { readonly not?: ClaimablePredicate }
  | ClaimablePredicateTime

export interface HorizonClaimant {
  readonly destination: string
  readonly predicate: ClaimablePredicate
}

const asInstant = (value: string | undefined): number | null => {
  if (value === undefined) return null
  const at = Date.parse(value)
  return Number.isNaN(at) ? null : at
}

function resolveTimeBounds(
  time: ClaimablePredicateTime,
  createdAt?: Date | null,
): { readonly before: number | null; readonly after: number | null; readonly unresolved: boolean } {
  const after = asInstant(time.after)
  let before = asInstant(time.before ?? time.abs_before)
  if (before === null && time.abs_before_epoch !== undefined && /^-?\d+$/.test(time.abs_before_epoch)) {
    before = Number(time.abs_before_epoch) * 1000
  }
  if (time.rel_before !== undefined) {
    if (createdAt == null || !/^-?\d+$/.test(time.rel_before)) {
      return { before, after, unresolved: true }
    }
    const relEnd = createdAt.getTime() + Number(time.rel_before) * 1000
    before = before === null ? relEnd : Math.min(before, relEnd)
  }
  return { before, after, unresolved: false }
}

/** Whether the predicate holds at `at` (milliseconds from the epoch). */
export function claimableAt(predicate: ClaimablePredicate, at: number, createdAt?: Date | null): boolean {
  if ('unconditional' in predicate && predicate.unconditional) return true
  if ('not' in predicate && predicate.not !== undefined) return !claimableAt(predicate.not, at, createdAt)
  if ('and' in predicate && predicate.and !== undefined) {
    return predicate.and.every((p) => claimableAt(p, at, createdAt))
  }
  if ('or' in predicate && predicate.or !== undefined) {
    return predicate.or.some((p) => claimableAt(p, at, createdAt))
  }
  const { before, after, unresolved } = resolveTimeBounds(predicate as ClaimablePredicateTime, createdAt)
  if (unresolved) return false
  if (before === null && after === null) return true
  if (before !== null && at >= before) return false
  if (after !== null && at < after) return false
  return true
}

interface Interval {
  readonly from: number | null
  readonly until: number | null
  readonly empty?: boolean
}

const intersect = (a: Interval, b: Interval): Interval => {
  if (a.empty || b.empty) return { from: null, until: null, empty: true }
  const from = a.from === null || b.from === null ? (a.from ?? b.from) : Math.max(a.from, b.from)
  const until = a.until === null || b.until === null ? (a.until ?? b.until) : Math.min(a.until, b.until)
  if (from !== null && until !== null && from >= until) return { from: null, until: null, empty: true }
  return { from, until }
}

const union = (intervals: readonly Interval[]): Interval | null => {
  const nonEmpty = intervals.filter((i) => !i.empty)
  if (nonEmpty.length === 0) return { from: null, until: null, empty: true }
  if (nonEmpty.length === 1) return nonEmpty[0]!
  const sorted = [...nonEmpty].sort((a, b) => {
    if (a.from === null && b.from === null) return 0
    if (a.from === null) return -1
    if (b.from === null) return 1
    return a.from - b.from
  })
  let cur = sorted[0]!
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!
    // Overlapping or touching: cur.until === null or next.from === null or next.from <= cur.until
    if (cur.until === null || next.from === null || next.from <= cur.until) {
      const until =
        cur.until === null || next.until === null ? null : Math.max(cur.until, next.until)
      cur = { from: cur.from, until }
    } else {
      return null
    }
  }
  return cur
}

/**
 * The exact interval on which the predicate holds, or `null` when it cannot
 * be reduced to one interval.
 */
function windowOf(predicate: ClaimablePredicate, createdAt?: Date | null): Interval | null {
  if ('unconditional' in predicate && predicate.unconditional) return { from: null, until: null }
  if ('not' in predicate && predicate.not !== undefined) {
    const inner = windowOf(predicate.not, createdAt)
    if (inner === null) return null
    if (inner.empty) return { from: null, until: null }
    if (inner.from === null && inner.until === null) return { from: null, until: null, empty: true }
    // Complement of (-inf, until) is [until, +inf); complement of [from, +inf) is (-inf, from).
    if (inner.from === null && inner.until !== null) return { from: inner.until, until: null }
    if (inner.from !== null && inner.until === null) return { from: null, until: inner.from }
    // Complement of a bounded two-sided interval [from, until) is two disjoint rays.
    return null
  }
  if ('and' in predicate && predicate.and !== undefined) {
    return predicate.and.reduce<Interval | null>((acc, p) => {
      const w = windowOf(p, createdAt)
      return acc === null || w === null ? null : intersect(acc, w)
    }, { from: null, until: null })
  }
  if ('or' in predicate && predicate.or !== undefined) {
    const windows = predicate.or.map((p) => windowOf(p, createdAt))
    if (windows.some((w) => w === null)) return null
    return union(windows as Interval[])
  }
  const { before, after, unresolved } = resolveTimeBounds(predicate as ClaimablePredicateTime, createdAt)
  if (unresolved) return null
  if (fromIsPastUntil(after, before)) return { from: null, until: null, empty: true }
  return { from: after, until: before }
}

const fromIsPastUntil = (from: number | null, until: number | null): boolean =>
  from !== null && until !== null && from >= until

export interface ClaimWindow {
  readonly from: Date | null
  readonly until: Date | null
}

/**
 * The window the claimant's predicate holds over, or `null` when the
 * conditions are too complex to reduce to one interval. When `account` is
 * given, inspects only that account's claimant entries (a balance normally
 * has a separate clawback claimant for the sender).
 */
export function claimWindow(
  claimants: readonly HorizonClaimant[],
  account?: string,
  createdAt?: Date | null,
): ClaimWindow | null {
  const mine = account === undefined ? claimants : claimants.filter((c) => c.destination === account)
  if (mine.length === 0) return null
  const windows = mine.map((c) => windowOf(c.predicate, createdAt))
  if (windows.some((w) => w === null)) return null
  const merged = union(windows as Interval[])
  if (merged === null) return null
  if (merged.empty) return { from: new Date(0), until: new Date(0) }
  return {
    from: merged.from === null ? null : new Date(merged.from),
    until: merged.until === null ? null : new Date(merged.until),
  }
}
