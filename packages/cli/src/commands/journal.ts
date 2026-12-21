/**
 * `nostro journal <subcommand> [options]`
 *
 * Supported subcommands:
 *   post     Post a manual journal entry that cannot touch cash (issue #61)
 *   reverse  Reverse a manual entry exactly once (issue #216)
 *   show     Print the lines of an entry and any link to its reversal
 */
import { LINE_ROLES, Money, NATIVE, parseAsset, postManualEntry, reverseManualEntry } from '@nostro-labs/nostro'
import type { NewJournalLine, Side, LineRole } from '@nostro-labs/nostro'
import { COMMON, UsageError, date, flag, positionals, string, strings, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { json, write } from '../io.js'

function parseLine(spec: string): NewJournalLine {
  // Format: account:role:side:amount[:asset]
  const match = /^(.*):([a-z_]+):(debit|credit):([^:]+)(?::(.*))?$/.exec(spec)
  if (!match) {
    throw new UsageError(`Invalid --line format "${spec}". Expected account:role:side:amount[:asset]`)
  }
  const account = match[1]!
  const role = match[2]! as LineRole
  if (!LINE_ROLES.includes(role)) throw new UsageError(`Unknown journal role ${role}`)
  const side = match[3]! as Side
  const amountStr = match[4]!
  const assetStr = match[5] || 'native'
  const asset = assetStr === 'native' || assetStr.toUpperCase() === 'XLM' ? NATIVE : parseAsset(assetStr)
  const amount = Money.parse(amountStr, asset)

  return { account, role, side, amount }
}

function entryJson(entry: any) {
  return {
    id: entry.id,
    seq: entry.seq,
    tenantId: entry.tenantId,
    movementId: entry.movementId,
    postingNo: entry.postingNo,
    reversesEntryId: entry.reversesEntryId,
    kind: entry.kind,
    effectiveAt: entry.effectiveAt.toISOString(),
    postedAt: entry.postedAt.toISOString(),
    description: entry.description,
    lines: entry.lines.map((l: any) => ({
      account: l.account,
      entityId: l.entityId,
      role: l.role,
      side: l.side,
      amount: l.amount.toString(),
      asset: l.amount.asset,
      dimensions: l.dimensions ?? null,
    })),
  }
}

export const journalCommand: Command = {
  name: 'journal',
  summary: 'Post, reverse and show manual journal entries',
  usage: '<post|reverse|show> [options]',
  help: `Manual entries append to the double-entry journal.

Subcommands:
  post              Post a manual journal entry.
  reverse <id>      Reverse a manual entry once; --reason is required.
  show <id>         Print an entry's lines and any link to its reversal.

Options:
  --description <text>   Summary of the manual entry (post, required)
  --reason <why>         Why this entry is posted or reversed (required)
  --note <text>          Additional audit note
  --posted-by <name>     Author or operator posting this entry
  --effective-at <date>  Effective accounting date (default: now)
  --entity <id>          Apply this entity to all lines of a manual entry
  --line <spec>          account:role:side:amount[:asset] (repeat for each line)
  --lines-json <json>    Lines as a JSON array; each line may carry entityId
${COMMON_HELP}`,
  options: {
    ...COMMON,
    description: { type: 'string' },
    reason: { type: 'string' },
    note: { type: 'string' },
    'posted-by': { type: 'string' },
    movement: { type: 'string' },
    'effective-at': { type: 'string' },
    entity: { type: 'string' },
    line: { type: 'string', multiple: true },
    'lines-json': { type: 'string' },
  },
  async run(args, io) {
    const [sub, id] = positionals(args, 2)
    const tenantId = tenant(args, io)
    const isJson = flag(args, 'json')
    const reason = string(args, 'reason') ?? string(args, 'note')

    if (sub === 'reverse') {
      if (id === undefined || id.trim() === '') throw new UsageError('journal reverse requires an entry id.')
      if (reason === undefined || reason.trim() === '')
        throw new UsageError('journal reverse requires --reason <text>.')
      const note = string(args, 'note')
      const postedBy = string(args, 'posted-by')
      const effectiveAt = date(args, 'effective-at')
      return withStore(args, io, async (store) => {
        const entry = await reverseManualEntry({
          store,
          tenantId,
          entryId: id,
          reason,
          ...(note !== undefined ? { note } : {}),
          ...(postedBy !== undefined ? { postedBy } : {}),
          ...(effectiveAt !== undefined ? { effectiveAt } : {}),
        })
        if (isJson) await write(io.stdout, json(entryJson(entry)))
        else await write(io.stdout, `Reversed ${id} with ${entry.id}.\n`)
        return 0
      })
    }

    if (sub === 'show') {
      if (id === undefined || id.trim() === '') throw new UsageError('journal show requires an entry id.')
      return withStore(args, io, async (store) => {
        const [entry] = await store.listJournalEntries({ tenantId, entryId: id })
        if (entry === undefined) throw new UsageError(`Unknown journal entry ${id}.`)
        const reversal = (await store.listJournalEntries({ tenantId, reversesEntryId: id }))[0] ?? null
        if (isJson) {
          await write(
            io.stdout,
            json({ ...entryJson(entry), reversal: reversal === null ? null : entryJson(reversal) }),
          )
        } else {
          await write(io.stdout, `Entry ${entry.id} (${entry.kind}, seq ${entry.seq})\n`)
          for (const [i, line] of entry.lines.entries()) {
            await write(
              io.stdout,
              `  ${i + 1}. ${line.side} ${line.amount.toString()} ${line.account}${line.entityId ? ` [${line.entityId}]` : ''}\n`,
            )
          }
          if (reversal !== null) await write(io.stdout, `Reversed by ${reversal.id}.\n`)
        }
        return 0
      })
    }

    if (sub !== 'post') {
      throw new UsageError(`Unknown journal subcommand ${JSON.stringify(sub)}. Use post, reverse or show.`)
    }

    const description = string(args, 'description')
    if (description === undefined || description.trim() === '') {
      throw new UsageError('journal post requires --description <text>.')
    }
    if (reason === undefined || reason.trim() === '') {
      throw new UsageError('journal post requires --reason <why>.')
    }

    const note = string(args, 'note')
    const postedBy = string(args, 'posted-by')
    const movementId = string(args, 'movement')
    const entityId = string(args, 'entity')
    const effectiveAt = date(args, 'effective-at')

    const lines: NewJournalLine[] = []
    const linesJsonRaw = string(args, 'lines-json')
    if (linesJsonRaw) {
      try {
        const parsed = JSON.parse(linesJsonRaw)
        if (!Array.isArray(parsed)) throw new Error('lines-json must be an array')
        for (const item of parsed) {
          const asset = item.asset === 'native' || !item.asset ? NATIVE : parseAsset(item.asset)
          lines.push({
            account: item.account,
            role: item.role,
            side: item.side,
            amount: Money.parse(String(item.amount), asset),
            entityId: item.entityId ?? null,
            expectationId: item.expectationId ?? null,
            exceptionId: item.exceptionId ?? null,
          })
        }
      } catch (err: any) {
        throw new UsageError(`Invalid --lines-json: ${err.message}`)
      }
    } else {
      const lineSpecs = strings(args, 'line')
      for (const spec of lineSpecs) {
        lines.push(parseLine(spec))
      }
    }

    if (lines.length < 2) {
      throw new UsageError('journal post requires at least two lines via --line or --lines-json.')
    }

    return withStore(args, io, async (store) => {
      const entry = await postManualEntry({
        store,
        tenantId,
        description,
        reason,
        ...(note !== undefined ? { note } : {}),
        ...(postedBy !== undefined ? { postedBy } : {}),
        ...(movementId !== undefined ? { movementId } : {}),
        ...(entityId !== undefined ? { entityId } : {}),
        ...(effectiveAt !== undefined ? { effectiveAt } : {}),
        lines,
      })
      if (isJson) await write(io.stdout, json(entryJson(entry)))
      else await write(io.stdout, `Posted manual entry ${entry.id} (seq ${entry.seq}).\n`)
      return 0
    })
  },
}
