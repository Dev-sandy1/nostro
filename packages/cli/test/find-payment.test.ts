/**
 * Finding one payment among many from the CLI (#258): newest first, paging
 * with --after, every filter, show <hash>, and hostile memos.
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { NewMovement } from '@nostro-labs/nostro'
import { Money, NATIVE, encodeAccountId, muxedAddress } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { A, B, migrated, nostro } from './helpers.js'

const C = encodeAccountId(new Uint8Array(32).fill(3))
const hash = (n: number) => n.toString(16).padStart(64, '0')

let n = 0
function movement(over: Partial<NewMovement> = {}): NewMovement {
  n += 1
  return {
    tenantId: 'default',
    network: 'testnet',
    source: 'horizon',
    externalId: `effect-${n}`,
    account: A,
    direction: 'credit',
    kind: 'transfer',
    amount: Money.parse('10', NATIVE),
    counterparty: B,
    memo: null,
    ledger: 1000,
    txHash: hash(n),
    occurredAt: new Date('2026-10-01T12:00:00Z'),
    ...over,
  }
}

async function seed(cwd: string, batch: readonly NewMovement[]): Promise<void> {
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    for (let i = 0; i < batch.length; i += 2000) {
      await store.transaction((tx) => tx.insertMovements(batch.slice(i, i + 2000)))
    }
  } finally {
    await store.close()
  }
}

interface Row {
  id: string
  seq: number
  ledger: number
  txHash: string
  memo: { type: string; value: string } | null
}
const rows = async (cwd: string, argv: string[]): Promise<Row[]> => {
  const run = await nostro(cwd, ['movements', ...argv, '--json'])
  if (run.code !== 0) throw new Error(run.stderr)
  return JSON.parse(run.stdout) as Row[]
}

/** Six payments, recorded out of ledger order. */
async function books() {
  const cwd = await migrated()
  const list = [
    movement({ ledger: 1500, memo: { type: 'text', value: 'INV-1' }, occurredAt: new Date('2026-10-02T09:00:00Z') }),
    movement({ ledger: 1601, memo: { type: 'id', value: 42n }, counterparty: C, occurredAt: new Date('2026-10-03T09:00:00Z') }),
    movement({ ledger: 1000, memo: { type: 'text', value: 'INV-2' }, occurredAt: new Date('2026-10-01T09:00:00Z') }),
    movement({ ledger: 1200, kind: 'fee', direction: 'debit', counterparty: null, amount: Money.fromRaw(100n, NATIVE), occurredAt: new Date('2026-10-01T18:00:00Z') }),
    movement({ ledger: 1300, muxedId: 7n, counterparty: C, memo: { type: 'text', value: 'INV-1' }, occurredAt: new Date('2026-10-02T00:00:00Z') }),
    movement({ ledger: 1100, memo: { type: 'text', value: 'evil\u001b[2J\u202ememo' }, occurredAt: new Date('2026-10-01T12:00:00Z') }),
  ]
  await seed(cwd, list)
  return { cwd, hashes: list.map((m) => m.txHash!) }
}

