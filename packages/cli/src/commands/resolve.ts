import type { ExceptionDecision } from '@nostro-labs/nostro'
import { resolutionJson } from '@nostro-labs/nostro'
import type { Args } from '../args.js'
import { COMMON, UsageError, flag, positionals, string, strings, tenant } from '../args.js'
import { withBackend } from '../backend.js'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { parseCsv } from '../csv.js'
import { assetLabel } from '../format.js'
import { clean, json, write } from '../io.js'

const AMOUNT = /^[0-9]+(\.[0-9]+)?$/

/** `INV-1042` or `INV-1042=2.5`. A reference may itself contain `=`; only a number after the last one is an amount. */
function allocation(spec: string): { reference: string; amount?: string } {
  const at = spec.lastIndexOf('=')
  const amount = spec.slice(at + 1)
  return at > 0 && AMOUNT.test(amount) ? { reference: spec.slice(0, at), amount } : { reference: spec }
}

function decision(args: Args): ExceptionDecision {
  const apply = strings(args, 'apply')
  const ignore = flag(args, 'ignore')
  const close = flag(args, 'close')
  if ((apply.length > 0 ? 1 : 0) + (ignore ? 1 : 0) + (close ? 1 : 0) !== 1) {
    throw new UsageError('Say what to do: one of --apply <reference[=amount]>, --ignore or --close.')
  }
  if (flag(args, 'dismiss') && !close) throw new UsageError('--dismiss only applies with --close.')
  const note = string(args, 'note')
  if (note === undefined || note.trim() === '') throw new UsageError('--note is required: say why, for whoever reads this later.')
  if (ignore) return { action: 'ignore', note }
  if (close) return { action: 'close', status: flag(args, 'dismiss') ? 'dismissed' : 'resolved', note }
  return { action: 'apply', allocations: apply.map(allocation), note }
}

export const resolve: Command = {
  name: 'resolve',
  summary: 'Decide an exception: apply its payment to invoices, ignore it, or close it',
  usage: '<exception-id> (--apply <reference[=amount]>... | --ignore | --close) --note <why> [options] | --file <decisions.csv> [--mode atomic|row] [options]',
  help: `Answers what "nostro exceptions" asks. The movement, its exceptions and the journal change
together, in one transaction, and the journal adjustment leaves cash untouched.

Whatever an application leaves over stays open, under an exception for exactly that amount. The rules
hold for a person too: a lookalike asset, another account's invoice, too much or a cancelled invoice
is refused. An invoice past its expiry can be paid. A movement already decided cannot be changed.

Options:
  --apply <ref[=n]>   This payment was for this invoice; with =amount, for that much of it. Without
                      one: what is left of the payment and still owing. Repeat to split a payment
  --ignore            This is not something to reconcile. What was allocated stays allocated
  --close             The exception is dealt with. Refused if an undecided movement depends on it
  --dismiss           With --close: dismissed, rather than resolved
  --file <path>       CSV with columns: exception id,action,reference[=amount],note (up to 200 rows)
  --mode <mode>       Batch mode: atomic (all-or-nothing, default) or row (commits each valid row;
                      safe to retry with the same file after fixing bad rows or transient errors)
  --note <why>        Required. Kept with what this closes
${COMMON_HELP}`,
  options: {
    ...COMMON,
    apply: { type: 'string', multiple: true },
    ignore: { type: 'boolean' },
    close: { type: 'boolean' },
    dismiss: { type: 'boolean' },
    file: { type: 'string' },
    mode: { type: 'string' },
    note: { type: 'string' },
  },
  async run(args, io) {
    const file = string(args, 'file')
    const tenantId = tenant(args, io)
    if (file !== undefined) {
      const mode = (string(args, 'mode') ?? 'atomic') as 'atomic' | 'row'
      if (mode !== 'atomic' && mode !== 'row') throw new UsageError('--mode must be atomic or row.')
      const rows = parseBatchCsv(readFileSync(resolvePath(io.cwd, file), 'utf8'))
      const report = await withBackend(args, io, (backend) =>
        backend.resolveExceptions(tenantId, rows, mode),
      )
      if (flag(args, 'json')) { await write(io.stdout, json(report)); return report.errors > 0 ? 1 : 0 }
      let out = ''
      for (const r of report.results) {
        if (r.error) out += `${r.index}: ${r.exceptionId} ERROR ${r.error.code} ${clean(r.error.detail)}\n`
        else out += `${r.index}: ${r.exceptionId} ok${r.result?.alreadyApplied ? ' (already applied)' : ''}\n`
      }
      out += `Applied ${report.applied}, errors ${report.errors}.\n`
      await write(io.stdout, out)
      return report.errors > 0 ? 1 : 0
    }

    const [exceptionId] = positionals(args, 1)
    if (exceptionId === undefined) throw new UsageError('Give the exception id, from "nostro exceptions".')
    const what = decision(args)

    const report = await withBackend(args, io, (backend) =>
      backend.resolveException(tenantId, exceptionId, what),
    )

    if (flag(args, 'json')) {
      await write(io.stdout, json(resolutionJson(report)))
      return 0
    }
    let out = ''
    if (what.action === 'apply') {
      report.allocations.forEach((a, i) => {
        out += `Applied ${a.amount.toString()} ${assetLabel(a.amount.asset)} to ${clean(what.allocations[i]!.reference)}.\n`
      })
    }
    if (report.movement !== null && what.action !== 'close') out += `Movement ${report.movement.id} is now ${report.movement.disposition}.\n`
    for (const x of report.closed) out += `Exception ${x.id} (${x.code}) is ${x.status}.\n`
    if (report.opened !== null) {
      out += `Still open: ${report.opened.code} for ${report.opened.amount!.toString()} ${assetLabel(report.opened.amount!.asset)} (exception ${report.opened.id}).\n`
    }
    if (report.journalEntry !== null) out += `Posted a ${report.journalEntry.kind} entry to the journal.\n`
    await write(io.stdout, out)
    return 0
  },
}


