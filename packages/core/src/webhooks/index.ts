/**
 * Webhooks: the event log, POSTed to a URL, signed.
 *
 * `deliverWebhooks()` reads the tenant's events after the consumer's saved
 * position and POSTs them one at a time, in order. A 2xx moves the position
 * on; anything else stops the round there, so the next call retries the
 * same event and nothing is ever delivered out of order or skipped.
 * Delivery is at least once (a crash after the POST but before the position
 * is saved sends that event again), so receivers dedupe on the event id.
 * Every POST is also recorded in a bounded attempt log per consumer, which
 * backs the status and replay routes; see `store/delivery.ts`.
 *
 * Each request carries `Nostro-Signature: t=<unix seconds>,v1=<hex>`, the
 * HMAC-SHA256 of `<t>.<body>` under the shared secret. `verifyWebhook()`
 * checks it in constant time and refuses a timestamp outside the tolerance,
 * so a captured request cannot be replayed later.
 *
 * Issue #246: Exponential backoff with jitter and event parking for persistent failures.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { DeliveryOutcome, Store } from '../store/index.js'
import { eventCursorKey, outboxEventJson } from '../store/index.js'
import { parseSignatures, SIGNATURE_HEADER, type VerifyOptions } from './parse.js'
import { calculateNextAttempt, parseRetryAfter, classifyFailure, formatFailureReason } from './retry.js'

export { parseSignature, parseSignatures, SIGNATURE_HEADER } from './parse.js'
export type { ParsedSignature, ParsedSignatures, VerifyOptions } from './parse.js'
// The Horizon client already exports `parseRetryAfter` (milliseconds); this one returns a Date.
export { calculateNextAttempt, parseRetryAfter as parseWebhookRetryAfter, classifyFailure, formatFailureReason } from './retry.js'
export type { FailureType } from './retry.js'

/** Shorter secrets can be guessed; generate them with `openssl rand -hex 32`. */
export const MIN_WEBHOOK_SECRET_LENGTH = 32

const hmac = (secret: string, t: number, body: string) =>
  createHmac('sha256', secret).update(`${t}.${body}`, 'utf8').digest('hex')

/**
 * The `Nostro-Signature` value for a body sent at `t` (unix seconds). During a rotation pass the old
 * secret too: the header is `t=...,v1=<new>,v1=<old>`, the old one last because a receiver on an
 * older `verifyWebhook()` checks only the last value.
 */
export function signWebhook(secret: string, body: string, t: number, previousSecret?: string): string {
  const current = `t=${t},v1=${hmac(secret, t, body)}`
  return previousSecret === undefined ? current : `${current},v1=${hmac(previousSecret, t, body)}`
}

/** True only for a body signed with `secret` (or any of `secrets`) within the tolerance. */
export function verifyWebhook(options: VerifyOptions): boolean {
  const { secret, header, body } = options
  if (typeof header !== 'string') return false
  const now = Math.floor((options.now ?? (() => new Date()))().getTime() / 1000)
  const signature = parseSignatures(header, now, options.toleranceSeconds ?? 300)
  if (signature === null) return false
  // Every candidate is compared, so the time taken does not show which one matched.
  let ok = false
  for (const candidate of new Set([secret, ...(options.secrets ?? [])])) {
    const expected = Buffer.from(hmac(candidate, signature.t, body), 'hex')
    for (const given of signature.v1) {
      if (timingSafeEqual(expected, Buffer.from(given, 'hex'))) ok = true
    }
  }
  return ok
}

export interface DeliverOptions {
  readonly store: Store
  readonly tenantId: string
  readonly url: string
  readonly secret: string
  /** Names this destination's saved position. Default `webhook`. */
  readonly consumer?: string
  /** Events per call. Default 100. */
  readonly limit?: number
  /** Per request. Default 10 seconds. */
  readonly timeoutMs?: number
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => Date
  /**
   * Issue #246: Park events after this many consecutive refusals; a permanent
   * failure (a redirect, 401, 403, 404 or 410) is parked at once. Default: off,
   * so no event is ever skipped.
   */
  readonly parkAfter?: number
  /**
   * Issue #246: Wait out the saved backoff (exponential with jitter, or the
   * receiver's Retry-After) before trying again. Default: off, so the next call
   * retries the failed event at once; the backoff is still recorded.
   */
  readonly backoff?: boolean
}

export interface DeliverReport {
  readonly delivered: number
  /** The seq of the last event delivered, or the saved position if none was. */
  readonly position: number
  /** Why the round stopped early, if it did; the next call retries that event. */
  readonly failure: { readonly eventId: string; readonly reason: string } | null
  /** Another deliverer moved the position during this round; this one stopped. */
  readonly contended: boolean
}

