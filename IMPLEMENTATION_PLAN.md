# Nostro Implementation Plan - Issues #246, #247, #248, #249

## Overview

All 4 issues are "High" complexity and interrelated. They improve webhook delivery reliability, add real-time event streaming, and ensure idempotency across all state-changing operations.

**Estimated Time:** 8-12 hours total
**Complexity:** High - requires changes across multiple stores and packages

---

## Issue #246: Back off from a failing receiver and park events it keeps refusing

### Problem
- No exponential backoff when receiver fails
- One bad event blocks all later events forever
- All failures (timeout, 503, 400) treated the same

### Solution Architecture

#### 1. Add Retry State Storage
**Locations:**
- `packages/core/src/store/index.ts` - Add interface
- `packages/store-sqlite/src/index.ts` - SQLite implementation
- `packages/store-postgres/src/index.ts` - PostgreSQL implementation  
- `packages/store-mysql/src/index.ts` - MySQL implementation
- `packages/store-conformance/src/index.ts` - Test suites

**New Schema:**
```typescript
interface WebhookRetryState {
  tenantId: string
  consumer: string
  consecutiveFailures: number
  nextAttemptAt: Date
  lastFailureReason?: string
}

interface ParkedEvent {
  id: string
  tenantId: string
  consumer: string
  eventSeq: number
  parkedAt: Date
  parkedReason: string
  refusalCount: number
}
```

**Store Interface Additions:**
```typescript
interface Store {
  // Existing...
  
  // Issue #246 additions
  getWebhookRetryState(tenantId: string, consumer: string): Promise<WebhookRetryState | null>
  setWebhookRetryState(tenantId: string, consumer: string, state: WebhookRetryState): Promise<void>
  clearWebhookRetryState(tenantId: string, consumer: string): Promise<void>
  
  parkEvent(tenantId: string, consumer: string, eventSeq: number, reason: string): Promise<void>
  getParkedEvents(tenantId: string, consumer: string): Promise<ParkedEvent[]>
  unp arkEvent(tenantId: string, consumer: string, eventSeq: number): Promise<void>
  clearParkedEventsBeforeSeq(tenantId: string, consumer: string, seq: number): Promise<void>
}
```

#### 2. Update Webhook Delivery Logic
**File:** `packages/core/src/webhooks/index.ts`

**Add:**
```typescript
// Backoff calculation (30s doubled up to 1 hour, 20% jitter)
function calculateNextAttempt(failures: number, now: Date): Date {
  const baseDelay = Math.min(30 * Math.pow(2, failures), 3600) // 30s, 60s, 120s... max 3600s
  const jitter = 1 + (Math.random() * 0.4 - 0.2) // ±20%
  return new Date(now.getTime() + baseDelay * 1000 * jitter)
}

// Parse Retry-After header (RFC 9110)
function parseRetryAfter(header: string | null, now: Date): Date | null {
  if (!header) return null
  const seconds = Number(header)
  if (!isNaN(seconds)) {
    return new Date(now.getTime() + Math.min(seconds, 86400) * 1000) // max 24h
  }
  const date = new Date(header)
  if (!isNaN(date.getTime())) {
    return new Date(Math.min(date.getTime(), now.getTime() + 86400 * 1000))
  }
  return null
}

// Classify failure type
function classifyFailure(response: Response | Error): 'temporary' | 'permanent' | 'refusal' {
  if (response instanceof Error) return 'temporary' // network error
  const { status } = response
  if ([408, 425, 429].includes(status) || status >= 500) return 'temporary'
  if ([301, 302, 303, 307, 308, 401, 403, 404, 410].includes(status)) return 'permanent'
  return 'refusal' // 4xx that isn't permanent
}
```

