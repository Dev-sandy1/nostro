/** GET /v1/movements?memo=: an exact match on the stored memo value, of any type (#258). */
import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, NATIVE } from '@nostro-labs/nostro'
import type { Memo } from '@nostro-labs/nostro'
import { apiKeys, buildOpenApi, createServer } from '../src/index.js'

const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const KEY = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)

async function setup() {
  const store = new MemoryStore()
  let n = 0
  const pay = (memo: Memo | null) => {
    n += 1
    return {
      tenantId: 'acme',
      network: 'testnet',
      source: 'horizon',
      externalId: `e-${n}`,
      account: A,
      direction: 'credit' as const,
      kind: 'transfer' as const,
      amount: Money.parse('1', NATIVE),
      memo,
      ledger: 100 + n,
      txHash: n.toString(16).padStart(64, '0'),
      occurredAt: new Date('2026-10-01T00:00:00Z'),
    }
  }
  const { inserted } = await store.transaction((tx) =>
    tx.insertMovements([pay({ type: 'text', value: 'INV 7' }), pay({ type: 'id', value: 7n }), pay({ type: 'text', value: '7' }), pay(null)]),
  )
  const server = createServer({ store, authenticate: apiKeys({ [KEY]: 'acme', [OTHER]: 'other' }) })
  return { server, inserted }
}

describe('GET /v1/movements?memo=', () => {
  it('finds movements by exact memo value, of any memo type, in the caller tenant only', async () => {
    const { server, inserted } = await setup()
    const ids = async (query: string, key = KEY) =>
      ((await server.inject({ url: `/v1/movements?${query}`, headers: { authorization: `Bearer ${key}` } })).json().data as { id: string }[]).map((m) => m.id)
    expect(await ids('memo=INV%207')).toEqual([inserted[0]!.id])
    expect(await ids('memo=7')).toEqual([inserted[1]!.id, inserted[2]!.id])
    expect(await ids('memo=inv%207')).toEqual([])
    expect(await ids('memo=INV%207', OTHER)).toEqual([])
    expect((await server.inject({ url: '/v1/movements?memo=', headers: { authorization: `Bearer ${KEY}` } })).statusCode).toBe(400)
  })

  it('is in the OpenAPI document for listMovements, and not for the CSV export', () => {
    const doc = buildOpenApi() as unknown as { paths: Record<string, { get: { parameters: { name: string }[] } }> }
    expect(doc.paths['/v1/movements']!.get.parameters.map((p) => p.name)).toContain('memo')
    expect(doc.paths['/v1/movements.csv']!.get.parameters.map((p) => p.name)).not.toContain('memo')
  })
})
