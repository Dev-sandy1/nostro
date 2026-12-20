import type { AssetId, Direction, Disposition, Movement, MovementKind, MovementQuery } from '@nostro-labs/nostro'
import {
  DISPOSITIONS,
  InvalidAssetError,
  MOVEMENT_KINDS,
  Money,
  NATIVE,
  PrecisionError,
  isAccountId,
  movementJson,
  muxedAddress,
  parseAsset,
} from '@nostro-labs/nostro'
import { COMMON, UsageError, afterSeq, date, flag, integer, machineFormat, positionals, string, tenant } from '../args.js'
import { withBackend } from '../backend.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { assetLabel, memoLabel, when } from '../format.js'
import { json, table, write } from '../io.js'

/** The M... address a payment was sent to, or '' when it went to the plain account. */
export function muxedLabel(m: Pick<Movement, 'account' | 'muxedId'>): string {
  if (m.muxedId === null) return ''
  try {
    return muxedAddress(m.account, m.muxedId)
  } catch {
    return `id ${m.muxedId.toString()}`
  }
}

/** The movements table: when, what, who, memo, transaction and M... address. Cells are escaped by `table()`. */
export function movementsTable(list: readonly Movement[]): string {
  return table([
    ['OCCURRED (UTC)', 'DISPOSITION', 'DIRECTION', 'AMOUNT', 'COUNTERPARTY', 'MEMO', 'LEDGER', 'TRANSACTION', 'TO (M...)', 'SEQ', 'ID'],
    ...list.map((m) => [
      when(m.occurredAt),
      m.disposition,
      m.direction,
      `${m.amount.toString()} ${assetLabel(m.amount.asset)}`,
      m.counterparty ?? '',
      memoLabel(m.memo),
      String(m.ledger),
      m.txHash ?? '',
      muxedLabel(m),
      String(m.seq),
      m.id,
    ]),
  ])
}

const TX_HASH = /^[0-9a-fA-F]{64}$/