**Modify `deliverWebhooks()`:**
```typescript
export async function deliverWebhooks(options: DeliverOptions): Promise<DeliverReport> {
  // ... existing setup ...
  
  // Check retry state
  const retryState = await store.getWebhookRetryState(tenantId, consumer)
  if (retryState && retryState.nextAttemptAt > now()) {
    return {
      delivered: 0,
      position,
      failure: { eventId: '', reason: 'backing_off' },
      contended: false,
    }
  }
  
  // ... existing delivery loop ...
  
  // On failure:
  const failureType = classifyFailure(response)
  
  if (failureType === 'refusal' && options.parkAfter && retryState?.consecutiveFailures >= options.parkAfter) {
    // Park the event
    await store.parkEvent(tenantId, consumer, event.seq, reason)
    // Clear retry state and continue
    await store.clearWebhookRetryState(tenantId, consumer)
    position = event.seq
    continue
  }
  
  if (failureType !== 'permanent') {
    // Update retry state
    const failures = (retryState?.consecutiveFailures ?? 0) + 1
    const retryAfter = parseRetryAfter(response.headers.get('Retry-After'), now())
    const nextAttempt = retryAfter ?? calculateNextAttempt(failures, now())
    
    await store.setWebhookRetryState(tenantId, consumer, {
      tenantId,
      consumer,
      consecutiveFailures: failures,
      nextAttemptAt: nextAttempt,
      lastFailureReason: reason,
    })
  }
  
  // ... stop delivery round ...
}
```

#### 3. Add Server Routes
**File:** `packages/server/src/routes/webhooks.ts` (create if not exists)

```typescript
// POST /v1/webhooks/{consumer}/parked/{eventId}/retry
fastify.post('/v1/webhooks/:consumer/parked/:eventId/retry', async (req, reply) => {
  // Send parked event out of order
  // Clear parked status on success
})

// GET /v1/webhooks/{consumer}/status
fastify.get('/v1/webhooks/:consumer/status', async (req, reply) => {
  const retryState = await store.getWebhookRetryState(tenantId, consumer)
  const parked = await store.getParkedEvents(tenantId, consumer)
  
  return {
    nextAttemptAt: retryState?.nextAttemptAt ?? null,
    consecutiveFailures: retryState?.consecutiveFailures ?? 0,
    parked: parked.length,
  }
})
```

#### 4. Database Migrations

**SQLite:**
```sql
CREATE TABLE webhook_retry_state (
  tenant_id TEXT NOT NULL,
  consumer TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  last_failure_reason TEXT,
  PRIMARY KEY (tenant_id, consumer)
);

CREATE TABLE parked_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  consumer TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  parked_at INTEGER NOT NULL,
  parked_reason TEXT NOT NULL,
  refusal_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, consumer, event_seq)
);
CREATE INDEX idx_parked_events_consumer ON parked_events(tenant_id, consumer);
```

**PostgreSQL:** Similar with BIGINT for timestamps
**MySQL:** Similar with BIGINT for timestamps

#### 5. Tests Required
- `packages/core/src/webhooks/backoff.test.ts` - Backoff calculation with jitter
- `packages/core/src/webhooks/retry-after.test.ts` - Retry-After parsing (both formats)
- `packages/core/src/webhooks/classification.test.ts` - Failure classification
- `packages/core/src/webhooks/parking.test.ts` - Event parking and unparking
- `packages/store-conformance/src/webhooks.test.ts` - Cross-store conformance
- Integration test with fake clock and fake fetch

#### 6. Configuration
Add to config/CLI:
- `--park-after <n>` - Park after n refusals (default: off)
- Clear retry state on replay
- Clear parked events on replay before that seq

---

## Issue #247: Stream new events to API clients over Server-Sent Events

### Solution Architecture

#### 1. Add SSE Route
**File:** `packages/server/src/routes/events.ts` (modify existing)

