import type { Expectation, ExceptionRecord, JournalEntryJson, Movement } from '@nostro-labs/nostro'
import { allocationJson, exceptionJson, expectationJson, movementJson } from '@nostro-labs/nostro'
import { movementsTable } from './movements.js'
import { COMMON, CliError, UsageError, flag, positionals, tenant } from '../args.js'
import { withBackend } from '../backend.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { assetLabel, memoLabel, money, when } from '../format.js'
import { clean, json, write } from '../io.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What `show` found for the id or reference it was given. */
export type Found =
  | { readonly kind: 'movement'; readonly movement: Movement }
  | { readonly kind: 'exception'; readonly exception: ExceptionRecord }
  | { readonly kind: 'expectation'; readonly expectation: Expectation }
  | { readonly kind: 'transaction'; readonly txHash: string; readonly movements: readonly Movement[] }

const TX_HASH = /^[0-9a-f]{64}$/i

/**
 * Finds the record for a transaction hash, an id or a reference. A hash finds
 * every movement of that transaction: one is shown, several are listed for the
 * caller to pick from. An id is tried as a movement, then an exception, then
 * an expectation; a reference is tried only when nothing else matched. An id
 * that matches two kinds is refused rather than guessed at.
 */
export async function locate(backend: { listMovements: Function; getMovement: Function; getException: Function; getExpectation: Function; getExpectationByReference: Function }, tenantId: string, given: string): Promise<Found> {
  if (TX_HASH.test(given)) {
    const txHash = given.toLowerCase()
    const inTx = await backend.listMovements({ tenantId, txHash, limit: 1000, order: 'asc' })
    if (inTx.length === 1) return { kind: 'movement', movement: inTx[0]! }
    if (inTx.length > 1) return { kind: 'transaction', txHash, movements: inTx }
  }
  const matches: Found[] = []
  if (UUID.test(given)) {
    const movement = await backend.getMovement(tenantId, given)
    if (movement !== null) matches.push({ kind: 'movement', movement: movement.movement ?? movement })
    const exception = await backend.getException(tenantId, given)
    if (exception !== null) matches.push({ kind: 'exception', exception: exception.exception ?? exception })
    const expectation = await backend.getExpectation(tenantId, given)
    if (expectation !== null) matches.push({ kind: 'expectation', expectation })
  }
  if (matches.length > 1) {
    throw new CliError(`${JSON.stringify(given)} matches more than one record; nothing is shown.`)
  }
  if (matches.length === 1) return matches[0]!
  const byReference = await backend.getExpectationByReference(tenantId, given)
  if (byReference !== null) return { kind: 'expectation', expectation: byReference }
  throw new CliError(
    TX_HASH.test(given)
      ? `No movement, exception or expectation matches ${JSON.stringify(given)}: no movement of that transaction is recorded.`
      : `No movement, exception or expectation matches ${JSON.stringify(given)}.`,
  )
}

