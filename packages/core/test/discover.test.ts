import { describe, expect, it } from 'vitest'
import { MemoryStore, discoverSponsoredAccounts } from '../src/index.js'
import { FakeHorizon } from '../../testkit/src/index.js'

const T1 = 'tenant-1'
const T2 = 'tenant-2'
const SPONSOR = `G${'S'.repeat(55)}`
const W1 = `G${'1'.repeat(55)}`
const W2 = `G${'2'.repeat(55)}`
const W3 = `G${'3'.repeat(55)}`
const TRUSTLINE_ONLY = `G${'4'.repeat(55)}`
const OTHER_SPONSOR = `G${'Z'.repeat(55)}`

describe('sponsored wallet discovery (#183)', () => {
  it('pages /accounts?sponsor=, ignores trustline-only accounts, enforces max, and keeps removals unwatched', async () => {
    const store = new MemoryStore()
    const hz = new FakeHorizon()
    hz.accounts.set(W1, { id: W1, last_modified_ledger: 1, sponsor: SPONSOR, balances: [] })
    hz.accounts.set(W2, { id: W2, last_modified_ledger: 2, sponsor: SPONSOR, balances: [] })
    hz.accounts.set(W3, { id: W3, last_modified_ledger: 3, sponsor: SPONSOR, balances: [] })
    hz.accounts.set(TRUSTLINE_ONLY, {
      id: TRUSTLINE_ONLY,
      last_modified_ledger: 4,
      sponsor: OTHER_SPONSOR,
      balances: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: OTHER_SPONSOR, balance: '1.0000000', sponsor: SPONSOR }],
    })

    await store.transaction(async (tx) => {
      await tx.addDiscoveryRule({ tenantId: T1, sponsor: SPONSOR, maxAccounts: 2 })
      await tx.addDiscoveryRule({ tenantId: T2, sponsor: SPONSOR, maxAccounts: 10 })
    })

    const rep1 = await discoverSponsoredAccounts({ store, client: hz.client(), tenantId: T1, sponsor: SPONSOR, pageSize: 2 })
    expect(rep1.discovered).toBe(2)
    expect(rep1.capped).toBe(true)
    expect(rep1.error).toContain('Discovery limit of 2')
    expect((await store.listWatchedAccounts(T1)).map((w) => w.account)).toEqual([W1, W2])

    // Removing a discovered wallet records it ignored so future runs skip it
    await store.transaction((tx) => tx.removeWatchedAccount(T1, W1))
    const rep1b = await discoverSponsoredAccounts({ store, client: hz.client(), tenantId: T1, sponsor: SPONSOR, pageSize: 2 })
    expect(rep1b.ignoredRemoved).toBe(1)
    expect((await store.listWatchedAccounts(T1)).map((w) => w.account)).not.toContain(W1)

    // Second tenant gets its own independent watched rows for the same sponsor
    const rep2 = await discoverSponsoredAccounts({ store, client: hz.client(), tenantId: T2, sponsor: SPONSOR, pageSize: 2 })
    expect(rep2.discovered).toBe(3)
    expect(rep2.skippedTrustlineOnly).toBe(1)
    expect((await store.listWatchedAccounts(T2)).map((w) => w.account)).toEqual([W1, W2, W3])
  })
})