```typescript
// GET /v1/events/stream
fastify.get('/v1/events/stream', async (req, reply) => {
  // Require events scope
  if (!req.auth.scopes.includes('events')) {
    return reply.code(403).send({ error: 'events scope required' })
  }
  
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  })
  
  // Parse start position
  const lastEventId = req.headers['last-event-id']
  const after = req.query.after
  const startSeq = lastEventId ? Number(lastEventId) : (after ? Number(after) : await store.getLatestEventSeq(tenantId))
  
  // Check if pruned
  const prunedThrough = await store.getEventsPrunedThrough(tenantId)
  if (startSeq <= prunedThrough) {
    reply.raw.write('event: error\ndata: {"code": 410, "message": "event_history_pruned"}\n\n')
    reply.raw.end()
    return
  }
  
  // Send backlog
  const backlog = await store.getEvents(tenantId, startSeq, 1000)
  for (const event of backlog) {
    reply.raw.write(`id: ${event.seq}\n`)
    reply.raw.write(`event: ${event.type}\n`)
    reply.raw.write(`data: ${JSON.stringify(outboxEventJson(event))}\n\n`)
  }
  
  // Set up polling for new events
  const streamId = crypto.randomUUID()
  const cleanup = registerStream(tenantId, streamId, reply.raw)
  
  // Keep-alive comment every 15s
  const keepAlive = setInterval(() => {
    if (reply.raw.destroyed) {
      clearInterval(keepAlive)
      return
    }
    reply.raw.write(':\n\n')
  }, 15000)
  
  // Check for new events every second
  const pollInterval = setInterval(async () => {
    if (reply.raw.destroyed) {
      clearInterval(pollInterval)
      cleanup()
      return
    }
    
    const newEvents = await store.getEvents(tenantId, currentSeq, 100)
    for (const event of newEvents) {
      currentSeq = event.seq
      reply.raw.write(`id: ${event.seq}\n`)
      reply.raw.write(`event: ${event.type}\n`)
      reply.raw.write(`data: ${JSON.stringify(outboxEventJson(event))}\n\n`)
    }
  }, 1000)
  
  // Cleanup on close
  reply.raw.on('close', () => {
    clearInterval(keepAlive)
    clearInterval(pollInterval)
    cleanup()
  })
  
  // Drain timeout (30s)
  const drainTimeout = setTimeout(() => {
    if (!reply.raw.writableEnded) {
      reply.raw.end()
    }
  }, 30000)
})
```

#### 2. Rate Limit Streams
**Add to server config:**
```typescript
const MAX_STREAMS_PER_KEY = 5
const streamCounts = new Map<string, number>()

// In route handler:
const currentCount = streamCounts.get(tenantId) ?? 0
if (currentCount >= MAX_STREAMS_PER_KEY) {
  return reply.code(429).send({ error: 'too_many_streams' })
}
streamCounts.set(tenantId, currentCount + 1)

// In cleanup:
streamCounts.set(tenantId, (streamCounts.get(tenantId) ?? 1) - 1)
```

#### 3. Optimize: One Reader Per Tenant
```typescript
// Global map of active readers
const activeReaders = new Map<string, {
  lastSeq: number
  streams: Set<WritableStream>
  interval: NodeJS.Timeout
}>()

function ensureTenantReader(tenantId: string, store: Store) {
  if (activeReaders.has(tenantId)) return
  
  const reader = {
    lastSeq: 0,
    streams: new Set(),
    interval: setInterval(async () => {
      const events = await store.getEvents(tenantId, reader.lastSeq, 100)
      for (const event of events) {
        reader.lastSeq = event.seq
        const data = `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(outboxEventJson(event))}\n\n`
        for (const stream of reader.streams) {
          stream.write(data)
        }
      }
      
      // Stop reader when last stream closes
      if (reader.streams.size === 0) {
        clearInterval(reader.interval)
        activeReaders.delete(tenantId)
      }
    }, 1000),
  }
  
  activeReaders.set(tenantId, reader)
}
```

