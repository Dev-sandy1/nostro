import {
  HorizonClient,
  HorizonMovementConfirmer,
  assertIndependentHorizons,
  pairInternalTransfers,
  parseConfirmAbove,
  rematch,
} from '@nostro-labs/nostro'
import type { ConfirmAboveRule, MovementConfirmer } from '@nostro-labs/nostro'
import { COMMON, UsageError, flag, integer, network, positionals, string, strings, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, horizonClient, withStore } from '../command.js'
import { clean, json, write } from '../io.js'
import { reconcileAll } from '../work.js'

export const reconcile: Command = {
  name: 'reconcile',
  summary: 'Decide every pending movement and post it to the journal',
  usage: '[options]',
  help: `Matches each pending movement against what you are owed and records the outcome: an allocation,
an exception for a person to look at, or an explicit ignore (network fees). Each decision is posted
to the journal in the same transaction. Runs until nothing is pending. Safe to run alongside
another reconcile: each movement is decided once.

Options:
  --rematch                    Retry waiting payments after invoice creation or amendment
  --all                        With --rematch, scan the entire open queue once
  --batch <n>                  Movements per round (default 100)
  --confirm-horizon <url>      Second Horizon to confirm large credits before settling
  --confirm-above <asset=amt>  Threshold per asset (repeatable, e.g. native=1000 or USDC:G...=5000)
  --network <name>             Network label (used with --confirm-horizon; default testnet)
  --horizon <url>              Primary Horizon URL (checked against --confirm-horizon)
  --pair-transfers             Pair internal transfers already in the exceptions queue
${COMMON_HELP}`,
  options: {
    ...COMMON,
    rematch: { type: 'boolean' },
    all: { type: 'boolean' },
    batch: { type: 'string' },
    'confirm-horizon': { type: 'string' },
    'confirm-above': { type: 'string', multiple: true },
    network: { type: 'string' },
    horizon: { type: 'string' },
    'pair-transfers': { type: 'boolean' },
  },
  async run(args, io) {
    positionals(args, 0)
    const tenantId = tenant(args, io)
    const limit = integer(args, 'batch', 100, 1, 10_000)
    const confirmUrl = string(args, 'confirm-horizon')
    const confirmSpecs = strings(args, 'confirm-above')
    if (confirmUrl !== undefined && confirmSpecs.length === 0) {
      throw new UsageError('--confirm-horizon requires at least one --confirm-above <asset>=<amount>.')
    }
    if (confirmUrl === undefined && confirmSpecs.length > 0) {
      throw new UsageError('--confirm-above requires --confirm-horizon <url>.')
    }
    let confirm: { readonly confirmer: MovementConfirmer; readonly confirmAbove: readonly ConfirmAboveRule[]; readonly network: string } | undefined
    if (confirmUrl !== undefined) {
      let rules: readonly ConfirmAboveRule[]
      try {
        rules = parseConfirmAbove(confirmSpecs)
      } catch (err) {
        throw new UsageError((err as Error).message)
      }
      const net = network(args, io)
      const primaryClient = horizonClient(net, io)
      const confirmClient = new HorizonClient({
        url: confirmUrl,
        ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
      })
      try {
        await assertIndependentHorizons(primaryClient, confirmClient)
      } catch (err) {
        throw new UsageError((err as Error).message)
      }
      confirm = {
        confirmer: new HorizonMovementConfirmer({ client: confirmClient, network: net.name }),
        confirmAbove: rules,
        network: net.name,
      }
    }

    if (flag(args, 'pair-transfers')) {
      const report = await withStore(args, io, (store) => pairInternalTransfers({ store, tenantId, limit }))
      const failed = report.errors.length > 0
      if (flag(args, 'json')) {
        await write(
          io.stdout,
          json({
            examined: report.examined,
            paired: report.paired,
            skipped: report.skipped,
            journalEntries: report.journalEntries,
            errors: report.errors.map((e) => ({ movementId: e.movementId, error: e.error.message })),
          }),
        )
        return failed ? 1 : 0
      }
      await write(
        io.stdout,
        `Examined ${report.examined} exception movement(s): paired ${report.paired} internal transfer(s), skipped ${report.skipped}. Posted ${report.journalEntries} journal entr${report.journalEntries === 1 ? 'y' : 'ies'}.\n`,
      )
      for (const e of report.errors) {
        await write(io.stderr, `Failed on movement ${e.movementId}: ${clean(e.error.message)}\n`)
      }
      return failed ? 1 : 0
    }

    if (flag(args, 'all') && !flag(args, 'rematch')) throw new UsageError('--all requires --rematch')
    const { exceptions, errors, ...totals } = await withStore(args, io, async (store) => {
      const result = await reconcileAll(store, tenantId, limit, io.signal, confirm)
      if (!flag(args, 'rematch') || io.signal?.aborted) return { ...result, rematched: undefined }
      const rematched = await rematch({ store, tenantId, limit, all: flag(args, 'all') })
      return { ...result, rematched }
    })

    if (io.signal?.aborted === true) return 130
    const failed = errors.size > 0
    if (flag(args, 'json')) {
      const list = [...errors].map(([movementId, error]) => ({ movementId, error }))
      await write(io.stdout, json({ ...totals, exceptions, errors: list }))
      return failed ? 1 : 0
    }

    if (totals.rematched) {
      await write(io.stdout, 'Rematched ' + (totals.rematched.allocated + totals.rematched.partial) + ' movement(s).\n')
      if (!totals.decided && !failed) return 0
    }
    const raised = Object.values(exceptions).reduce((n, c) => n + c, 0)
    if (totals.decided === 0 && !failed) {
      await write(io.stdout, 'Nothing to reconcile: no movement is pending.\n')
      return 0
    }
    const parts = [
      [totals.allocated, 'allocated'],
      [totals.partial, 'overpaid (allocated, the rest raised as OVERPAYMENT)'],
      [raised, 'raised as exceptions'],
      [totals.ignored, 'ignored'],
    ] as const
    const decided = parts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`)
    let out = `Decided ${totals.decided} movement(s)${decided.length === 0 ? '' : `: ${decided.join(', ')}`}.\n`
    if (raised > 0) {
      const codes = Object.entries(exceptions).map(([code, n]) => `${code} ${n}`)
      out += `Exceptions: ${codes.join(', ')}\n`
    }
    out += `Posted ${totals.journalEntries} journal entr${totals.journalEntries === 1 ? 'y' : 'ies'}.\n`
    await write(io.stdout, out)
    for (const [movementId, error] of errors) {
      await write(io.stderr, `Failed on movement ${movementId}: ${clean(error)}\n`)
    }
    return failed ? 1 : 0
  },
}