describe('nostro movements', () => {
  it('lists the newest ledger first, even when recorded out of order', async () => {
    const { cwd } = await books()
    expect((await rows(cwd, [])).map((m) => m.ledger)).toEqual([1601, 1500, 1300, 1200, 1100, 1000])
    expect((await rows(cwd, ['--limit', '3'])).map((m) => m.ledger)).toEqual([1601, 1500, 1300])
    // --after pages in seq order, as the other lists do.
    const all = await rows(cwd, ['--order', 'asc'])
    expect((await rows(cwd, ['--after', String(all[1]!.seq), '--limit', '2'])).map((m) => m.seq)).toEqual([all[2]!.seq, all[3]!.seq])
    const refused = await nostro(cwd, ['movements', '--after', '1', '--order', 'newest'])
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain('cannot be combined')
  })

  it('takes each filter', async () => {
    const { cwd, hashes } = await books()
    expect((await rows(cwd, ['--tx', hashes[1]!])).map((m) => m.txHash)).toEqual([hashes[1]])
    expect((await rows(cwd, ['--tx', hashes[1]!.toUpperCase()])).map((m) => m.txHash)).toEqual([hashes[1]])
    expect((await rows(cwd, ['--payer', C])).map((m) => m.ledger)).toEqual([1601, 1300])
    expect((await rows(cwd, ['--kind', 'fee'])).map((m) => m.ledger)).toEqual([1200])
    expect((await rows(cwd, ['--memo', 'INV-1'])).map((m) => m.ledger)).toEqual([1500, 1300])
    expect((await rows(cwd, ['--memo', '42'])).map((m) => m.ledger)).toEqual([1601])
    expect(await rows(cwd, ['--memo', 'inv-1'])).toEqual([])
    // --from includes its date; --to does not.
    expect((await rows(cwd, ['--from', '2026-10-02'])).map((m) => m.ledger)).toEqual([1601, 1500, 1300])
    expect((await rows(cwd, ['--to', '2026-10-02'])).map((m) => m.ledger)).toEqual([1200, 1100, 1000])
    expect((await rows(cwd, ['--from-ledger', '1200', '--to-ledger', '1500'])).map((m) => m.ledger)).toEqual([1300, 1200])
    const jsonl = await nostro(cwd, ['movements', '--jsonl', '--limit', '2'])
    expect(jsonl.stdout.trimEnd().split('\n').map((l) => (JSON.parse(l) as Row).ledger)).toEqual([1601, 1500])
  })

  it('combines filters', async () => {
    const { cwd } = await books()
    expect((await rows(cwd, ['--memo', 'INV-1', '--payer', C])).map((m) => m.ledger)).toEqual([1300])
    expect((await rows(cwd, ['--payer', C, '--from', '2026-10-03'])).map((m) => m.ledger)).toEqual([1601])
  })

  it('refuses bad filter values', async () => {
    const { cwd } = await books()
    for (const [argv, message] of [
      [['--tx', 'abc'], '--tx takes a transaction hash'],
      [['--payer', 'nope'], '--payer takes a G... account'],
      [['--kind', 'gift'], '--kind takes'],
      [['--from', 'yesterday'], '--from must be a date'],
      [['--from', '2026-10-02', '--to', '2026-10-01'], '--to must be after --from'],
      [['--json', '--jsonl'], 'not both'],
    ] as const) {
      const run = await nostro(cwd, ['movements', ...argv])
      expect(run.code, argv.join(' ')).toBe(2)
      expect(run.stderr).toContain(message)
    }
  })

  it('shows the transaction and the M... address, and prints a hostile memo escaped', async () => {
    const { cwd, hashes } = await books()
    const run = await nostro(cwd, ['movements'])
    expect(run.code).toBe(0)
    expect(run.stdout).toMatch(/TRANSACTION.*TO \(M\.\.\.\)/)
    expect(run.stdout).toContain(hashes[4]!)
    expect(run.stdout).toContain(muxedAddress(A, 7n))
    expect(run.stdout).toContain('evil\\u001b[2J\\u202ememo')
    expect(run.stdout).not.toContain('\u001b')
    expect(run.stdout).not.toContain('\u202e')
  })

  it('pages through 12,000 movements with --after and sees each once', async () => {
    const cwd = await migrated()
    await seed(cwd, Array.from({ length: 12_000 }, (_, i) => movement({ ledger: 100_000 - i, txHash: hash(1_000_000 + i) })))
    const seen = new Set<string>()
    let after = 0
    let pages = 0
    for (;;) {
      const page = await rows(cwd, ['--after', String(after), '--limit', '5000'])
      for (const m of page) {
        expect(seen.has(m.id)).toBe(false)
        seen.add(m.id)
      }
      pages += 1
      if (page.length < 5000) break
      after = page[page.length - 1]!.seq
    }
    expect(seen.size).toBe(12_000)
    expect(pages).toBe(3)
  }, 120_000)
})

describe('nostro show <hash>', () => {
  it('shows the one movement of a transaction', async () => {
    const { cwd, hashes } = await books()
    const run = await nostro(cwd, ['show', hashes[0]!])
    expect(run.code).toBe(0)
    expect(run.stdout).toMatch(/^Movement /)
    expect(run.stdout).toContain(`transaction ${hashes[0]}`)
  })

  it('lists the movements of a transaction with several and asks for an id', async () => {
    const cwd = await migrated()
    const tx = 'f'.repeat(64)
    await seed(cwd, [movement({ txHash: tx, ledger: 900 }), movement({ txHash: tx, ledger: 900, kind: 'fee', direction: 'debit', counterparty: null, amount: Money.fromRaw(100n, NATIVE) })])
    const run = await nostro(cwd, ['show', tx])
    expect(run.code).toBe(1)
    expect(run.stdout.trimEnd().split('\n')).toHaveLength(3)
    expect(run.stderr).toContain('has 2 movements')
    expect(run.stderr).toContain('nostro show <id>')
    const asJson = await nostro(cwd, ['show', tx, '--json'])
    expect(JSON.parse(asJson.stdout)).toMatchObject({ txHash: tx, movements: [{ txHash: tx }, { txHash: tx }] })
  })

  it('says so for a hash it does not know', async () => {
    const { cwd } = await books()
    const run = await nostro(cwd, ['show', 'e'.repeat(64)])
    expect(run.code).toBe(1)
    expect(run.stderr).toContain('no movement of that transaction is recorded')
  })
})