#### 4. Client Methods
**TypeScript client:** `packages/client/src/index.ts`
```typescript
async *streamEvents(options?: { after?: number; signal?: AbortSignal }) {
  const response = await this.fetch('/v1/events/stream', {
    headers: { 'Last-Event-ID': options?.after?.toString() ?? '' },
    signal: options?.signal,
  })
  
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    
    // Parse SSE
    const lines = decoder.decode(value).split('\n')
    for (const line of lines) {
      if (line.startsWith('id:')) currentId = line.slice(4).trim()
      if (line.startsWith('data:')) yield JSON.parse(line.slice(6))
    }
  }
}
```

**Python client:** Similar with `sseclient` or manual SSE parsing

#### 5. Tests Required
- Drop connection, resume with Last-Event-ID, get every later event once
- 50 streams of one tenant show 1 store read/sec, not 50
- Client that never reads shows bounded memory and closed stream
- Another tenant's events never appear
- app.close() ends open streams
- 410 for pruned position

---

## Issue #248: Wake webhook delivery as soon as an event commits

### Solution Architecture

#### 1. Add Store Method
**Interface:** `packages/core/src/store/index.ts`
```typescript
interface Store {
  // Existing...
  
  // Issue #248 addition
  watchEvents?(listener: (tenantId: string, seq: number) => void): () => void
}
```

#### 2. Memory Store Implementation
**File:** `packages/core/src/store/memory.ts`
```typescript
class MemoryStore implements Store {
  private eventListeners = new Set<(tenantId: string, seq: number) => void>()
  
  watchEvents(listener: (tenantId: string, seq: number) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }
  
  // In emit():
  async emit(tenantId: string, event: OutboxEvent): Promise<void> {
    // ... existing emit logic ...
    
    // After commit:
    for (const listener of this.eventListeners) {
      listener(tenantId, event.seq)
    }
  }
}
```

#### 3. SQLite Implementation
**File:** `packages/store-sqlite/src/index.ts`
```typescript
class SqliteStore implements Store {
  private dataVersionCheck?: NodeJS.Timeout
  private lastDataVersion = 0
  private eventListeners = new Set<(tenantId: string, seq: number) => void>()
  
  watchEvents(listener: (tenantId: string, seq: number) => void): () => void {
    this.eventListeners.add(listener)
    
    // Start polling if not already running
    if (!this.dataVersionCheck && this.eventListeners.size > 0) {
      this.startDataVersionPolling()
    }
    
    return () => {
      this.eventListeners.delete(listener)
      if (this.eventListeners.size === 0) {
        this.stopDataVersionPolling()
      }
    }
  }
  
  private startDataVersionPolling() {
    this.dataVersionCheck = setInterval(() => {
      const version = this.db.prepare('PRAGMA data_version').pluck().get() as number
      if (version !== this.lastDataVersion) {
        this.lastDataVersion = version
        this.checkForNewEvents()
      }
    }, 500)
  }
  
  private async checkForNewEvents() {
    // Read last seq for each tenant and notify
    const rows = this.db.prepare('SELECT tenant_id, MAX(seq) as seq FROM events GROUP BY tenant_id').all()
    for (const row of rows) {
      for (const listener of this.eventListeners) {
        listener(row.tenant_id, row.seq)
      }
    }
  }
}
```

