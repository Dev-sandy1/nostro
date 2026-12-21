import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Money, NATIVE } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { A, migrated, nostro } from './helpers.js'

async function seed(cwd: string): Promise<void> {
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  await store.transaction(async (tx) => {
    await tx.insertExpectation({ tenantId: 'default', reference: 'INV-1', account: A, amount: Money.parse('25', NATIVE), muxedId: 5n })
    await tx.insertExpectation({ tenantId: 'default', reference: 'INVOICE-2026-ACME-CORPORATION-0001', account: A, amount: Money.parse('1', NATIVE) })
    await tx.insertExpectation({ tenantId: 'default', reference: 'BILL-1', account: A, direction: 'debit', amount: Money.parse('1', NATIVE) })
  })
  await store.close()
}

describe('nostro payment-request', () => {
  it('prints the account, M... address, memo, amount and link', async () => {
    const cwd = await migrated()
    await seed(cwd)
    const run = await nostro(cwd, ['payment-request', 'INV-1', '--network', 'testnet'])
    expect(run.code).toBe(0)
    expect(run.stdout).toBe(
      [
        'Payment request for INV-1 (testnet)',
        `  Pay to     ${A}`,
        '  Or to      MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAXP5G   (no memo needed)',
        '  Memo       id: 5',
        '  Amount     25.0000000 XLM',
        `  Link       web+stellar:pay?destination=${A}&amount=25&memo=5&memo_type=MEMO_ID&network_passphrase=Test%20SDF%20Network%20%3B%20September%202015`,
        '',
      ].join('\n'),
    )
  })

  it('prints JSON in the API shape', async () => {
    const cwd = await migrated()
    await seed(cwd)
    const run = await nostro(cwd, ['payment-request', 'INV-1', '--network', 'public', '--json'])
    expect(run.code).toBe(0)
    expect(JSON.parse(run.stdout)).toMatchObject({
      reference: 'INV-1',
      network: 'public',
      account: A,
      memo: { type: 'id', value: '5' },
      amount: '25.0000000',
      asset: 'native',
      uri: `web+stellar:pay?destination=${A}&amount=25&memo=5&memo_type=MEMO_ID`,
      warnings: [],
    })
  })

  it('warns when no memo can identify the payment', async () => {
    const cwd = await migrated()
    await seed(cwd)
    const run = await nostro(cwd, ['payment-request', 'INVOICE-2026-ACME-CORPORATION-0001', '--network', 'public'])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('  Memo       -\n')
    expect(run.stdout).toContain('  Warning    no_memo: ')
  })

  it('refuses a missing or unknown network, an unknown reference and a debit', async () => {
    const cwd = await migrated()
    await seed(cwd)
    expect((await nostro(cwd, ['payment-request', 'INV-1'])).code).toBe(2)
    expect((await nostro(cwd, ['payment-request', 'INV-1', '--network', 'futurenet'])).code).toBe(2)
    const unknown = await nostro(cwd, ['payment-request', 'NOPE', '--network', 'public'])
    expect(unknown.code).toBe(1)
    expect(unknown.stderr).toContain('No expectation NOPE')
    const debit = await nostro(cwd, ['payment-request', 'BILL-1', '--network', 'public'])
    expect(debit.code).toBe(1)
    expect(debit.stderr).toContain('debit')
  })
})