export const movements: Command = {
  name: 'movements',
  summary: 'Find payments and other movements: newest ledger first, by hash, payer, memo or date',
  usage: '[options]',
  help: `Lists the movements nostro has ingested: each payment or fee on a watched account, with where it
stands (its disposition). The newest ledger comes first. Use "nostro show <id or tx hash>" to see
what happened to one.

To find the payment a customer tells you about:

  nostro movements --tx <hash>                 the movements of one transaction
  nostro movements --memo INV-1042             an exact memo, of any type (text, id or hash)
  nostro movements --payer <G...> --from 2026-10-30 --to 2026-10-31

Filters combine. To page through everything, use --after <seq>: it lists in seq (recording)
order, as the other lists do, from just after that seq; pass the SEQ of the last row for the next
page. Newest-first cannot be paged with --after.

Options:
  --tx <hash>         Only this transaction (64 hex characters)
  --payer <G...>      Only movements with this counterparty
  --memo <value>      Exact memo value: a text memo's text, an id memo's digits, a hash memo's hex
  --kind <k>          ${MOVEMENT_KINDS.join(', ')}
  --from <date>       Occurred on or after this date (2026-10-31) or instant, inclusive
  --to <date>         Occurred before this date or instant, exclusive (as in export)
  --from-ledger <n>   Ledger on or after this one
  --to-ledger <n>     Ledger before this one
  --disposition <d>   pending, allocated, partial, exception or ignored
  --account <G...>    Only this watched account
  --asset <id>        native or CODE:ISSUER or contract:C...
  --direction <d>     credit or debit
  --amount <n>        Exact amount (requires --asset)
  --min-amount <n>    Minimum amount, inclusive (requires --asset)
  --max-amount <n>    Maximum amount, inclusive (requires --asset)
  --decimals <n>      Decimals for contract: assets
  --after <seq>       Page in seq order, after this seq
  --order <o>         newest (default without --after), asc (default with --after) or desc, by seq
  --limit <n>         At most this many (default 100, up to 10000)
  --jsonl             One JSON record per line; --json prints one array
${COMMON_HELP}`,
  options: {
    ...COMMON,
    disposition: { type: 'string' },
    account: { type: 'string' },
    asset: { type: 'string' },
    direction: { type: 'string' },
    amount: { type: 'string' },
    'min-amount': { type: 'string' },
    'max-amount': { type: 'string' },
    decimals: { type: 'string' },
    order: { type: 'string' },
    limit: { type: 'string' },
    after: { type: 'string' },
    tx: { type: 'string' },
    payer: { type: 'string' },
    kind: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    'from-ledger': { type: 'string' },
    'to-ledger': { type: 'string' },
    memo: { type: 'string' },
    jsonl: { type: 'boolean' },
  },
  async run(args, io) {
    positionals(args, 0)
    const tenantId = tenant(args, io)
    const limit = integer(args, 'limit', 100, 1, 10_000)
    const format = machineFormat(args)
    const after = afterSeq(args)
    const disposition = string(args, 'disposition')
    if (disposition !== undefined && !(DISPOSITIONS as readonly string[]).includes(disposition)) {
      throw new UsageError(`--disposition takes ${DISPOSITIONS.join(', ')}; not ${JSON.stringify(disposition)}.`)
    }
    const account = string(args, 'account')
    const direction = string(args, 'direction')
    if (direction !== undefined && direction !== 'credit' && direction !== 'debit') {
      throw new UsageError('--direction takes credit or debit.')
    }
    const orderRaw = string(args, 'order')
    if (orderRaw !== undefined && orderRaw !== 'asc' && orderRaw !== 'desc' && orderRaw !== 'newest') {
      throw new UsageError('--order takes newest, asc or desc.')
    }
    if (orderRaw === 'newest' && after !== undefined) {
      throw new UsageError('--after pages in seq order; it cannot be combined with --order newest.')
    }
    const order: NonNullable<MovementQuery['order']> = orderRaw ?? (after === undefined ? 'newest' : 'asc')

    const tx = string(args, 'tx')
    if (tx !== undefined && !TX_HASH.test(tx)) throw new UsageError('--tx takes a transaction hash: 64 hex characters.')
    const payer = string(args, 'payer')
    if (payer !== undefined && !isAccountId(payer)) throw new UsageError('--payer takes a G... account id.')
    const kind = string(args, 'kind')
    if (kind !== undefined && !(MOVEMENT_KINDS as readonly string[]).includes(kind)) {
      throw new UsageError(`--kind takes ${MOVEMENT_KINDS.join(', ')}; not ${JSON.stringify(kind)}.`)
    }
    const memo = string(args, 'memo')
    if (memo !== undefined && memo === '') throw new UsageError('--memo needs a value.')
    const from = date(args, 'from')
    const to = date(args, 'to')
    if (from !== undefined && to !== undefined && to.getTime() <= from.getTime()) {
      throw new UsageError('--to must be after --from.')
    }
    const fromLedger = string(args, 'from-ledger') === undefined ? undefined : integer(args, 'from-ledger', 1, 1, 2 ** 32 - 1)
    const toLedger = string(args, 'to-ledger') === undefined ? undefined : integer(args, 'to-ledger', 1, 1, 2 ** 32 - 1)

    const assetRaw = string(args, 'asset')
    let asset: AssetId | undefined
    if (assetRaw !== undefined) {
      try {
        asset = assetRaw === 'native' ? NATIVE : parseAsset(assetRaw)
      } catch (err) {
        if (err instanceof InvalidAssetError) throw new UsageError(err.message)
        throw err
      }
    }
    const amountRaw = string(args, 'amount')
    const minRaw = string(args, 'min-amount')
    const maxRaw = string(args, 'max-amount')
    const decimalsArg = string(args, 'decimals') === undefined ? undefined : integer(args, 'decimals', 7, 0, 38)
    const hasAmount = amountRaw !== undefined || minRaw !== undefined || maxRaw !== undefined
    if (hasAmount && asset === undefined) throw new UsageError('--amount, --min-amount and --max-amount require --asset.')
    if (hasAmount && asset!.startsWith('contract:') && decimalsArg === undefined) {
      throw new UsageError('contract: assets require --decimals with amount filters.')
    }
    const parseMoney = (raw: string | undefined): Money | undefined => {
      if (raw === undefined) return undefined
      try {
        return Money.parse(raw, asset!, decimalsArg)
      } catch (err) {
        if (err instanceof PrecisionError) throw new UsageError(err.message)
        throw err
      }
    }
    const amount = parseMoney(amountRaw)
    const minAmount = parseMoney(minRaw)
    const maxAmount = parseMoney(maxRaw)

    const list = await withBackend(args, io, (backend) =>
      backend.listMovements({
        tenantId,
        limit,
        order,
        ...(after === undefined ? {} : { afterSeq: after }),
        ...(disposition === undefined ? {} : { disposition }),
        ...(account === undefined ? {} : { account }),
        ...(asset === undefined ? {} : { asset: assetRaw }),
        ...(direction === undefined ? {} : { direction: direction as Direction }),
        ...(amountRaw === undefined ? {} : { amount: amountRaw }),
        ...(minRaw === undefined ? {} : { minAmount: minRaw }),
        ...(maxRaw === undefined ? {} : { maxAmount: maxRaw }),
        ...(decimalsArg === undefined ? {} : { decimals: decimalsArg }),
        ...(tx === undefined ? {} : { txHash: tx.toLowerCase() }),
        ...(payer === undefined ? {} : { counterparty: payer }),
        ...(kind === undefined ? {} : { kind }),
        ...(memo === undefined ? {} : { memo }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(fromLedger === undefined ? {} : { fromLedger }),
        ...(toLedger === undefined ? {} : { toLedger }),
      }),
    )

    if (format === 'jsonl') {
      await write(io.stdout, list.map((m) => `${JSON.stringify(movementJson(m))}\n`).join(''))
      return 0
    }
    if (format === 'json' || flag(args, 'json')) {
      await write(io.stdout, json(list.map(movementJson)))
      return 0
    }
    if (list.length === 0) {
      await write(io.stdout, 'No movements.\n')
      return 0
    }
    await write(io.stdout, movementsTable(list))
    if (list.length === limit && order !== 'newest') {
      await write(io.stderr, `More may follow: --after ${list[list.length - 1]!.seq}\n`)
    }
    return 0
  },
}