#### 4. PostgreSQL Implementation
**File:** `packages/store-postgres/src/index.ts`
```typescript
class PostgresStore implements Store {
  private notifyConnection?: pg.Client
  private eventListeners = new Set<(tenantId: string, seq: number) => void>()
  
  async watchEvents(listener: (tenantId: string, seq: number) => void): Promise<() => void> {
    this.eventListeners.add(listener)
    
    // Set up LISTEN if not already
    if (!this.notifyConnection) {
      await this.setupNotifyConnection()
    }
    
    return () => {
      this.eventListeners.delete(listener)
    }
  }
  
  private async setupNotifyConnection() {
    this.notifyConnection = new pg.Client(this.config)
    await this.notifyConnection.connect()
    
    const channel = `nostro_events_${this.schema}`
    await this.notifyConnection.query(`LISTEN ${channel}`)
    
    this.notifyConnection.on('notification', (msg) => {
      if (msg.channel === channel) {
        const { tenantId, seq } = JSON.parse(msg.payload)
        for (const listener of this.eventListeners) {
          listener(tenantId, seq)
        }
      }
    })
    
    this.notifyConnection.on('error', async (err) => {
      console.error('LISTEN connection error:', err)
      await this.reconnectNotify()
    })
  }
  
  private async reconnectNotify() {
    // Exponential backoff reconnection
    // After reconnect, wake all tenants once
  }
  
  // In emit():
  async emit(tenantId: string, event: OutboxEvent): Promise<void> {
    await client.query(/* ... existing emit ... */)
    
    // NOTIFY in same transaction
    const channel = `nostro_events_${this.schema}`
    const payload = JSON.stringify({ tenantId, seq: event.seq })
    await client.query(`NOTIFY ${channel}, '${payload}'`)
  }
}
```

#### 5. MySQL Implementation
**No watchEvents() - document that timer is enough**

#### 6. Update Serve Command
**File:** `packages/cli/src/commands/serve.ts` or similar
```typescript
// Set up wake listener if store supports it
if (store.watchEvents) {
  const wakeHandlers = new Map<string, Set<() => void>>()
  
  const unwatch = store.watchEvents((tenantId, seq) => {
    const handlers = wakeHandlers.get(tenantId)
    if (handlers) {
      for (const handler of handlers) {
        handler()
      }
    }
  })
  
  // Register handler for each tenant
  function registerWakeHandler(tenantId: string, handler: () => void) {
    if (!wakeHandlers.has(tenantId)) {
      wakeHandlers.set(tenantId, new Set())
    }
    wakeHandlers.get(tenantId)!.add(handler)
  }
}

// In delivery loop:
async function deliveryLoop(tenantId: string) {
  while (true) {
    await deliverWebhooks(/* ... */)
    
    if (store.watchEvents) {
      await waitForWake(tenantId)
    } else {
      await sleep(deliveryInterval)
    }
  }
}
```

#### 7. Wake Deduplication
```typescript
// Coalesce wakes within 200ms
const pendingWakes = new Map<string, NodeJS.Timeout>()

function wakeDelivery(tenantId: string) {
  if (pendingWakes.has(tenantId)) return
  
  const timeout = setTimeout(() => {
    pendingWakes.delete(tenantId)
    triggerDelivery(tenantId)
  }, 200)
  
  pendingWakes.set(tenantId, timeout)
}
```

#### 8. Tests Required
- Conformance test: commit wakes, rollback doesn't
- PostgreSQL: write on another connection, receiver gets within 1s (--delivery-interval 60)
- End listening connection, write events, none lost
- SQLite: second process writes, first process receives
- API resolution delivered within 1s (--delivery-interval 60)
- 100 events in one transaction cause one wake-up

---

## Issue #249: Accept Idempotency-Key on requests that change the books

### Solution Architecture

#### 1. Add Idempotency Storage
**Interface:** `packages/core/src/store/index.ts`
```typescript
interface IdempotencyKey {
  tenantId: string
  key: string
  fingerprint: string  // SHA-256 of method+path+body
  response: unknown
  createdAt: Date
}

interface Store {
  // Existing...
  
  // Issue #249 additions
  getIdempotencyKey(tenantId: string, key: string): Promise<IdempotencyKey | null>
  setIdempotencyKey(tenantId: string, key: string, fingerprint: string, response: unknown): Promise<void>
  expireIdempotencyKeys(before: Date): Promise<number>
}
```

#### 2. Database Migrations
```sql
CREATE TABLE idempotency_keys (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response TEXT NOT NULL,  -- JSON
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, key)
);
CREATE INDEX idx_idempotency_keys_expiry ON idempotency_keys(tenant_id, created_at);
```

