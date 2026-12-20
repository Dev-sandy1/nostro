/**
 * API key expiry, rotation and the per-key request limit (#255).
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MemoryStore } from '@nostro-labs/nostro'
import type { NewApiKeyRow } from '@nostro-labs/nostro'
import {
  KeyRotationError,
  RateLimiter,
  apiKeys,
  buildOpenApi,
  createServer,
  firstOf,
  generatePlainApiKey,
  keyDigest,
  rotateStoredKey,
  storedKeys,
} from '../src/index.js'

const START = new Date('2026-10-01T00:00:00Z').getTime()

/** A clock the test moves by hand. */
function fakeClock() {
  let ms = START
  return { now: () => ms, date: () => new Date(ms), advance: (by: number) => (ms += by), set: (to: number) => (ms = to) }
}

async function addKey(store: MemoryStore, over: Partial<NewApiKeyRow> = {}): Promise<string> {
  const plain = generatePlainApiKey()
  await store.transaction((tx) =>
    tx.insertApiKey({ id: randomUUID(), tenantId: 'acme', label: 'test', digest: keyDigest(plain), scopes: ['read'], createdAt: new Date(START), ...over }),
  )
  return plain
}

const get = (server: ReturnType<typeof createServer>, key: string, url = '/v1/movements') =>
  server.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key}` } })

describe('API key expiry', () => {
  it('refuses a key from the moment it expires, while the server runs, with the same 401 as a wrong key', async () => {
    const clock = fakeClock()
    const store = new MemoryStore()
    const expiresAt = new Date(START + 60_000)
    const key = await addKey(store, { expiresAt })
    const keys = storedKeys(store, { now: clock.date })
    const server = createServer({ store, authenticate: keys.authenticate })
    try {
      expect((await get(server, key)).statusCode).toBe(200)
      clock.set(expiresAt.getTime() - 1)
      expect((await get(server, key)).statusCode).toBe(200)
      clock.set(expiresAt.getTime())
      const expired = await get(server, key)
      const wrong = await get(server, generatePlainApiKey())
      expect(expired.statusCode).toBe(401)
      expect(expired.json()).toEqual(wrong.json())
      expect(expired.headers['www-authenticate']).toBe(wrong.headers['www-authenticate'])
    } finally {
      await keys.flush()
      await server.close()
    }
  })
})

describe('API key rotation', () => {
  it('lets both keys work during the overlap, and only the new one after it', async () => {
    const clock = fakeClock()
    const store = new MemoryStore()
    const old = await addKey(store, { label: 'billing', scopes: ['read', 'events'], ratePerMinute: 30 })
    const [row] = await store.listApiKeys('acme')
    const keys = storedKeys(store, { now: clock.date })
    const server = createServer({ store, authenticate: keys.authenticate })
    try {
      const { created, replaced, plain } = await rotateStoredKey(store, row!.id, { overlapMs: 2 * 3_600_000, now: clock.date() })
      expect(created).toMatchObject({ tenantId: 'acme', label: 'billing', scopes: ['read', 'events'], ratePerMinute: 30, expiresAt: null })
      expect(replaced).toMatchObject({ id: row!.id, replacedBy: created.id })
      expect(replaced.expiresAt?.getTime()).toBe(START + 2 * 3_600_000)

      clock.advance(3_600_000)
      expect((await get(server, old)).statusCode).toBe(200)
      expect((await get(server, plain)).statusCode).toBe(200)

      clock.advance(3_600_000)
      expect((await get(server, old)).statusCode).toBe(401)
      expect((await get(server, plain)).statusCode).toBe(200)
    } finally {
      await keys.flush()
      await server.close()
    }
  })

  it('defaults to a 24 hour overlap', async () => {
    const store = new MemoryStore()
    await addKey(store)
    const [row] = await store.listApiKeys('acme')
    const { replaced } = await rotateStoredKey(store, row!.id, { now: new Date(START) })
    expect(replaced.expiresAt?.getTime()).toBe(START + 24 * 3_600_000)
  })

  it('refuses a revoked, an expired or an unknown key', async () => {
    const store = new MemoryStore()
    await addKey(store, { id: 'revoked' })
    await addKey(store, { id: 'expired', expiresAt: new Date(START - 1) })
    await store.transaction((tx) => tx.revokeApiKey('revoked', new Date(START)))
    const codeOf = async (id: string) => {
      try {
        await rotateStoredKey(store, id, { now: new Date(START) })
        return null
      } catch (err) {
        return err instanceof KeyRotationError ? err.code : 'other'
      }
    }
    expect(await codeOf('revoked')).toBe('revoked')
    expect(await codeOf('expired')).toBe('expired')
    expect(await codeOf('nope')).toBe('not_found')
    expect(await store.listApiKeys('acme')).toHaveLength(2)
  })
})

describe('the request limit', () => {
  it('refuses one key over its limit with 429 and a correct Retry-After, while another key of the same tenant goes on', async () => {
    const clock = fakeClock()
    const store = new MemoryStore()
    const busy = await addKey(store, { ratePerMinute: 3 })
    const calm = await addKey(store)
    const keys = storedKeys(store, { now: clock.date })
    const server = createServer({ store, authenticate: keys.authenticate, rateLimit: { perMinute: 600, now: clock.now } })
    try {
      // The bucket starts full: three requests go through at once.
      for (let i = 0; i < 3; i++) expect((await get(server, busy)).statusCode).toBe(200)
      const refused = await get(server, busy)
      expect(refused.statusCode).toBe(429)
      expect(refused.json()).toMatchObject({ status: 429, code: 'too_many_requests' })
      // At 3 a minute a token comes back every 20 s.
      expect(refused.headers['retry-after']).toBe('20')
      expect((await get(server, calm)).statusCode).toBe(200)

      clock.advance(5_500)
      // 14.5 s left, rounded up.
      expect((await get(server, busy)).headers['retry-after']).toBe('15')
      clock.advance(14_500)
      expect((await get(server, busy)).statusCode).toBe(200)
      expect((await get(server, busy)).statusCode).toBe(429)
    } finally {
      await keys.flush()
      await server.close()
    }
  })

  it('applies the default to keys from the environment, across routes', async () => {
    const clock = fakeClock()
    const store = new MemoryStore()
    const env = 'e'.repeat(64)
    const server = createServer({ store, authenticate: firstOf(apiKeys({ [env]: 'acme' })), rateLimit: { perMinute: 2, now: clock.now } })
    expect((await get(server, env)).statusCode).toBe(200)
    expect((await get(server, env, '/v1/expectations')).statusCode).toBe(200)
    const refused = await get(server, env)
    expect(refused.statusCode).toBe(429)
    expect(refused.headers['retry-after']).toBe('30')
    // A wrong key is refused before any count is taken.
    expect((await get(server, 'x'.repeat(64))).statusCode).toBe(401)
    await server.close()
  })

  it('is off unless the server is given one, and 0 turns the default off', async () => {
    const store = new MemoryStore()
    const env = 'e'.repeat(64)
    const plain = createServer({ store, authenticate: apiKeys({ [env]: 'acme' }) })
    for (let i = 0; i < 650; i++) expect((await get(plain, env)).statusCode).toBe(200)
    await plain.close()
    const limiter = new RateLimiter({ perMinute: 0, now: () => START })
    for (let i = 0; i < 1000; i++) expect(limiter.take('k', null)).toBeNull()
    expect(limiter.take('own', 1)).toBeNull()
    expect(limiter.take('own', 1)).toBe(60)
  })

  it('lists the 429 on every operation that needs a key, and not on those that do not', () => {
    const doc = buildOpenApi() as unknown as { paths: Record<string, Record<string, { security?: unknown[]; responses: Record<string, { headers?: object }> }>> }
    let keyed = 0
    for (const [path, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const needsKey = Array.isArray(op.security) && op.security.length > 0
        if (needsKey) {
          keyed += 1
          expect(op.responses['429'], `${method} ${path}`).toBeDefined()
          expect(op.responses['429']!.headers, `${method} ${path}`).toHaveProperty('Retry-After')
        } else {
          expect(op.responses['429'], `${method} ${path}`).toBeUndefined()
        }
      }
    }
    expect(keyed).toBeGreaterThan(40)
  })
})
