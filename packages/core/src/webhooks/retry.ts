/**
 * Webhook retry logic for Issue #246
 * - Exponential backoff with jitter
 * - Retry-After header parsing
 * - Failure classification
 */

export type FailureType = 'temporary' | 'permanent' | 'refusal'

/**
 * Calculate next retry attempt with exponential backoff and jitter.
 * Base: 30s doubled up to max 3600s (1 hour)
 * Jitter: ±20% to avoid thundering herd
 */
export function calculateNextAttempt(failures: number, now: Date = new Date()): Date {
  const baseDelay = Math.min(30 * Math.pow(2, failures), 3600) // 30s, 60s, 120s... max 3600s
  const jitter = 1 + (Math.random() * 0.4 - 0.2) // ±20%
  const delayMs = baseDelay * 1000 * jitter
  return new Date(now.getTime() + delayMs)
}

/**
 * Parse Retry-After header per RFC 9110.
 * Accepts delay-seconds or HTTP-date format.
 * Caps at 24 hours maximum.
 */
export function parseRetryAfter(header: string | null, now: Date = new Date()): Date | null {
  if (!header) return null
  
  // Try as delay-seconds first
  const seconds = Number(header)
  if (!isNaN(seconds) && seconds >= 0) {
    const delayMs = Math.min(seconds, 86400) * 1000 // max 24h
    return new Date(now.getTime() + delayMs)
  }
  
  // Try as HTTP-date
  const date = new Date(header)
  if (!isNaN(date.getTime())) {
    // Cap at 24 hours from now
    const maxTime = now.getTime() + 86400 * 1000
    return new Date(Math.min(date.getTime(), maxTime))
  }
  
  return null
}

/**
 * Classify HTTP response failure type:
 * - temporary: network error, timeout, 5xx, 408, 425, 429 (should retry with backoff)
 * - permanent: 301-308 redirects, 401, 403, 404, 410 (don't retry, log error)
 * - refusal: other 4xx (client error but might be temporary, park after threshold)
 */
export function classifyFailure(response: Response | Error): FailureType {
  if (response instanceof Error) {
    // Network error, timeout, etc.
    return 'temporary'
  }
  
  const { status } = response
  
  // Explicit temporary failures
  if ([408, 425, 429].includes(status) || status >= 500) {
    return 'temporary'
  }
  
  // Permanent failures (redirects, auth, not found)
  if ([301, 302, 303, 307, 308, 401, 403, 404, 410].includes(status)) {
    return 'permanent'
  }
  
  // Other 4xx are refusals (might park)
  if (status >= 400 && status < 500) {
    return 'refusal'
  }
  
  // Success or unknown
  return 'temporary'
}

/**
 * Format failure reason from response
 */
export function formatFailureReason(response: Response | Error): string {
  if (response instanceof Error) {
    return `network_error: ${response.message}`
  }
  
  return `http_${response.status}: ${response.statusText}`
}