#### 3. Fingerprint Calculation
**File:** `packages/core/src/idempotency.ts` (create)
```typescript
import { createHash } from 'node:crypto'

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const sorted = Object.keys(value).sort()
    const pairs = sorted.map(k => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`)
    return `{${pairs.join(',')}}`
  }
  return JSON.stringify(value)
}

export function calculateFingerprint(method: string, path: string, body: unknown): string {
  const stable = `${method}:${path}:${stableStringify(body)}`
  return createHash('sha256').update(stable, 'utf8').digest('hex')
}

export function parseIdempotencyKey(header: string | undefined): string | null {
  if (!header) return null
  // Remove quotes if quoted string
  const key = header.startsWith('"') ? header.slice(1, -1) : header
  if (key.length < 1 || key.length > 255) return null
  return key
}
```

#### 4. Middleware/Handler Wrapper
**File:** `packages/server/src/middleware/idempotency.ts` (create)
```typescript
export function withIdempotency<T>(
  handler: (req: Request, store: Store) => Promise<T>
): (req: Request, store: Store) => Promise<T> {
  return async (req, store) => {
    const key = parseIdempotencyKey(req.headers['idempotency-key'])
    if (!key) {
      // No key provided, run normally
      return handler(req, store)
    }
    
    const tenantId = req.auth.tenantId
    const fingerprint = calculateFingerprint(req.method, req.url, req.body)
    
    // Check for existing key
    const existing = await store.getIdempotencyKey(tenantId, key)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new Error('Idempotency key reused with different request (422)')
      }
      // Return cached response
      return {
        ...existing.response,
        headers: { 'Idempotent-Replayed': 'true' }
      } as T
    }
    
    // Check for in-flight (via primary key conflict detection)
    const lock = Symbol('lock')
    const inflightKeys = new Map<string, typeof lock>()
    const lockKey = `${tenantId}:${key}`
    
    if (inflightKeys.has(lockKey)) {
      throw new Error('Request with this idempotency key is in flight (409)')
    }
    
    inflightKeys.set(lockKey, lock)
    
    try {
      // Execute handler
      const result = await handler(req, store)
      
      // Store result with key
      await store.setIdempotencyKey(tenantId, key, fingerprint, result)
      
      // Expire old keys (remove up to 100 older than 24h)
      const expireBefore = new Date(Date.now() - 24 * 3600 * 1000)
      await store.expireIdempotencyKeys(expireBefore)
      
      return result
    } finally {
      inflightKeys.delete(lockKey)
    }
  }
}
```

#### 5. Apply to Routes
**Files:**
- `packages/server/src/routes/journal.ts` - POST /v1/journal
- `packages/server/src/routes/exceptions.ts` - POST /v1/exceptions/{id}/resolve
- `packages/server/src/routes/expectations.ts` - POST /v1/expectations

```typescript
// POST /v1/journal
fastify.post('/v1/journal', withIdempotency(async (req) => {
  // ... existing handler ...
}))

// POST /v1/exceptions/:id/resolve
fastify.post('/v1/exceptions/:id/resolve', withIdempotency(async (req) => {
  // ... existing handler ...
}))

