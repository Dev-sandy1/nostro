import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FakeHorizon } from 'nostro-testkit'
import { A, B, migrated, nostro, startServe as start } from './helpers.js'

const KEY_RE = /nstk_[A-Za-z0-9_-]{43}/

async function create(cwd: string, label: string, scopes: string, tenant = 'acme') {
  const res = await nostro(cwd, ['keys', 'create', '--tenant', tenant, '--label', label, '--scopes', scopes, '--json'])
  expect(res.code).toBe(0)
  return JSON.parse(res.stdout) as { id: string; key: string }
}

describe('nostro keys', () => {
  it('creates a key once, never lists it, and never stores it', async () => {
    const cwd = await migrated()
    const plain = await nostro(cwd, ['keys', 'create', '--tenant', 'acme', '--label', 'dashboard', '--scopes', 'read,events'])
    const key = KEY_RE.exec(plain.stdout)![0]
    expect(plain.stdout).toContain('shown once')

    const listed = await nostro(cwd, ['keys', 'list'])
    expect(listed.stdout).toContain('dashboard')
    expect(listed.stdout).toContain('read,events')
    expect(listed.stdout).not.toContain(key)
    expect((await nostro(cwd, ['keys', 'list', '--json'])).stdout).not.toContain(key)

    // The database holds a digest, never the key itself.
    expect(readFileSync(join(cwd, 'nostro.db')).includes(Buffer.from(key))).toBe(false)
  })

  it('needs a tenant, a label and scopes, and refuses a scope it does not know', async () => {
    const cwd = await migrated()
    const run = (argv: string[]) => nostro(cwd, ['keys', ...argv])
    expect((await run(['create', '--label', 'x', '--scopes', 'read'])).stderr).toContain('needs --tenant')
    expect((await run(['create', '--tenant', 'acme', '--scopes', 'read'])).stderr).toContain('needs --label')
    expect((await run(['create', '--tenant', 'acme', '--label', 'x'])).stderr).toContain('--scopes needs at least one scope')
    expect((await run(['create', '--tenant', 'acme', '--label', 'x', '--scopes', 'admin'])).stderr).toContain('Unknown scope admin')
    expect((await run(['bogus'])).stderr).toContain('keys needs one of')
  })

  it('revokes a key, and says so when it is revoked again', async () => {
    const cwd = await migrated()
    const made = await create(cwd, 'old', 'read')
    expect((await nostro(cwd, ['keys', 'revoke', made.id])).stdout).toMatch(/is revoked \(since /)
    expect((await nostro(cwd, ['keys', 'revoke', made.id])).stdout).toMatch(/is revoked/)
    expect((await nostro(cwd, ['keys', 'revoke', 'nope'])).stderr).toContain('No key with id nope.')
  })

  it('serves a key created while serve runs, and refuses it on the next request once revoked, with the same answer as a wrong key', async () => {
    const cwd = await migrated()
    const h = new FakeHorizon()
    h.payment(10, B, A, '25', { memo: 'INV-1042' })
    await nostro(cwd, ['expect', 'INV-1042', '--account', A, '--amount', '25', '--tenant', 'acme'])
    const made = await create(cwd, 'live', 'read')
    const server = await start(cwd, [], { env: {}, fetch: h.fetch })

    // A key stored after serve started works without a restart.
    const live = await server.get('/v1/expectations', made.key)
    expect(live.status).toBe(200)
    expect((await server.get('/v1/expectations', 'z'.repeat(48))).status).toBe(401)

    await nostro(cwd, ['keys', 'revoke', made.id])
    const revoked = await server.get('/v1/expectations', made.key)
    expect(revoked.status).toBe(401)
    const wrong = await server.get('/v1/expectations', 'z'.repeat(48))
    // A revoked key and a wrong key are indistinguishable to the caller.
    expect(await revoked.json()).toEqual(await wrong.json())
    expect(await server.stop()).toBe(0)

    // The last use was written when serve stopped, so the list now shows it.
    const after = JSON.parse((await nostro(cwd, ['keys', 'list', '--json'])).stdout) as { id: string; lastUsedAt: string | null }[]
    expect(after.find((k) => k.id === made.id)?.lastUsedAt).not.toBeNull()
  })

  it('refuses to serve with no keys at all, from the file or the store', async () => {
    const cwd = await migrated()
    expect((await nostro(cwd, ['serve'], { env: {} })).stderr).toContain('serve needs API keys: create one with "nostro keys create"')
  })
})

describe('nostro keys: expiry, rate and rotation', () => {
  it('creates a key with an expiry and a rate, and lists its state', async () => {
    const cwd = await migrated()
    const res = await nostro(cwd, ['keys', 'create', '--tenant', 'acme', '--label', 'contractor', '--scopes', 'read', '--expires', '30d', '--rate', '60', '--json'])
    expect(res.code).toBe(0)
    const made = JSON.parse(res.stdout) as { id: string; expiresAt: string; ratePerMinute: number }
    expect(made.ratePerMinute).toBe(60)
    const days = (new Date(made.expiresAt).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(29.9)
    expect(days).toBeLessThanOrEqual(30)
    const listed = JSON.parse((await nostro(cwd, ['keys', 'list', '--json'])).stdout) as { id: string; state: string; ratePerMinute: number; expiresAt: string }[]
    expect(listed).toEqual([expect.objectContaining({ id: made.id, state: 'active', ratePerMinute: 60, expiresAt: made.expiresAt })])
    expect((await nostro(cwd, ['keys', 'list'])).stdout).toMatch(/STATE.*EXPIRES.*RATE/)
  })

  it('takes a date for --expires, and refuses a past or malformed one and a bad rate', async () => {
    const cwd = await migrated()
    const base = ['keys', 'create', '--tenant', 'acme', '--label', 'x', '--scopes', 'read']
    const dated = await nostro(cwd, [...base, '--expires', '2099-01-31', '--json'])
    expect(JSON.parse(dated.stdout).expiresAt).toBe('2099-01-31T00:00:00.000Z')
    expect((await nostro(cwd, [...base, '--expires', '2001-01-01'])).stderr).toContain('--expires must be in the future')
    expect((await nostro(cwd, [...base, '--expires', 'soon'])).stderr).toContain('--expires must be a date')
    expect((await nostro(cwd, [...base, '--rate', '0'])).stderr).toContain('--rate must be a whole number')
  })

  it('rotates a key: same tenant, label, scopes and rate, and the old one expires after the overlap', async () => {
    const cwd = await migrated()
    const made = JSON.parse(
      (await nostro(cwd, ['keys', 'create', '--tenant', 'acme', '--label', 'billing', '--scopes', 'read,events', '--rate', '30', '--json'])).stdout,
    ) as { id: string; key: string }
    const before = Date.now()
    const rotated = await nostro(cwd, ['keys', 'rotate', made.id, '--overlap', '2', '--json'])
    expect(rotated.code).toBe(0)
    const body = JSON.parse(rotated.stdout) as { id: string; key: string; label: string; scopes: string[]; ratePerMinute: number; replaced: { id: string; expiresAt: string } }
    expect(body).toMatchObject({ label: 'billing', scopes: ['read', 'events'], ratePerMinute: 30, replaced: { id: made.id } })
    expect(body.key).toMatch(KEY_RE)
    expect(body.key).not.toBe(made.key)
    const overlap = new Date(body.replaced.expiresAt).getTime() - before
    expect(overlap).toBeGreaterThanOrEqual(2 * 3_600_000 - 1000)
    expect(overlap).toBeLessThanOrEqual(2 * 3_600_000 + 60_000)
    const listed = JSON.parse((await nostro(cwd, ['keys', 'list', '--json'])).stdout) as { id: string; replacedBy: string | null }[]
    expect(listed.find((k) => k.id === made.id)?.replacedBy).toBe(body.id)

    const text = await nostro(cwd, ['keys', 'rotate', body.id])
    expect(text.stdout).toMatch(/keeps working until/)
    expect(text.stdout).toMatch(KEY_RE)
  })

  it('refuses to rotate a revoked, an expired or an unknown key', async () => {
    const cwd = await migrated()
    const made = await create(cwd, 'old', 'read')
    await nostro(cwd, ['keys', 'revoke', made.id])
    const revoked = await nostro(cwd, ['keys', 'rotate', made.id])
    expect(revoked.code).toBe(1)
    expect(revoked.stderr).toContain('is revoked')
    const other = await create(cwd, 'other', 'read')
    expect((await nostro(cwd, ['keys', 'rotate', other.id, '--overlap', '0'])).code).toBe(0)
    const expired = await nostro(cwd, ['keys', 'rotate', other.id])
    expect(expired.stderr).toContain('has expired')
    expect(JSON.parse((await nostro(cwd, ['keys', 'list', '--json'])).stdout).find((k: { id: string }) => k.id === other.id).state).toBe('expired')
    expect((await nostro(cwd, ['keys', 'rotate', 'nope'])).stderr).toContain('No key with id nope.')
  })

  it('serve limits a key with --api-rate and answers 429 with Retry-After', async () => {
    const cwd = await migrated()
    const made = await create(cwd, 'busy', 'read')
    const server = await start(cwd, ['--api-rate', '2'], { env: {} })
    try {
      expect((await server.get('/v1/expectations', made.key)).status).toBe(200)
      expect((await server.get('/v1/expectations', made.key)).status).toBe(200)
      const refused = await server.get('/v1/expectations', made.key)
      expect(refused.status).toBe(429)
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
      expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(30)
    } finally {
      await server.stop()
    }
  })
})
