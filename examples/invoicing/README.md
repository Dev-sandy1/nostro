# examples/invoicing

A small invoicing app that gets paid on Stellar and settles its invoices from nostro's webhooks. It
runs the way you would run it in production: as two programs.

- **nostro serve** keeps the books. It syncs the account from Horizon, matches each payment to an
  invoice, and posts a signed webhook for every decision.
- **the app** ([app.mjs](./app.mjs)) is your code. It creates invoices through the HTTP API with
  [`@nostro-labs/client`](../../packages/client), tells the payer what to send, receives the
  webhooks, and keeps its own invoices in its own SQLite file.

A Horizon stand-in ([horizon.mjs](./horizon.mjs)) serves recorded Horizon responses
([fixtures/horizon.json](./fixtures/horizon.json)): the account's creation, then three payments that
it releases one at a time. So the example runs offline, and nothing in it signs a transaction or
holds a secret key. [Using testnet](#using-testnet-instead) replaces it with the real thing.

## Run it

Needs Node 22 or later.

```sh
npm install
npm start
```

`npm start` ([start.mjs](./start.mjs)) starts the Horizon stand-in, `nostro serve` and the app, and
stops all three on Ctrl-C. It keeps the databases and the generated API key and webhook secret in
`data/`, so a restart carries on where it stopped.

## Try it

In another terminal, from this directory. Create three invoices. Each answer tells the payer what
to send: the amount, the memo, and the `M...` address of that invoice.

```sh
curl -s -X POST http://127.0.0.1:3001/invoices -H 'content-type: application/json' -d '{"reference":"INV-1001","amount":"25"}'
curl -s -X POST http://127.0.0.1:3001/invoices -H 'content-type: application/json' -d '{"reference":"INV-1002","amount":"25"}'
curl -s -X POST http://127.0.0.1:3001/invoices -H 'content-type: application/json' -d '{"reference":"INV-1003","amount":"10"}'
```

Now the payer pays. Each call releases the next recorded payment: 25 XLM with the memo `INV-1001`,
30 XLM with the memo `INV-1002` (5 too many), and 10 XLM with no memo at all.

```sh
curl -s -X POST http://127.0.0.1:8000/_pay
curl -s -X POST http://127.0.0.1:8000/_pay
curl -s -X POST http://127.0.0.1:8000/_pay
sleep 5
```

nostro syncs every 2 seconds and delivers webhooks every second. Then look at the invoices and at
what needs a person:

```sh
curl -s http://127.0.0.1:3001/invoices
curl -s http://127.0.0.1:3001/exceptions
npx nostro exceptions --db data/nostro.db
```

- `INV-1001` is **settled**: the exact amount, with its memo.
- `INV-1002` is **settled** too, and the extra 5 XLM is an `OVERPAYMENT` exception.
- `INV-1003` stays **open**. A payment with no memo and no `M...` address is not guessed at; it is
  an exception for a person, even though the amount fits.
- The account's creation is an `UNEXPECTED_CREDIT` exception too: its 100 XLM starting balance is
  money in that no invoice expects. Answer it with `--ignore` instead of `--apply <reference>`.

Each exception the app lists carries the `nostro resolve` command that answers it, for example
`npx nostro resolve <id> --apply INV-1003 --note "confirmed with the payer" --db data/nostro.db`.
Run it, and nostro settles `INV-1003` and sends the webhook that tells the app.

## What the webhook receiver does right

[app.mjs](./app.mjs) handles `POST /webhooks/nostro` in four steps. These are the details
integrations most often get wrong:

1. **It verifies the signature on the raw body** with `verifyWebhook()` before parsing anything. A
   request with a wrong signature gets a 401.
2. **It deduplicates on the event id.** Delivery is at least once, so the same event can arrive
   twice, for example after a crash. The app keeps a `handled_events` table.
3. **It never moves an invoice backwards.** Statuses only go forward
   (`open` → `partially_paid` → `settled` or `cancelled`). A late or replayed event that would move
   an invoice back is not trusted: the app reads the expectation from the API and applies that.
4. **It writes the event id and the status change in one SQLite transaction.** A crash between the
   two cannot leave an event recorded without its change, or a change that would be applied again.

## Smoke test

```sh
npm test
```

[smoke-test.mjs](./smoke-test.mjs) starts the example through `start.mjs`, on free ports and in a
temporary directory. It then checks the following:

- an exact payment settles its invoice;
- an overpayment settles its invoice and opens an `OVERPAYMENT` exception;
- a payment without a memo becomes an exception, and its invoice stays open;
- every exception carries a `nostro resolve` command;
- a webhook with a wrong signature is refused;
- a late event does not move a settled invoice back;
- one event sent twice, with a restart in between, changes the invoice once;
- Ctrl-C stops everything.

CI runs this README's commands, and the smoke test, against the packed packages
([scripts/check-invoicing-example.mjs](../../scripts/check-invoicing-example.mjs)).

## Using testnet instead

Point nostro at testnet's Horizon and at an account you own. The Horizon stand-in is not started,
and `/_pay` does not exist. Pay the invoices from any testnet wallet, to the `M...` address and with
the memo that `POST /invoices` returned.

<!-- not run in CI: needs a funded testnet account -->
```sh
NOSTRO_HORIZON_URL=https://horizon-testnet.stellar.org INVOICING_ACCOUNT=G... npm start
```

Use a fresh `data/` directory when you switch: `rm -rf data`. The ports can be changed with
`APP_PORT`, `NOSTRO_PORT` and `HORIZON_PORT`, and the data directory with `INVOICING_DATA`.