export const show: Command = {
  name: 'show',
  summary: "Trace one payment: its movement, allocations, exceptions and journal, or an expectation's payments",
  usage: '<id, transaction hash or reference> [options]',
  help: `Takes a movement id, a transaction hash, an exception id, an expectation id, or an expectation
reference (its invoice number, say), and prints the record with everything linked to it.

A transaction hash (64 hex characters) finds every movement of that transaction. With one, it is
shown. With several (a payment and its fee, say), they are listed and nothing more is shown: run
show again with the id you want. That exits with status 1.

A movement shows its allocations, exceptions, journal entries and decision. Use --source with a movement id to print its retained Horizon inputs. An exception shows its
movement and expectation. An expectation shows the allocations that paid it and its exceptions.
An id that matches more than one kind is refused, not guessed at.

--json for a movement prints the same shape as GET /v1/movements/:id.

Options:
${COMMON_HELP}`,
  options: { ...COMMON, source: { type: 'boolean' } },
  async run(args, io) {
    const [given] = positionals(args, 1)
    if (given === undefined) throw new UsageError('Give a movement id, transaction hash, exception id, expectation id or reference.')
    const tenantId = tenant(args, io)
    const asJson = flag(args, 'json')
    const withSource = flag(args, 'source')

    return withBackend(args, io, async (backend) => {
      const found = await locate(backend, tenantId, given)

      if (found.kind === 'transaction') {
        if (asJson) {
          await write(io.stdout, json({ txHash: found.txHash, movements: found.movements.map(movementJson) }))
        } else {
          await write(io.stdout, movementsTable(found.movements))
        }
        await write(
          io.stderr,
          `Transaction ${found.txHash} has ${found.movements.length} movements; run "nostro show <id>" with one of the ids above.\n`,
        )
        return 1
      }

      if (found.kind === 'movement') {
        const detail = await backend.getMovement(tenantId, found.movement.id) as any
        if (detail === null) throw new CliError(`No movement ${found.movement.id}.`)
        const sourceRecords = withSource ? await backend.listSourceRecords(tenantId, found.movement.id) : undefined
        if (asJson) {
          await write(io.stdout, json(sourceRecords === undefined ? detail : { ...detail, sourceRecords }))
          return 0
        }
        const m: any = detail.movement
        const amountText = typeof m.amount === 'string' ? `${m.amount} ${assetLabel(m.asset)}` : money(m.amount)
        const occurred = typeof m.occurredAt === 'string' ? m.occurredAt.slice(0, 16).replace('T', ' ') : when(m.occurredAt)
        const memo = m.memo?.type ? (m.memo.type === 'text' ? (m.memo.text ?? m.memo.value ?? '') : (m.memo.type === 'id' ? String(m.memo.id ?? m.memo.value ?? '') : (m.memo.hash ?? m.memo.value ?? ''))) : memoLabel(m.memo)
        const origin: any = m.origin ?? (found.movement as any).origin ?? null
        const originLines =
          origin === null
            ? []
            : [
                `  origin balance ${clean(origin.balanceId ?? '-')}` +
                  `${origin.creator ? `   creator ${clean(origin.creator)}` : ''}` +
                  `${origin.memo ? `   memo ${clean(memoLabel(origin.memo))}` : ''}`,
                ...(origin.txHash != null || origin.ledger != null
                  ? [`  origin tx ${clean(origin.txHash ?? '-')}${origin.ledger == null ? '' : `   ledger ${origin.ledger}`}`]
                  : []),
              ]
        const confirmLine =
          detail.confirmation == null
            ? ''
            : `Confirmation: ${detail.confirmation.status} by ${clean(detail.confirmation.horizon)} at ${detail.confirmation.checkedAt} (${detail.confirmation.attempts} attempt(s))`
        await write(
          io.stdout,
          lines([
            `Movement ${m.id}`,
            `  ${m.direction} ${amountText}${m.counterAmount === null ? '' : `   ${m.direction === 'credit' ? 'payer sent' : 'recipient received'} ${money(m.counterAmount)}`}   occurred ${occurred} UTC   ledger ${m.ledger}   ${m.disposition}`,
            `  counterparty ${clean(m.counterparty ?? '-')}   memo ${clean(String(memo || '-'))}`,
            `  account ${clean(m.account)}   transaction ${clean(m.txHash ?? '-')}`,
            ...originLines,
            confirmLine,
            section('Allocations', (detail.allocations ?? []).map((a: any) => allocationLine({ expectationId: a.expectationId, strategy: a.strategy, score: a.score ?? null, amountText: typeof a.amount === 'string' ? `${a.amount} ${assetLabel(a.asset)}` : `${a.amount.toString?.() ?? a.amount} ${assetLabel(a.asset ?? a.amount?.asset)}` }))),
            section('Exceptions', (detail.exceptions ?? []).map((x: any) => `${x.code} ${x.status}: ${clean(x.detail)}`)),
            section('Journal', (detail.journal ?? []).map((j: any) => journalLine(j))),
            sourceRecords === undefined ? '' : section('Source records', (sourceRecords as any[]).map((r: any) => `${r.kind} ${r.id} sha256:${r.digest}\n${JSON.stringify(r.json, null, 2)}`)),
            detail.decision == null ? '' : 'Decision: recorded (see --json for the snapshot)',
          ]),
        )
        return 0
      }

      if (found.kind === 'exception') {
        const detail = await backend.getException(tenantId, found.exception.id)
        if (detail === null) throw new CliError(`No exception ${found.exception.id}.`)
        const x = detail.exception
        const movement = detail.movement
        const expectation = detail.expectation
        if (asJson) {
          const movementDetail = movement === null ? null : await backend.getMovement(tenantId, movement.id)
          await write(
            io.stdout,
            json({
              exception: exceptionJson(x),
              movement: movementDetail,
              expectation: expectation === null ? null : expectationJson(expectation),
            }),
          )
          return 0
        }
        await write(
          io.stdout,
          lines([
            `Exception ${x.id}`,
            `  ${x.code} ${x.status}, opened ${when(x.openedAt)} UTC`,
            `  ${clean(x.detail)}`,
            movement === null ? '' : `  movement ${movement.id}: ${money(movement.amount)} from ${clean(movement.counterparty ?? '-')}`,
            expectation === null ? '' : `  expectation ${clean(expectation.reference)}: ${money(expectation.amount)}`,
          ]),
        )
        return 0
      }

      const e = found.expectation
      const allocations = await backend.listAllocations(tenantId, e.id)
      const exceptions = (await backend.listExceptions({ tenantId, limit: 10000 })).filter((x: any) => x.expectationId === e.id)
      if (asJson) {
        await write(
          io.stdout,
          json({
            expectation: expectationJson(e),
            allocations: allocations.map(allocationJson),
            exceptions: exceptions.map(exceptionJson),
          }),
        )
        return 0
      }
      await write(
        io.stdout,
        lines([
          `Expectation ${clean(e.reference)} (${e.id})`,
          `  ${e.direction} ${money(e.amount)}   status ${e.status}   account ${clean(e.account)}`,
          section('Paid by', allocations.map((a: any) => allocationLine({ expectationId: a.expectationId, strategy: a.strategy, score: a.score, amountText: money(a.amount) }))),
          section('Exceptions', exceptions.map((x: any) => `${x.code} ${x.status}: ${clean(x.detail)}`)),
        ]),
      )
      return 0
    })
  },
}

/** Joins the non-empty lines, with a trailing newline. */
const lines = (parts: readonly string[]): string => `${parts.filter((p) => p !== '').join('\n')}\n`

/** A titled, indented block; empty when there is nothing to list. */
function section(title: string, items: readonly string[]): string {
  return items.length === 0 ? '' : `${title}:\n${items.map((i) => `  ${i}`).join('\n')}`
}

const allocationLine = (a: { expectationId: string; strategy: string; score: number | null; amountText: string }): string =>
  `${a.amountText} to ${clean(a.expectationId)} via ${clean(a.strategy)}${a.score === null ? '' : `, score ${a.score.toFixed(2)}`}`

const journalLine = (j: JournalEntryJson): string =>
  `#${j.postingNo ?? '-'} ${j.effectiveAt.slice(0, 16).replace('T', ' ')} ${clean(j.description)} (${j.lines.length} lines)`
