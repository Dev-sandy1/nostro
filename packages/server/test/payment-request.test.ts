/**
 * GET /v1/expectations/{id}/payment-request: the route, its documented
 * responses, and tenant isolation.
 */
import { Ajv2020 } from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, NATIVE, asset, encodeAccountId } from '@nostro-labs/nostro'
import { apiKeys, buildOpenApi, createServer } from '../src/index.js'

const ACCOUNT = encodeAccountId(new Uint8Array(32).fill(7))
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)
const ACME = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const addFormats = (formats as unknown as { default: typeof formats.default }).default
const PATH = '/v1/expectations/{id}/payment-request'

async function setup() {
  const store = new MemoryStore()
  const [muxed, plain, debit, cancelled] = await store.transaction(async (tx) => [
    await tx.insertExpectation({ tenantId: 'acme', reference: 'INV-1', account: ACCOUNT, amount: Money.parse('25', USDC), muxedId: 42n }),
    await tx.insertExpectation({ tenantId: 'acme', reference: 'INV-2', account: ACCOUNT, amount: Money.parse('10', NATIVE) }),
    await tx.insertExpectation({ tenantId: 'acme', reference: 'BILL-1', account: ACCOUNT, direction: 'debit', amount: Money.parse('10', NATIVE) }),
    await tx.insertExpectation({ tenantId: 'acme', reference: 'INV-3', account: ACCOUNT, amount: Money.parse('10', NATIVE) }),
  ])
  await store.transaction((tx) => tx.cancelExpectation('acme', cancelled!.id, 'duplicate'))
  const server = createServer({ store, authenticate: apiKeys({ [ACME]: 'acme', [OTHER]: 'other' }) })
  await server.ready()
  return { server, muxed: muxed!, plain: plain!, debit: debit!, cancelled: cancelled! }
}

describe('GET /v1/expectations/{id}/payment-request', () => {
  it('answers in the shape the OpenAPI document gives, for every documented status', async () => {
    const { server, muxed, plain, debit, cancelled } = await setup()
    const doc = buildOpenApi() as unknown as {
      paths: Record<string, { get: { responses: Record<string, { content: Record<string, { schema: object }> }>; security: unknown } }>
      components: object
    }
    const op = doc.paths[PATH]!.get
    expect(op.security).toEqual([{ apiKey: ['read'] }])
    const ajv = new Ajv2020({ strict: false, allErrors: true })
    addFormats(ajv)
    ajv.addSchema({ $id: 'nostro', components: doc.components })
    const conforms = (status: number, body: unknown) => {
      const response = op.responses[String(status)]
      expect(response, `documents ${status}`).toBeDefined()
      const schema = JSON.parse(JSON.stringify(Object.values(response!.content)[0]!.schema).replace(/"#\/components/g, '"nostro#/components')) as object
      const validate = ajv.compile(schema)
      expect(validate(body), ajv.errorsText(validate.errors)).toBe(true)
      ajv.removeSchema(schema)
    }
    const get = async (url: string, key = ACME) => {
      const res = await server.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key}` } })
      conforms(res.statusCode, res.json())
      return res
    }

    const ok = await get(`/v1/expectations/${muxed.id}/payment-request?network=testnet`)
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({
      expectationId: muxed.id,
      reference: 'INV-1',
      network: 'testnet',
      account: ACCOUNT,
      muxedAddress: 'MADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOAAAAAAAAAAAFKY6G',
      memo: { type: 'id', value: '42' },
      amount: '25.0000000',
      asset: USDC,
      uri:
        `web+stellar:pay?destination=${ACCOUNT}&amount=25&asset_code=USDC&asset_issuer=${ISSUER}` +
        '&memo=42&memo_type=MEMO_ID&network_passphrase=Test%20SDF%20Network%20%3B%20September%202015',
      warnings: [],
    })

    const pub = await get(`/v1/expectations/${plain.id}/payment-request?network=public`)
    expect(pub.json().uri).toBe(`web+stellar:pay?destination=${ACCOUNT}&amount=10&memo=INV-2&memo_type=MEMO_TEXT`)

    expect((await get(`/v1/expectations/${plain.id}/payment-request`)).statusCode).toBe(400)
    expect((await get(`/v1/expectations/${plain.id}/payment-request?network=futurenet`)).statusCode).toBe(400)
    expect((await get(`/v1/expectations/nope/payment-request?network=public`)).statusCode).toBe(404)
    const debitRes = await get(`/v1/expectations/${debit.id}/payment-request?network=public`)
    expect(debitRes.statusCode).toBe(422)
    expect(debitRes.json().code).toBe('not_payable')
    const closed = await get(`/v1/expectations/${cancelled.id}/payment-request?network=public`)
    expect(closed.statusCode).toBe(409)
    expect(closed.json().code).toBe('expectation_closed')
  })

  it('reads as absent from another tenant', async () => {
    const { server, muxed } = await setup()
    const res = await server.inject({
      method: 'GET',
      url: `/v1/expectations/${muxed.id}/payment-request?network=public`,
      headers: { authorization: `Bearer ${OTHER}` },
    })
    expect(res.statusCode).toBe(404)
    expect(res.json().code).toBe('not_found')
  })
})
