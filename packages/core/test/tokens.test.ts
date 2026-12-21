import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  MemoryStore,
  Money,
  NETWORK_PASSPHRASES,
  NATIVE,
  asset,
  contractAsset,
  contractIdOf,
  doctor,
  reconcile,
  registerToken,
  resolveAssetForAmount,
} from '../src/index.js'

const CIRCLE = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const CIRCLE_USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
const ACCOUNT = `G${'A'.repeat(55)}`

describe('SAC identity and contract tokens (#178)', () => {
  it('computes Circle pubnet USDC SAC contract id', () => {
    const usdc = asset('USDC', CIRCLE)
    expect(contractIdOf(usdc, NETWORK_PASSPHRASES.public!)).toBe(CIRCLE_USDC_SAC)
  })

  it('property: registered SAC id always canonicalises to its classic asset on both networks', async () => {
    const store = new MemoryStore()
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('public', 'testnet'),
        fc.stringMatching(/^[A-Z0-9]{1,12}$/),
        async (network, code) => {
          const classic = asset(code, CIRCLE)
          const passphrase = NETWORK_PASSPHRASES[network]!
          const sac = contractIdOf(classic, passphrase)!
          expect(sac).toMatch(/^C[A-Z2-7]{55}$/)
          await registerToken(classic, { store, network, passphrase })
          const resolved = await resolveAssetForAmount(store, contractAsset(sac), network)
          expect(resolved.asset).toBe(classic)
          expect(resolved.decimals).toBe(7)
        },
      ),
      { numRuns: 20 },
    )
    await store.close()
  })

  it('refuses unregistered contract tokens and keeps USDC-symbol lookalike as WRONG_ASSET', async () => {
    const store = new MemoryStore()
    const fakeContract = contractAsset(`C${'B'.repeat(55)}`)
    await expect(resolveAssetForAmount(store, fakeContract, 'testnet')).rejects.toThrow(/nostro token add/)

    await store.transaction((tx) =>
      tx.upsertTokenRegistration({
        network: 'testnet',
        asset: fakeContract,
        contractId: fakeContract.slice(9),
        decimals: 18,
        symbol: 'USDC',
        name: 'Fake USDC',
      }),
    )

    const usdc = asset('USDC', CIRCLE)
    await store.transaction(async (tx) => {
      await tx.insertExpectation({
        tenantId: 't',
        reference: 'INV-USDC',
        account: ACCOUNT,
        amount: Money.parse('5', usdc),
      })
      await tx.insertMovements([
        {
          tenantId: 't',
          network: 'testnet',
          source: 'rpc',
          externalId: 'fake-1',
          account: ACCOUNT,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('5', fakeContract, 18),
          memo: { type: 'text', value: 'INV-USDC' },
          ledger: 10,
          occurredAt: new Date('2026-10-01T00:00:00Z'),
        },
      ])
    })

    const report = await reconcile({ store, tenantId: 't' })
    expect(report.exceptions.WRONG_ASSET).toBe(1)
    await store.close()
  })

  it('marks contract tokens as not_attested when doctor --attest runs without RPC', async () => {
    const store = new MemoryStore()
    const tok = contractAsset(`C${'C'.repeat(55)}`)
    await store.transaction(async (tx) => {
      await tx.upsertTokenRegistration({ network: 'testnet', asset: tok, contractId: tok.slice(9), decimals: 18 })
      await tx.insertMovements([
        {
          tenantId: 't',
          network: 'testnet',
          source: 'rpc',
          externalId: 'tok-1',
          account: ACCOUNT,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('2', tok, 18),
          ledger: 5,
          occurredAt: new Date('2026-10-01T00:00:00Z'),
        },
      ])
    })
    await reconcile({ store, tenantId: 't' })
    const rep = await doctor({
      store,
      tenantId: 't',
      attest: {
        balances: {
          network: 'testnet',
          snapshot: async (account) => ({ account, ledger: 10, balances: [{ amount: Money.zero(NATIVE), lastModifiedLedger: 1 }] }),
        },
        sources: [],
        accounts: [ACCOUNT],
      },
    })
    expect(rep.ok).toBe(true)
    expect(rep.balances?.find((b) => b.asset === tok)?.status).toBe('not_attested')
    await store.close()
  })
})
