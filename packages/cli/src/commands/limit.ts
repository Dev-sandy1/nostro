import {
  InvalidAssetError,
  Money,
  NATIVE,
  PrecisionError,
  ValidationError,
  isAccountId,
  isValidAccountId,
  parseAsset,
  walletLimitJson,
} from '@nostro-labs/nostro'
import type { AssetId } from '@nostro-labs/nostro'
import { COMMON, UsageError, flag, positionals, string, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { json, table, write } from '../io.js'

function parseAssetFlag(value: string | undefined, required = true): AssetId | undefined {
  if (value === undefined) {
    if (required) throw new UsageError('Pass --asset <native|CODE:ISSUER>.')
    return undefined
  }
  try {
    return value === 'native' ? NATIVE : parseAsset(value)
  } catch (err) {
    if (err instanceof InvalidAssetError) throw new UsageError(err.message)
    throw err
  }
}

function requireAccountFlag(args: Parameters<Command['run']>[0]): string {
  const account = string(args, 'account')
  if (account === undefined || account.trim() === '') throw new UsageError('Pass --account G....')
  if (!isAccountId(account) || !isValidAccountId(account)) {
    throw new UsageError(`${JSON.stringify(account)} is not a valid G... account id.`)
  }
  return account
}

export const limit: Command = {
  name: 'limit',
  summary: 'Set, list or remove minimum/maximum wallet balance limits',
  usage: '<set|list|remove> [options]',
  help: `Configures spendable balance limits checked by "nostro serve" and "nostro check-wallets" (#181).
For native XLM, spendable balance deducts selling liabilities and the CAP-33 account reserve.

Subcommands:
  set               Set --min and/or --max for --account and --asset
  list              List limits (optionally filtered by --account and --asset)
  remove            Remove the limit for --account and --asset

Options:
  --account <G...>  Watched account id
  --asset <id>      Asset id ("native" or "CODE:ISSUER")
  --min <amount>    Minimum spendable balance
  --max <amount>    Maximum spendable balance
${COMMON_HELP}`,
  options: {
    ...COMMON,
    account: { type: 'string' },
    asset: { type: 'string' },
    min: { type: 'string' },
    max: { type: 'string' },
  },
  async run(args, io) {
    const [sub] = positionals(args, 1)
    if (sub === undefined || !['set', 'list', 'remove'].includes(sub)) {
      throw new UsageError('Usage: nostro limit <set|list|remove> [options]')
    }
    const tenantId = tenant(args, io)
    const asJson = flag(args, 'json')

    return withStore(args, io, async (store) => {
      if (sub === 'set') {
        const account = requireAccountFlag(args)
        const assetId = parseAssetFlag(string(args, 'asset'), true)!
        const minStr = string(args, 'min')
        const maxStr = string(args, 'max')
        if (minStr === undefined && maxStr === undefined) {
          throw new UsageError('Pass --min <amount>, --max <amount>, or both.')
        }
        let minAmount: Money | null = null
        let maxAmount: Money | null = null
        try {
          if (minStr !== undefined) minAmount = Money.parse(minStr, assetId)
          if (maxStr !== undefined) maxAmount = Money.parse(maxStr, assetId)
          const saved = await store.transaction((tx) =>
            tx.setWalletLimit({ tenantId, account, asset: assetId, minAmount, maxAmount }),
          )
          if (asJson) await write(io.stdout, json(walletLimitJson(saved)))
          else {
            await write(
              io.stdout,
              `Set limit for ${saved.account} (${saved.asset}): min=${saved.minAmount?.toString() ?? '-'} max=${saved.maxAmount?.toString() ?? '-'}.\n`,
            )
          }
          return 0
        } catch (err) {
          if (err instanceof PrecisionError || err instanceof ValidationError) throw new UsageError(err.message)
          throw err
        }
      }

      if (sub === 'list') {
        const account = string(args, 'account')
        const assetId = parseAssetFlag(string(args, 'asset'), false)
        const rows = await store.listWalletLimits({
          tenantId,
          ...(account === undefined ? {} : { account }),
          ...(assetId === undefined ? {} : { asset: assetId }),
        })
        if (asJson) {
          await write(io.stdout, json(rows.map(walletLimitJson)))
          return 0
        }
        if (rows.length === 0) {
          await write(io.stdout, 'No wallet limits.\n')
          return 0
        }
        await write(
          io.stdout,
          table([
            ['ACCOUNT', 'ASSET', 'MIN', 'MAX', 'UPDATED'],
            ...rows.map((r) => [
              r.account,
              r.asset,
              r.minAmount?.toString() ?? '-',
              r.maxAmount?.toString() ?? '-',
              r.updatedAt.toISOString(),
            ]),
          ]),
        )
        return 0
      }

      const account = requireAccountFlag(args)
      const assetId = parseAssetFlag(string(args, 'asset'), true)!
      const removed = await store.transaction((tx) => tx.removeWalletLimit(tenantId, account, assetId))
      if (asJson) await write(io.stdout, json({ account, asset: assetId, removed }))
      else await write(io.stdout, removed ? `Removed limit for ${account} (${assetId}).\n` : `No limit for ${account} (${assetId}).\n`)
      return removed ? 0 : 1
    })
  },
}
