import type { Expectation, NewExpectation } from '../model/index.js'

/** Compare invoice fields after parsing; Money equality includes asset and raw units. */
export function expectationMatches(input: NewExpectation, existing: Expectation): boolean {
  const memo = input.memo ?? null
  const payers = input.payers ?? []
  const dateValue = (value: Date | null | undefined) => value == null ? null : value.getTime()
  const sameMemo = memo === null
    ? existing.memo === null
    : existing.memo !== null && memo.type === existing.memo.type && memo.value === existing.memo.value
  const sameRecord = (a: Record<string, string>, b: Readonly<Record<string, string>>) => {
    const ak = Object.keys(a).sort()
    const bk = Object.keys(b).sort()
    return ak.length === bk.length && ak.every((key, i) => key === bk[i] && a[key] === b[key])
  }
  const expectedRaw =
    typeof input.fingerprintSuffix === 'bigint'
      ? input.amount.raw + input.fingerprintSuffix
      : input.fingerprintSuffix === 'allocate' && existing.fingerprintSuffix !== null
        ? input.amount.raw + existing.fingerprintSuffix
        : input.amount.raw
  const sameFingerprint =
    input.fingerprintSuffix === 'allocate'
      ? existing.fingerprintSuffix !== null
      : (input.fingerprintSuffix ?? null) === existing.fingerprintSuffix
  return input.tenantId === existing.tenantId && input.reference === existing.reference &&
    input.account === existing.account && (input.direction ?? 'credit') === existing.direction &&
    input.amount.asset === existing.amount.asset && expectedRaw === existing.amount.raw && input.amount.decimals === existing.amount.decimals &&
    sameFingerprint &&
    (input.muxedId === 'issue' || (input.muxedId ?? null) === existing.muxedId) && sameMemo &&
    payers.length === existing.payers.length && payers.every((payer, i) => payer === existing.payers[i]) &&
    dateValue(input.dueAt) === dateValue(existing.dueAt) &&
    dateValue(input.expiresAt) === dateValue(existing.expiresAt) &&
    sameRecord({ ...(input.metadata ?? {}) }, existing.metadata)
}