/** Deliver the tenant's undelivered events, in order, until one fails or none are left. */
export async function deliverWebhooks(options: DeliverOptions): Promise<DeliverReport> {
  const { store, tenantId, url, secret } = options
  if (secret.length < MIN_WEBHOOK_SECRET_LENGTH) {
    throw new Error(`A webhook secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters.`)
  }
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  const now = options.now ?? (() => new Date())
  const consumer = options.consumer ?? 'webhook'
  const key = eventCursorKey(tenantId, consumer)
  
  // Issue #246: Check if we're in backoff period
  const retryState = await store.getWebhookRetryState(tenantId, consumer)
  if (options.backoff === true && retryState && retryState.nextAttemptAt > now()) {
    // Still backing off, don't attempt delivery
    const saved = await store.getCursor(key)
    const position = saved === null ? await store.getEventsPrunedThrough(tenantId) : Number(saved)
    return {
      delivered: 0,
      position,
      failure: { eventId: '', reason: `backing_off_until_${retryState.nextAttemptAt.toISOString()}` },
      contended: false,
    }
  }
  
  const saved = await store.getCursor(key)
  let position = saved === null ? await store.getEventsPrunedThrough(tenantId) : Number(saved)
  if (saved === null) {
    await store.transaction((tx) => tx.setCursor(key, String(position)))
  }
  let delivered = 0

  const events = await store.listEvents({ tenantId, afterSeq: position, limit: options.limit ?? 100 })
  for (const event of events) {
    // Check if this event is parked (Issue #246)
    const parked = await store.getParkedEvents(tenantId, consumer)
    const isParked = parked.some(p => p.eventSeq === event.seq)
    if (isParked) {
      // Skip parked event, move cursor forward
      await store.transaction((tx) => tx.setCursor(key, String(event.seq)))
      position = event.seq
      continue
    }
    
    // A replay between rounds moves the cursor back. Notice it before POSTing
    // so this round does not send an event the rewound consumer has not earned.
    const current = await store.getCursor(key)
    if ((current === null ? 0 : Number(current)) !== position) {
      return { delivered, position: current === null ? 0 : Number(current), failure: null, contended: true }
    }
    const body = JSON.stringify(outboxEventJson(event))
    const started = Date.now()
    let httpStatus: number | null = null
    let error: string | null = null
    let response: Response | null = null
    try {
      response = await doFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'nostro-webhooks',
          'nostro-event-id': event.id,
          'nostro-event-type': event.type,
          [SIGNATURE_HEADER]: signWebhook(secret, body, Math.floor(now().getTime() / 1000)),
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      })
      await response.body?.cancel()
      httpStatus = response.status
      if (response.status < 200 || response.status >= 300) error = `HTTP ${response.status}`
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }
    const outcome: DeliveryOutcome = error === null ? 'success' : 'failure'
    const durationMs = Math.max(0, Date.now() - started)
    const from = position

    // The attempt is recorded whether or not the POST worked. A successful
    // POST and the position it earns are written together; on a failed compare
    // the attempt still lands, but this deliverer stops before the cursor.
    const result = await store.transaction(async (tx) => {
      await tx.recordDeliveryAttempt({
        tenantId,
        consumer,
        eventId: event.id,
        eventSeq: event.seq,
        at: now(),
        httpStatus,
        error,
        durationMs,
        outcome,
      })
      
      // Issue #246: Handle failures with backoff and parking
      if (error !== null) {
        const failureType = classifyFailure(response ?? new Error(error))
        const reason = formatFailureReason(response ?? new Error(error))
        
        if (failureType === 'permanent' && options.parkAfter !== undefined) {
          // Permanent failure - log and skip (don't retry)
          // This event is effectively parked permanently
          await tx.parkEvent(tenantId, consumer, event.seq, `permanent_${reason}`)
          await tx.clearWebhookRetryState(tenantId, consumer)
          // Move cursor forward past this event
          await tx.setCursor(key, String(event.seq))
          return { status: 'permanent' as const, position: event.seq }
        }
        
        const currentRetryState = await tx.getWebhookRetryState(tenantId, consumer)
        const failures = (currentRetryState?.consecutiveFailures ?? 0) + 1
        
        if (failureType === 'refusal' && options.parkAfter !== undefined && failures >= options.parkAfter) {
          // Park the event after too many refusals
          await tx.parkEvent(tenantId, consumer, event.seq, `refusal_after_${failures}_attempts_${reason}`)
          await tx.clearWebhookRetryState(tenantId, consumer)
          // Move cursor forward past this event
          await tx.setCursor(key, String(event.seq))
          return { status: 'parked' as const, position: event.seq }
        }
        
        // Temporary failure or refusal under threshold - set backoff
        const retryAfterDate = response ? parseRetryAfter(response.headers.get('retry-after'), now()) : null
        const nextAttempt = retryAfterDate ?? calculateNextAttempt(failures, now())
        
        await tx.setWebhookRetryState(tenantId, consumer, {
          tenantId,
          consumer,
          consecutiveFailures: failures,
          nextAttemptAt: nextAttempt,
          lastFailureReason: reason,
        })
        
        return { status: 'failed' as const, position }
      }
      
      // Success - clear retry state
      await tx.clearWebhookRetryState(tenantId, consumer)
      
      const current = await tx.getCursor(key)
      const currentPos = current === null ? 0 : Number(current)
      if (currentPos !== from) return { status: 'contended' as const, position: currentPos }
      await tx.setCursor(key, String(event.seq))
      return { status: 'moved' as const, position: event.seq }
    })
    if (result.status === 'failed') return { delivered, position, failure: { eventId: event.id, reason: error! }, contended: false }
    if (result.status === 'contended') return { delivered, position: result.position, failure: null, contended: true }
    if (result.status === 'permanent' || result.status === 'parked') {
      // Event was parked, continue to next event
      position = result.position
      continue
    }
    position = result.position
    delivered += 1
  }
  return { delivered, position, failure: null, contended: false }
}
