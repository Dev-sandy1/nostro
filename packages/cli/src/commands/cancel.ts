import { COMMON, UsageError, flag, positionals, string, tenant } from '../args.js'
import { withBackend } from '../backend.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { expectationWithPaid } from '../format.js'
import { clean, json, write } from '../io.js'

export const cancel: Command = {
  name: 'cancel',
  summary: 'Cancel an open expectation that has no allocations',
  usage: '<reference> --reason <why> [options]',
  help: `Cancels an expectation by reference. Refused once anything has been allocated to it.

Options:
  --reason <why>      Required. Kept with the cancellation
${COMMON_HELP}`,
  options: { ...COMMON, reason: { type: 'string' } },
  async run(args, io) {
    const [reference] = positionals(args, 1)
    if (reference === undefined) throw new UsageError('Give the expectation reference, e.g. nostro cancel INV-1042 --reason "..."')
    const reason = string(args, 'reason')
    if (reason === undefined || reason.trim() === '') throw new UsageError('--reason is required.')
    const tenantId = tenant(args, io)

    const { expectation: cancelled, paid } = await withBackend(args, io, (backend) =>
      backend.cancelExpectation(tenantId, reference, reason),
    )

    if (flag(args, 'json')) {
      await write(io.stdout, json(expectationWithPaid(cancelled, paid)))
    } else {
      await write(io.stdout, `Cancelled ${clean(cancelled.reference)}.\n`)
    }
    return 0
  },
}
