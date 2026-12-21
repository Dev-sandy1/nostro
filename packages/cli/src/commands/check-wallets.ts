import { checkAllWallets } from '@nostro-labs/nostro'
import { COMMON, NETWORK, RATE_LIMIT, accounts as parseAccounts, flag, network, positionals, rateLimit, strings, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, NETWORK_HELP, RATE_LIMIT_HELP, horizonClient, withStore } from '../command.js'
import { json, table, write } from '../io.js'

export const checkWallets: Command = {
  name: 'check-wallets',
  summary: 'Check watched accounts for frozen trustlines, missing trustlines, closures and low/high balances',
  usage: '[options]',
  help: `Reads each watched account from Horizon and checks for WALLET_PROBLEM conditions (#181):
  frozen        Trustline has is_authorized: false
  no_trustline  Account has an open credit expectation for an asset it holds no trustline for
  closed        Account returned HTTP 404 (merged away or never funded)
  low_balance   Spendable balance is below the configured --min limit
  high_balance  Spendable balance is above the configured --max limit

Exits 1 when any problem is found or a wallet read fails; 0 when all checked wallets are healthy.

Options:
${NETWORK_HELP}
${RATE_LIMIT_HELP}
${COMMON_HELP}`,
  options: { ...COMMON, ...NETWORK, ...RATE_LIMIT },
  async run(args, io) {
    positionals(args, 0)
    const tenantId = tenant(args, io)
    const asJson = flag(args, 'json')
    const client = horizonClient(network(args, io), io, rateLimit(args))

    return withStore(args, io, async (store) => {
      const explicitAccounts = strings(args, 'account').length > 0 ? parseAccounts(args, io) : undefined
      const reports = await checkAllWallets({
        store,
        client,
        tenantId,
        ...(explicitAccounts === undefined ? {} : { accounts: explicitAccounts }),
      })

      const hasProblems = reports.some((r) => r.problems.length > 0 || r.error !== null)
      if (asJson) {
        await write(io.stdout, json({ ok: !hasProblems, reports }))
        return hasProblems ? 1 : 0
      }

      if (reports.length === 0) {
        await write(io.stdout, 'No accounts to check.\n')
        return 0
      }

      const rows: string[][] = [['ACCOUNT', 'STATUS', 'PROBLEM', 'ASSET', 'DETAIL']]
      for (const r of reports) {
        if (r.error !== null) {
          rows.push([r.account, 'error', '-', '-', r.error])
        } else if (r.problems.length === 0) {
          rows.push([r.account, 'ok', '-', '-', r.resolved.length > 0 ? `resolved ${r.resolved.length} exception(s)` : 'healthy'])
        } else {
          for (const p of r.problems) {
            rows.push([r.account, 'problem', p.problem, p.asset, p.detail])
          }
        }
      }
      await write(io.stdout, table(rows))
      return hasProblems ? 1 : 0
    })
  },
}