// POST /v1/expectations
fastify.post('/v1/expectations', withIdempotency(async (req) => {
  // ... existing handler ...
}))
```

#### 6. Update Core Functions
**Files:**
- `packages/core/src/exceptions/index.ts` - decideException()
- `packages/core/src/journal/index.ts` - postManualEntry()

Add optional `beforeCommit` callback:
```typescript
export async function decideException(
  options: DecideOptions,
  beforeCommit?: (tx: Transaction, result: Decision) => Promise<void>
): Promise<Decision> {
  return await options.store.transaction(async (tx) => {
    // ... existing logic ...
    
    if (beforeCommit) {
      await beforeCommit(tx, decision)
    }
    
    return decision
  })
}
```

Use in server:
```typescript
const result = await decideException(options, async (tx, decision) => {
  await tx.setIdempotencyKey(tenantId, key, fingerprint, decision)
})
```

#### 7. Tests Required
- Same key + same request = cached response
- Same key + different request = 422
- Same key while first running = 409 (or detect via PK conflict)
- Only successful responses cached
- Keys expire after 24h
- One tenant's key never returns another tenant's response
- Same journal entry sent twice = one entry created
- Transaction fails after effect → neither effect nor key stored

---

## Implementation Order

**Recommended sequence:**

1. **Issue #249 (Idempotency)** - 2-3 hours
   - Cleanest boundaries
   - No dependencies on other issues
   - Tests are straightforward

2. **Issue #246 (Webhook Retry)** - 3-4 hours
   - Core webhook improvements
   - Needed before SSE makes sense
   - Most test infrastructure

3. **Issue #248 (Commit Wake)** - 2-3 hours
   - Improves #246 performance
   - Database-specific implementations
   - Reconnection logic

4. **Issue #247 (SSE)** - 2-3 hours
   - Builds on streaming infrastructure
   - Client implementations
   - Most visible feature

**Total: 9-13 hours**

---

## Testing Strategy

### Unit Tests
- Backoff calculation
- Retry-After parsing
- Failure classification
- Fingerprint calculation
- SSE parsing

### Integration Tests
- Fake clock for backoff testing
- Fake fetch for webhook testing
- Multi-process for SQLite wake testing
- PostgreSQL NOTIFY/LISTEN testing

### Conformance Tests
- All stores pass same test suite
- Cross-store compatibility
- Migration reversibility

---

## Documentation Updates Required

1. **docs/webhooks.md**
   - Retry policy details
   - Parking behavior
   - Delay expectations per store

2. **packages/server/README.md**
   - New SSE endpoint
   - Idempotency-Key header
   - Status endpoint

3. **API Documentation**
   - OpenAPI specs for new routes
   - SSE event format
   - Idempotency behavior

4. **Client Documentation**
   - streamEvents() usage
   - stream_events() usage (Python)
   - Idempotency-Key examples

---

## Migration Path

1. Run migrations on all stores
2. Deploy server with new routes
3. Update clients to support new features
4. Enable features via config
5. Monitor and tune backoff/parking parameters

---

## Success Criteria

### Issue #246
✅ Retry state stored across restarts
✅ Exponential backoff with jitter
✅ Retry-After honored (both formats)
✅ Failures classified correctly
✅ Events can be parked and unparked
✅ Parked events don't block later ones
✅ Replay clears retry state
✅ All stores pass conformance tests

### Issue #247
✅ SSE endpoint returns text/event-stream
✅ Events have id/event/data
✅ Backlog sent first
✅ New events streamed in real-time
✅ Last-Event-ID and ?after supported
✅ 410 for pruned positions
✅ Comment every 15s
✅ Max 5 streams per key
✅ One reader per tenant
✅ Clients reconnect and resume
✅ app.close() ends streams

### Issue #248
✅ watchEvents() in Memory, SQLite, PostgreSQL
✅ Commits wake, rollbacks don't
✅ Reconnection logic works
✅ No events lost during reconnection
✅ Wakes deduplicated within 200ms
✅ Delivery under 1s (vs 5s default)
✅ Documentation describes per-store behavior

### Issue #249
✅ Idempotency-Key parsed (quoted and bare)
✅ Fingerprint calculated with sorted JSON
✅ Same request returns cached response
✅ Different request returns 422
✅ In-flight request returns 409
✅ Only successful responses cached
✅ Keys expire after 24h
✅ Works on all 3 target routes
✅ Transaction atomicity preserved
✅ All stores pass conformance tests

---

This implementation plan provides a complete roadmap for implementing all 4 issues. Each issue is broken down into concrete steps with file locations, code snippets, and test requirements.
