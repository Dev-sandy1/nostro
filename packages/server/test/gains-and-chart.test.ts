/**
 * GET /v1/reports/gains (issue #211) and GET /v1/chart (issue #213).
 */
import { describe, expect, it } from 'vitest'
import type { AssetId } from '@nostro-labs/nostro'
import { DEFAULT_CHART, MemoryStore, Money, NATIVE, costBasis, costBasisJson, setTenantChart } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '../src/index.js'

const T = 'acme'
const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const B = 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H'
const KEY = 'c'.repeat(64)
const headers = { authorization: `Bearer ${KEY}` }
const USD = 'USD' as AssetId
let counter = 0

async function record(store: MemoryStore, over: { account: string; direction: 'credit' | 'debit'; amount: string; day: number; value: string }) {
  counter += 1
  const { inserted } = await store.transaction((tx) =>
    tx.insertMovements([{
      tenantId: T, network: 'testnet', source: 'fixture', externalId: `g-${counter}`, account: over.account,
      direction: over.direction, kind: 'transfer', amount: Money.parse(over.amount, NATIVE), ledger: 100 + counter,
      occurredAt: new Date(Date.UTC(2026, 9, over.day)), txHash: counter.toString(16).padStart(64, '0'),
    }]),
  )
  const m = inserted[0]!
  await store.transaction((tx) => tx.insertValuations([{
    movementId: m.id, tenantId: T, reportingAsset: USD, priceNumerator: 1n, priceDenominator: 1n, priceSource: 'test',
    priceTimestamp: m.occurredAt, value: Money.parse(over.value, USD),
  }]))
  return m
}

describe('GET /v1/reports/gains', () => {
  it('returns the library report as decimal strings, carrying cost through an own transfer', async () => {
    const store = new MemoryStore()
    await record(store, { account: A, direction: 'credit', amount: '100', day: 1, value: '10' })
    const out = await record(store, { account: A, direction: 'debit', amount: '100', day: 5, value: '40' })
    const into = await record(store, { account: B, direction: 'credit', amount: '100', day: 5, value: '40' })
    await store.transaction((tx) => tx.linkInternalTransfer({ tenantId: T, network: 'testnet', txHash: out.txHash!, movementIds: [out.id, into.id], sameEntity: true }))
    await record(store, { account: B, direction: 'debit', amount: '100', day: 9, value: '50' })
    const server = createServer({ store, authenticate: apiKeys({ [KEY]: T }) })
    await server.ready()

    const res = await server.inject({ method: 'GET', url: '/v1/reports/gains?asset=native&method=lifo', headers })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body).toEqual(JSON.parse(JSON.stringify(costBasisJson(await costBasis({ store, tenantId: T, asset: NATIVE, method: 'lifo' })))))
    expect(body).toMatchObject({ realizedGain: '40.0000000', totalCost: '10.0000000', method: 'lifo', reportingAsset: 'USD' })
    expect(body.transfers).toHaveLength(1)

    const onlyBRes = await server.inject({ method: "GET", url: `/v1/reports/gains?asset=native&account=${B}&from=2026-10-09T00:00:00Z`, headers })
    expect(onlyBRes.statusCode, onlyBRes.body).toBe(200)
    const onlyB = onlyBRes.json()
    expect(onlyB.disposals).toHaveLength(1)
    expect(onlyB.transfers).toEqual([])

    for (const url of ['/v1/reports/gains', '/v1/reports/gains?asset=native&method=hifo', '/v1/reports/gains?asset=nope']) {
      expect((await server.inject({ method: 'GET', url, headers })).statusCode, url).toBe(400)
    }
    await server.close()
  })
})

describe('GET /v1/chart', () => {
  it('returns the default chart, then the stored one', async () => {
    const store = new MemoryStore()
    const server = createServer({ store, authenticate: apiKeys({ [KEY]: T }) })
    await server.ready()
    const before = (await server.inject({ method: 'GET', url: '/v1/chart', headers })).json()
    expect(before).toMatchObject({ version: null, chart: { cash: DEFAULT_CHART.cash, receivable: DEFAULT_CHART.receivable, rules: [] } })

    await setTenantChart({ store, tenantId: T, chart: { ...DEFAULT_CHART, receivable: '1200-receivable', rules: [{ label: 'support', expectationRefPrefix: 'SUP-', account_code: '4100-support' }] }, note: 'first' })
    const after = await server.inject({ method: 'GET', url: '/v1/chart', headers })
    expect(after.statusCode).toBe(200)
    expect(after.json()).toMatchObject({ version: 1, note: 'first', chart: { receivable: '1200-receivable', rules: [{ label: 'support', expectationRefPrefix: 'SUP-', account_code: '4100-support' }] } })
    await server.close()
  })
})