type DecisionRow = { exceptionId: string; decision: ExceptionDecision }

function parseBatchCsv(text: string): DecisionRow[] {
  let records
  try {
    records = parseCsv(text)
  } catch (err) {
    throw new UsageError((err as Error).message)
  }
  // A blank line between rows is not a row.
  records = records.filter((r) => r.cells.some((c) => c.trim() !== ''))
  if (records.length === 0) throw new UsageError('The batch file is empty.')

  const header = records[0]!.cells.map((s) => s.trim().toLowerCase())
  // Only column names decide this: "apply" is also an action, so a data row can hold it.
  const hasHeader = header.includes('exception_id') || header.includes('exception id') || header.includes('id') || header.includes('action')
  const index = (name: string, aliases: string[] = []): number => {
    for (const n of [name, ...aliases]) {
      const i = header.indexOf(n)
      if (i >= 0) return i
    }
    return -1
  }

  const rows: DecisionRow[] = []
  if (hasHeader) {
    const idIdx = index('exception_id', ['id', 'exception id'])
    const actionIdx = index('action')
    // `nostro exceptions --csv` names this column reference[=amount].
    const applyIdx = index('apply', ['reference[=amount]', 'reference', 'references'])
    const noteIdx = index('note')
    if (idIdx < 0 || actionIdx < 0) throw new UsageError('Decision file header must include exception_id (or id) and action.')
    for (let i = 1; i < records.length; i++) {
      const rec = records[i]!
      const cell = (n: number) => (n >= 0 ? (rec.cells[n] ?? '') : '')
      const exceptionId = cell(idIdx).trim()
      const action = cell(actionIdx).trim().toLowerCase()
      const note = cell(noteIdx)
      const applyCell = cell(applyIdx)
      const apply = applyCell === '' ? [] : applyCell.split(';').map((s) => s.trim()).filter(Boolean)
      // Refuse rows that would lose text: unknown extra columns are allowed only when they are
      // known export columns; for now accept but never silently drop note/apply content.
      rows.push(makeDecisionRow(rec.line, exceptionId, action, apply, note))
    }
    return rows
  }

  // Legacy format: no header. Columns are exception_id, action, ref..., note (last).
  for (const rec of records) {
    const cols = rec.cells
    const exceptionId = (cols[0] ?? '').trim()
    const action = ((cols[1] ?? '').trim().toLowerCase())
    if (!exceptionId || !action) throw new UsageError(`Bad batch row ${rec.line}: need exception id and action.`)
    if (action === 'apply') {
      if (cols.length < 4) throw new UsageError(`Bad batch row ${rec.line}: apply needs at least one reference and a note.`)
      const refs = cols.slice(2, -1).map((s) => s.trim()).filter(Boolean)
      const note = cols[cols.length - 1] ?? ''
      // If there are extra columns that would be lost by old parser, refuse.
      if (refs.length === 0) throw new UsageError(`Bad batch row ${rec.line}: apply needs a reference.`)
      rows.push({ exceptionId, decision: { action: 'apply', allocations: refs.map(allocation), note } as ExceptionDecision })
    } else if (action === 'ignore' || action === 'close' || action === 'dismiss') {
      // Legacy: exception_id,action,note, or exception_id,action,,note with the reference column left empty.
      // Anything more would lose text.
      const emptyReference = cols.length === 4 && (cols[2] ?? '').trim() === ''
      if (cols.length > 3 && !emptyReference) throw new UsageError(`Bad batch row ${rec.line}: extra columns would lose text; use a header (exception_id,action,apply,note).`)
      const note = emptyReference ? cols[3]! : cols.slice(2).join(',')
      rows.push(makeDecisionRow(rec.line, exceptionId, action, [], note))
    } else {
      throw new UsageError(`Bad batch row ${rec.line}: unknown action ${action}.`)
    }
  }
  return rows
}

function makeDecisionRow(line: number, exceptionId: string, action: string, apply: string[], note: string): DecisionRow {
  if (!exceptionId) throw new UsageError(`Bad batch row ${line}: need exception id.`)
  if (!action) throw new UsageError(`Bad batch row ${line}: need action.`)
  if (note.trim() === '') throw new UsageError(`Bad batch row ${line}: note is required.`)
  if (action === 'apply') {
    if (apply.length === 0) throw new UsageError(`Bad batch row ${line}: apply needs a reference in the apply column.`)
    return { exceptionId, decision: { action: 'apply', allocations: apply.map(allocation), note } as ExceptionDecision }
  }
  if (action === 'ignore') return { exceptionId, decision: { action: 'ignore', note } as ExceptionDecision }
  if (action === 'close') return { exceptionId, decision: { action: 'close', status: 'resolved', note } }
  if (action === 'dismiss') return { exceptionId, decision: { action: 'close', status: 'dismissed', note } }
  throw new UsageError(`Bad batch row ${line}: unknown action ${action}.`)
}

