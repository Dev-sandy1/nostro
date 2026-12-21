import { PaymentRequestError, paymentRequestFor, paymentRequestJson } from '@nostro-labs/nostro'
import { COMMON, CliError, UsageError, flag, positionals, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { stringSetting } from '../config.js'
import { assetLabel, memoLabel } from '../format.js'
import { clean, json, write } from '../io.js'

export const paymentRequestCommand: Command = {
  name: 'payment-request',
  summary: 'Print what a customer needs to pay an expectation: account, memo, amount and a SEP-7 link',
  usage: '<reference> --network <public|testnet> [options]',
  help: `Turns an expectation into payment details to put on an invoice.

The memo is the one the expectation asks for; else its muxed id as an id memo; else its
reference as a text memo when it fits in 28 bytes; else none, with a warning. The amount is
what is still owed. The link is a SEP-7 web+stellar:pay URI naming the G... account with that
memo. It is not signed: nostro holds no keys. A contract token has no link.

A debit expectation, or one that is settled or cancelled, is refused.

Options:
  --network <name>    Required (or NOSTRO_NETWORK): public or testnet. An expectation does not
                      record its network; testnet adds network_passphrase to the link
${COMMON_HELP}`,
  options: { ...COMMON, network: { type: 'string' } },
  async run(args, io) {
    const [reference] = positionals(args, 1)
    if (reference === undefined) throw new UsageError('Give the expectation reference, e.g. nostro payment-request INV-1042 --network testnet')
    const network = stringSetting('network', args, io).value
    if (network === undefined) throw new UsageError('--network is required: public or testnet.')
    const tenantId = tenant(args, io)

    const request = await withStore(args, io, async (store) => {
      const e = await store.getExpectationByReference(tenantId, reference)
      if (e === null) throw new CliError(`No expectation ${reference}.`)
      try {
        return (await paymentRequestFor({ store, tenantId, expectationId: e.id, network }))!
      } catch (err) {
        if (err instanceof PaymentRequestError) {
          if (err.code === 'unknown_network') throw new UsageError(err.message)
          throw new CliError(err.message)
        }
        throw err
      }
    })

    if (flag(args, 'json')) {
      await write(io.stdout, json(paymentRequestJson(request)))
      return 0
    }
    const lines = [
      `Payment request for ${clean(request.reference)} (${request.network})`,
      `  Pay to     ${request.account}`,
      ...(request.muxedAddress === null ? [] : [`  Or to      ${request.muxedAddress}   (no memo needed)`]),
      `  Memo       ${request.memo === null ? '-' : clean(memoLabel(request.memo))}`,
      `  Amount     ${request.amount.toString()} ${clean(assetLabel(request.asset))}`,
      `  Link       ${request.uri === null ? '-' : request.uri}`,
      ...request.warnings.map((w) => `  Warning    ${w.code}: ${clean(w.detail)}`),
    ]
    await write(io.stdout, `${lines.join('\n')}\n`)
    return 0
  },
}
