import { normalizeReference } from '../reference.js'
import type { MatchStrategy } from '../types.js'

const MIN_RAW_REF_LEN = 4
const MIN_NORMALIZED_REF_LEN = 3

function tokens(text: string): string[] {
  return text.split(/[\s,;:()[\]{}"']+/).filter((t) => t.length > 0)
}

function candidates(text: string): string[] {
  const out = new Set<string>()
  for (const t of tokens(text)) {
    const n = normalizeReference(t)
    if (n !== '') out.add(n)
  }
  const whole = normalizeReference(text)
  if (whole !== '') out.add(whole)
  return [...out]
}

function editKindScore(a: string, b: string): number | null {
  if (a === b) return null
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > 1) return null
  const isDigit = (c: string) => c >= '0' && c <= '9'
  if (la === lb) {
    let first = -1
    let second = -1
    for (let i = 0; i < la; i++) {
      if (a[i] === b[i]) continue
      if (first === -1) first = i
      else if (second === -1) second = i
      else return null
    }
    if (second === -1) {
      return isDigit(a[first]!) && isDigit(b[first]!) ? 0.1 : 0.5
    }
    if (second === first + 1 && a[first] === b[second] && a[second] === b[first]) {
      return isDigit(a[first]!) && isDigit(a[second]!) ? 0.1 : 0.5
    }
    return null
  }
  const [shorter, longer] = la < lb ? [a, b] : [b, a]
  let i = 0
  let j = 0
  let inserted: string | null = null
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++
      j++
    } else {
      if (inserted !== null) return null
      inserted = longer[j]!
      j++
    }
  }
  if (inserted === null && j < longer.length) inserted = longer[j]!
  if (inserted === null) return null
  return isDigit(inserted) ? 0.1 : 0.5
}

/**
 * Corroborating identifier signal: the memo is one edit (substitution, insertion,
 * deletion, or adjacent transposition) away from the reference after normalisation.
 * False positives are possible when an unrelated memo is near a short or common
 * reference, so this never settles on its own.
 *
 * A near miss that only changes, adds, removes or swaps digits scores 0.10 so
 * an amount match alone cannot settle the wrong invoice (#185); mix-ups with a
 * letter (such as `INV-1O42`) keep 0.50.
 */
export const memoNearMissStrategy: MatchStrategy = {
  name: 'memo_near_miss',
  family: 'identifier',
  evaluate(movement, { expectation }) {
    if (movement.memo?.type !== 'text') return null
    const raw = expectation.reference.trim()
    const ref = normalizeReference(raw)
    if (raw.length < MIN_RAW_REF_LEN || ref.length < MIN_NORMALIZED_REF_LEN) return null
    const memoNorm = normalizeReference(movement.memo.value)
    if (memoNorm === '' || memoNorm === ref) return null
    const asked = expectation.memo?.type === 'text' ? normalizeReference(expectation.memo.value) : null
    if (memoNorm === asked) return null

    let bestScore: number | null = null
    for (const c of candidates(movement.memo.value)) {
      if (c === ref) continue
      const score = editKindScore(c, ref)
      if (score !== null && (bestScore === null || score > bestScore)) bestScore = score
    }
    if (bestScore === null) return null
    return {
      strategy: 'memo_near_miss',
      family: 'identifier',
      score: bestScore,
      reason: `memo ${JSON.stringify(movement.memo.value)} is one edit from reference ${expectation.reference}`,
    }
  },
}
