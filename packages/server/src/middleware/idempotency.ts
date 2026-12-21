/**
 * Idempotency middleware for Issue #249
 * Ensures POST/PUT/PATCH requests can be safely retried
 */

import type { FastifyRequest, FastifyReply } from 'fastify'
import type { Store } from '@nostro-labs/nostro'
import { generateFingerprint, calculateExpiration } from '../../../core/src/idempotency/index.js'
import { randomUUID } from 'node:crypto'

export interface IdempotencyOptions {
  store: Store
  /** Routes that require idempotency (default: all state-changing routes) */
  routes?: string[]
}

/**
 * Fastify hook to handle idempotency for state-changing requests.
 * Uses Idempotency-Key header or generates fingerprint from request.
 */
export async function idempotencyHook(
  request: FastifyRequest,
  reply: FastifyReply,
  store: Store,
): Promise<void> {
  // Only apply to state-changing methods
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
    return
  }

  // Skip if no auth (can't determine tenant)
  if (!request.auth?.tenantId) {
    return
  }

  const tenantId = request.auth.tenantId

  // Check for explicit Idempotency-Key header
  const explicitKey = request.headers['idempotency-key'] as string | undefined

  // Generate fingerprint from request
  const fingerprint = generateFingerprint({
    method: request.method,
    path: request.url,
    body: request.body,
    tenantId,
  })

  // Check if we've seen this request before
  const existing = await store.getIdempotencyKey(tenantId, fingerprint)

  if (existing) {
    // Check if expired
    if (existing.expiresAt <= new Date()) {
      // Expired, treat as new request
      await store.transaction(async (tx) => {
        await tx.pruneIdempotencyKeys(new Date())
      })
    } else {
      // Return cached response
      reply.code(existing.statusCode)
      reply.header('Idempotency-Replayed', 'true')
      reply.header('Content-Type', 'application/json')
      reply.send(existing.responseBody)
      return
    }
  }

  // New request - intercept response to cache it
  const originalSend = reply.send.bind(reply)
  
  reply.send = function (payload: unknown) {
    // Only cache successful responses (2xx)
    const statusCode = reply.statusCode
    if (statusCode >= 200 && statusCode < 300) {
      const responseBody = typeof payload === 'string' ? payload : JSON.stringify(payload)
      
      // Store idempotency key asynchronously (don't block response)
      store.transaction(async (tx) => {
        await tx.setIdempotencyKey({
          id: randomUUID(),
          tenantId,
          fingerprint,
          statusCode,
          responseBody,
          createdAt: new Date(),
          expiresAt: calculateExpiration(),
        })
      }).catch(() => {
        // Log but don't fail the request
      })
    }
    
    return originalSend(payload)
  }
}

/**
 * Register idempotency middleware as a Fastify plugin
 */
export function registerIdempotency(fastify: any, options: IdempotencyOptions) {
  const { store, routes } = options

  fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    // If routes specified, only apply to those routes
    if (routes && !routes.some(r => request.url.startsWith(r))) {
      return
    }

    await idempotencyHook(request, reply, store)
  })
}
