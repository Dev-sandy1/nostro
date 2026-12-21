/**
 * A request limit per API key: a token bucket, in memory.
 *
 * Each key has a bucket that holds one minute of requests and starts full. A
 * request takes one token; tokens come back at the key's rate, spread evenly
 * over the minute. An empty bucket refuses the request with 429 and says, in
 * whole seconds rounded up, when the next token arrives.
 *
 * The count lives in this process. Two `serve` processes behind one load
 * balancer each count on their own, so together they let through up to twice
 * the rate. The docs say so.
 */

export interface RateLimitOptions {
  /**
   * Requests a minute for a key that sets no rate of its own. `0` turns the
   * default off: only keys with their own rate are limited.
   */
  readonly perMinute: number
  /** Milliseconds since the epoch. Defaults to `Date.now`; tests pass a fake clock. */
  readonly now?: () => number
}

interface Bucket {
  tokens: number
  at: number
  capacity: number
}

const MINUTE_MS = 60_000

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>()
  private readonly now: () => number

  constructor(private readonly options: RateLimitOptions) {
    if (!Number.isInteger(options.perMinute) || options.perMinute < 0) {
      throw new Error('perMinute must be a whole number, 0 or more.')
    }
    this.now = options.now ?? Date.now
  }

  /**
   * Take one token from the key's bucket. Returns null when the request may go
   * ahead, or the seconds to wait (at least 1) when it may not.
   */
  take(keyId: string, ownRate: number | null | undefined): number | null {
    const rate = ownRate ?? this.options.perMinute
    if (rate <= 0) return null
    const now = this.now()
    let bucket = this.buckets.get(keyId)
    if (bucket === undefined || bucket.capacity !== rate) {
      // A new key, or one whose rate changed: start full at the new rate.
      bucket = { tokens: rate, at: now, capacity: rate }
      this.buckets.set(keyId, bucket)
    } else {
      const refill = ((now - bucket.at) * rate) / MINUTE_MS
      bucket.tokens = Math.min(rate, bucket.tokens + refill)
      bucket.at = now
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      return null
    }
    const waitMs = ((1 - bucket.tokens) * MINUTE_MS) / rate
    return Math.max(1, Math.ceil(waitMs / 1000))
  }
}
