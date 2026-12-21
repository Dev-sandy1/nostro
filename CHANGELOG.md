# Changelog

All five packages share a version. This project follows [Semantic Versioning](https://semver.org/);
before 1.0, a minor version may change the API.

## Unreleased

- **Reports state their units, show whose asset it is, and never drop an account (#210).**
  _Breaking for JSON readers:_ every report amount in the HTTP API and the CLI's `--json` is now an
  exact decimal string with the asset's full precision (`"100.0000000"`, not `"1000000000"`): the
  trial balance (`totalDebits`, `totalCredits`, `netBalance`, `assetTotals[].net`), the ledger
  (`openingBalance`, `closingBalance`, `runningBalance`), the balance sheet, the income statement,
  consolidation `eliminations[].removed`, the intercompany report and `reportChanges`'s
  `accountEffects`. The library keeps `bigint` with `decimals` (`TrialBalanceReport.assetTotals` and
  `AccountLedgerReport` gain `decimals`). The shared wire shapes are exported as
  `trialBalanceJson()`, `accountLedgerJson()`, `balanceSheetJson()`, `incomeStatementJson()` and
  `reportChangesJson()`. Text tables show `USDC:GA5Z...KZVN`; CSV (the aging report included) and
  JSON carry the full asset id. `balanceSheet()` and `incomeStatement()` no longer skip a code they
  cannot classify: they throw `UnclassifiedAccountError`, listing every such code; the CLI exits 1 and
  the API answers 422 `unclassified_account`. Kinds come from `nostro report --kinds <file.json>`,
  `nostro serve --kinds <file.json>` and `createServer({ accountKinds })`
  (`validateAccountKinds()`, `classifyAccounts()`). The chart's receivable and payable accounts move
  to a `paymentsApplied` section of the balance sheet, with `paymentsAppliedNote`; they still count in
  the balance check. `accountLedger()` reads only the entries on the account
  (`JournalQuery.account`) and the movements in batches, and returns each line's real `txHash`
  (`txHash` added to the ledger's JSON). `reportChanges()` entries gain `effects`, a list with each
  asset's decimals. OpenAPI, `@nostro-labs/client` and the Python client describe the new shapes.
- **Cost basis follows money between your own wallets (#211).** `costBasis()` treats an internal
  transfer link with `sameEntity: true` as a move of lots, not a sale: the sending wallet's lots are
  taken by the method and the receiving wallet gets the same slices with their original dates and
  costs; the move is listed in `transfers` and realises no gain. A transfer between entities is still
  a disposal and a new lot. Lots are computed from the tenant's full history of the asset, then
  filtered to the wallet, entity and period. Wallet openings open a lot dated at the opening, of
  unknown cost unless given in `openingCosts` (by wallet and asset), and are listed in
  `unvaluedOpenings`. A lot of unknown cost is now listed in `openLots` with `costKnown: false`
  (it used to be left out); `OpenLot` gains `openingId`, `account`, `entityId`, `transferredBy` and
  `costKnown`, and `LotSlice.lotMovementId` may be `null` for an opening lot. An unknown method
  throws `ValidationError` (it silently used FIFO); `nostro report gains --method hifo` is a usage
  error (exit 2). `nostro report gains` takes `--opening-costs <file.json>` and
  `--reporting-asset`, and lists own transfers and open lots. New route `GET /v1/reports/gains`
  (scope `read`), `gainsReport()` in `@nostro-labs/client` and `gains_report()` in the Python client;
  `costBasisJson()` is the shared wire shape. Valuations are read in batches: `ValuationQuery` gains
  `movementIds`, in every store.
- **Posting rules are recorded on each line (#212).** `JournalLine.rule` (and `rule` in the JSON and
  `journal_lines.rule` in each SQL store, by migration) is the label of the rule that chose the
  account, `#<index>` for a rule without a label, or `null` for the chart. Rules may carry a `label`;
  `validateRules()` refuses an empty `account_code`, an empty or duplicate label, and a label that
  looks like `#<index>`. Rules never apply to `cash` or `issued` lines, and a slot keeps the account
  and rule it was first posted with. `postMovement`, `reconcile`, `reconcileUntilDone`,
  `postUntilDone` and `decideException` all apply the rules. docs/journal.md's example is fixed.
- **A tenant's chart is stored, in versions (#213).** `nostro chart set <file> [--note]`,
  `nostro chart show [--version n]` and `nostro chart history`; `setTenantChart()`; `GET /v1/chart`
  (scope `read`), `getChart()` in `@nostro-labs/client` and `get_chart()` in the Python client. Every
  posting path (the library, the CLI and the server) reads the stored chart; passing a different
  `chart` or `rules` once one is stored is refused with `ConstraintError` `chart_conflict` (HTTP 409).
  `validateChart()` refuses unknown roles, empty codes, a cash template without `{account}`, and a
  role code that could be a cash account. _Breaking:_ `ChartOfAccounts.cash` is now a template string,
  `'assets:stellar:{network}:{account}'` by default, instead of a function; expand it with
  `cashAccount(template, network, account)`, and turn an old function into a template with
  `cashTemplate(fn)`. Store contract 1.1.0: `StoreReader` gains `getTenantChart()` and
  `listTenantCharts()`, `StoreTx` gains `insertTenantChart()` (versions start at 1, concurrent writers
  get distinct versions), `ConstraintName` gains `chart_conflict`; each SQL store adds an append-only
  `tenant_charts` table by migration (PostgreSQL with row-level security), and dumps carry
  `tenant_chart` records.

- **Contract token registry, SAC identity and RPC balance attestation (#178).** Added
  `contractIdOf(asset, passphrase)` to derive Stellar Asset Contract ids, a `token_registrations`
  table across all stores fixing `decimals` and canonicalising registered SAC aliases to
  `CODE:ISSUER`, Soroban RPC metadata/balance simulation (`simulateTransaction` with unsigned
  envelopes), `nostro token add` / `nostro token list`, `nostro doctor --attest --rpc <url>` (and
  `not attested` when `--rpc` is omitted), `--asset contract:C...` in `nostro expect` and the HTTP
  API, and clear refusal of `C...` and `M...` addresses on Horizon account flags.
- **Claimed claimable balance origin matching (#179).** Claimed balances enrich `movement.origin`
  (`balanceId`, `creator`, `memo`, `txHash`, `ledger`) from `/claimable_balances/{id}/operations`,
  counting against `lookupBudget` and recording pruned creations without `ENRICHMENT_MISSING`.
  Matching tries `origin.memo` first (except when the creator claims its own balance back) and
  falls back to the claim memo, recording `memoSource` on the decision; `nostro show`, API
  responses, and movement CSV exports include `origin`.
- **Waiting claimable balances (#180).** Added `claimable_balances` across all stores,
  `refreshClaimableBalances()` (at most once every 10 minutes after `sync()`), claim window
  extraction over nested `and`/`or`/`not`/time predicates, `claimable_balance.waiting` outbox
  events for shown assets only, `nostro claimable`, and `GET /v1/claimable-balances`.
- **Second-Horizon confirmation for large payments (#182).** Added `MovementConfirmer`,
  `HorizonMovementConfirmer`, `confirmPendingMovements()`, `movement_confirmations` across all
  stores, and `--confirm-horizon` / `--confirm-above` on `reconcile` and `serve`. Mismatches open
  `SOURCE_GAP_DETECTED` at once; `absent` and `unavailable` retry and open `SOURCE_GAP_DETECTED`
  after 15 minutes; unconfirmed movements stay `pending` without filling the pending page.
- **Release and image smoke checks (#274).** `scripts/release-packages.mjs` is the single source of
  publishable packages in dependency order; `release.yml` and `scripts/check-packages.mjs` use it
  (including `@nostro-labs/client`). `scripts/smoke-image.sh` runs in CI and image builds: migrate,
  serve, healthy, an authenticated API call, 401 without a key, non-root, and clean stop. The image
  has a node-based `HEALTHCHECK` on `/v1/health`. The compose example pulls `ghcr.io/nostro-labs/nostro`
  by default, with `compose.build.yaml` for local builds.

- **Payment requests (#254).** `paymentRequest()` turns an expectation and a network into what a
  payer needs: the `G...` account, the `M...` address if there is one, the memo to send, the amount
  still owed, the asset, an unsigned SEP-7 `web+stellar:pay` link and a list of warnings. The memo is
  the expectation's own, else its muxed id as `MEMO_ID`, else its reference as `MEMO_TEXT` when it
  fits in 28 bytes, else none with a `no_memo` warning. A contract token has no link. Served as
  `GET /v1/expectations/{id}/payment-request?network=public|testnet` (422 `not_payable` for a debit,
  409 `expectation_closed` for a settled or cancelled expectation), `nostro payment-request
  <reference> --network <name>`, `getPaymentRequest()` in `@nostro-labs/client` and
  `get_payment_request()` in the Python client.
- **API key expiry, rotation and a request limit (#255).** `api_keys` gains `expires_at`,
  `rate_per_minute` and `replaced_by`, with a migration in each SQL store; existing keys never
  expire. `nostro keys create --expires <date|30d> --rate <n>`, `nostro keys rotate <id> --overlap
  <hours>` (same tenant, label, scopes and rate; the old key expires after the overlap, 24 hours by
  default), and `nostro keys list` shows each key as active, expired or revoked. An expired key gets
  the same 401 as a wrong one. `createServer({ rateLimit: { perMinute } })` adds a per-key token
  bucket checked after authentication; over the limit is `429 too_many_requests` with `Retry-After`.
  `nostro serve --api-rate <n>` sets the default (600; 0 turns it off). Store contract: `ApiKeyRow`
  gains `expiresAt`, `ratePerMinute` and `replacedBy`, and `StoreTx` gains `replaceApiKey()`.
- **Find a payment from the CLI (#258).** `nostro movements` lists the newest ledger first (the stores
  used to return the oldest) and takes `--tx`, `--payer`, `--kind`, `--from`, `--to`, `--from-ledger`,
  `--to-ledger`, `--memo`, `--after <seq>` (pages in seq order) and `--jsonl`; its table gains the
  transaction and the `M...` address. `nostro show <hash>` finds every movement of a transaction.
  `MovementQuery` gains `order: 'seq' | 'newest'` (newest is ledger then seq, descending, and cannot be
  combined with `afterSeq`) and `memo`, an exact match on the stored memo value of any type, with an
  index on tenant and memo in each SQL store. `GET /v1/movements` takes `?memo=`, as do both clients.
- **examples/invoicing is rebuilt as two processes (#261).** `nostro serve`, and an app that uses
  `@nostro-labs/client` over `node:http`, receives the webhooks, and keeps invoices and handled event
  ids in its own SQLite file. The event id and the status change are written in one transaction, and
  a late or replayed event never moves an invoice back. A Horizon stand-in serves recorded responses,
  so it runs offline; the README shows how to use testnet instead. `npm start` runs everything and
  Ctrl-C stops it. CI runs the README's commands and the smoke test from the packed packages
  (`scripts/check-invoicing-example.mjs`). This fixes the old example's invalid account checksum,
  its use of `partial` where the status is `partially_paid`, and invoices kept in memory.
- **Wallet health monitoring & balance limits (#181).** Added `WALLET_PROBLEM` exceptions
  (`frozen`, `no_trustline`, `closed`, `low_balance`, `high_balance`), CAP-33 reserve calculation
  from latest ledger `base_reserve_in_stroops` with selling liabilities deducted, `wallet_limits`
  storage across all stores, automatic opening/resolution deduplicated per `(account, asset, problem)`,
  `GET/PUT/POST/DELETE /v1/limits` endpoints and TS client methods, `nostro limit` and
  `nostro check-wallets` commands, and 5-minute background checks in `nostro serve`.
- **Sponsor-based wallet discovery (#183).** Added `discovery_rules` and
  `ignored_discovered_accounts` across all stores, `source: 'discovered'` on `watched_accounts`,
  Horizon `/accounts?sponsor=` paging filtering account-level sponsors from trustline-only ones,
  `nostro discover <add|list|remove|run>`, and 15-minute discovery loops in `nostro serve`.
- **Path-payment counter amounts (#184).** Added optional `Movement.counterAmount` (stored as three
  nullable columns `counter_asset`, `counter_decimals`, `counter_amount`), populated from Horizon
  `path_payment_strict_send` and `path_payment_strict_receive` operations when asset or amount differs,
  included `counterAmount`/`counterAsset` in JSON/CSV/CLI/client responses and `WRONG_ASSET` details,
  and added `counterAsset` filtering on `GET /v1/movements`.
- **Identifier-first candidate lookup & near-miss tightening (#185).** Added indexed `ExpectationQuery.memo`
  filtering across all stores, full-status lookup (including `id`, `hash`, `text`, and cross-type) in
  `reconcile()`, digit-only `memo_near_miss` down-scoring (`0.10`), digit-boundary protection on
  `memo_contained`, suppression of weak memo signals when an exact identifier matches, and explicit
  `UNMATCHED_NO_CANDIDATE` handling for cancelled expectations.

- **Stellar RPC source for SEP-41 token movements.** `RpcTokenEventsSource` reads `getEvents` from
  a Stellar RPC endpoint, decodes base64 XDR without a new runtime dependency, and normalises
  `transfer`, `mint`, `burn` and `clawback` events into the same `Movement` records as Horizon. It is
  reusable across accounts, refuses more than 25 tokens (five contracts per filter, five filters per
  request), skips SAC/SEP-11 asset events that Horizon already records, and fails closed on an
  unreadable value. `StellarRpcClient`, `FakeRpc`, the `scval` helpers and the normaliser are public.
  `nostro sync` and `nostro serve` take `--rpc <url>` and repeatable `--token C...:<decimals>`
  (environment: `NOSTRO_RPC_URL`, `NOSTRO_TOKENS`). Recorded testnet fixtures live in `fixtures/rpc/`.
- **Public API contract reports.** `contracts/` tracks deterministic reports for published package
  TypeScript entrypoints (including core subpaths), the server OpenAPI document, webhook event/payload
  shapes, and CLI commands/options/JSON error envelope. `pnpm contracts:generate` regenerates and
  `pnpm contracts:check` fails on drift; CI and release run the check. Contract-changing PRs need a
  changelog entry, and removals/narrowings require the `breaking` label.
- **Security model and checks.** Rewrote `SECURITY.md` with supported versions and a per-component threat model (library/API/webhooks/CLI/container) with claim IDs linked to executable tests or static checks. Added `scripts/check-security-claims.mjs` (wired into CI) to verify claim links and static security invariants, plus targeted tests for core signing-surface absence and API key constant-time comparison. Updated `scripts/smoke-image.sh` to match the real container contract (`NOSTRO_API_KEYS`, port 8080, migrate/serve/health/401/clean stop).
- **Breaking: the rounding account is `equity:rounding`.** `ROUNDING_ACCOUNT` was `Equity:Rounding`,
  which `kindFromPrefix()` did not recognise. Map `equity:rounding` in QuickBooks and Xero account
  maps. `--decimals` now gives each entry one rounded form in every export: the carry is kept per
  account, asset and entity, computed from the start of the journal in `seq` order before any date or
  entity filter, and the rounding line carries the entity it balances (#209).
- **QuickBooks and Xero exports work for a real wallet.** `--asset` exports one asset's lines;
  `--decimals` works for both and defaults to 2; long exports are split into `<file>-1`, `<file>-2`,
  ... without cutting an entry, all or nothing. QuickBooks `Journal No.` is now `N<seq>` (21
  characters at most) instead of the entry id (#207).
- **OFX 2.2 statements accounting software can read.** `--account` takes a G address (ledger codes
  still work), `--network` picks one of two networks. The file is OFX 2.2 XML with end tags,
  `DTASOF`, a 22-character `ACCTID`, `NAME` from invoice references and `MEMO` from hash and
  description; `CHECKNUM` is gone. `FITID`s are unchanged. A wallet with no movements and no opening
  is an error (#206).
- **Breaking (store API): numbered export batches.** `--destination` exports each entry exactly
  once, in numbered batches claimed with a compare-and-set before the file is put in place.
  `--batch <n>` writes one again and checks its SHA-256; `--batches` lists them (`--json`). New
  `export_batches` table in all four stores; existing marks become batch 0. `Store` gains
  `exportClaimBatch()`, and `ExportBatch` has new fields. `--from`/`--to` are refused with
  `--destination`. Beancount batches open only accounts no earlier batch opened (#208).
- **Library loops with `AbortSignal` support.** `syncUntilCaughtUp()`, `reconcileUntilDone()`,
  `postUntilDone()` and `deliverUntilDone()` are the bounded loops the CLI wrote around `sync()`,
  `reconcile()`, `postJournal()` and `deliverWebhooks()`, moved into `@nostro-labs/nostro` so a
  library user does not have to rewrite them. Each takes an optional `AbortSignal` and stops
  cleanly between batches. `sync()` itself takes the signal and checks it between pulls. The CLI
  commands (`nostro sync`, `reconcile`, `post`, `doctor --attest`, `export`) pass the signal from
  Ctrl-C: the first Ctrl-C prints that it is stopping after the current batch, finishes it, closes
  the store and exits 130; a second Ctrl-C kills the process. `packages/cli/src/work.ts` is now a
  thin adapter over the library functions.
- **`doctor()` checks expectations, allocations and the event log.** New I1 findings:
  `expectation_status_mismatch` (an expectation's status disagrees with its allocations),
  `allocation_over_expectation` (allocations exceed the expectation amount),
  `allocation_account_mismatch` and `allocation_direction_mismatch` (an allocation on the wrong
  account or in the wrong direction), and `expectation_cancelled_with_allocations`. A new I4
  invariant checks the event log: `event_missing` (a decided movement with no
  `movement.decided` event) and `event_chain_broken` (a broken transition or a final disposition
  mismatch). Suspect expectations and event chains are re-read inside a transaction before they
  become findings. Pruned event history is counted as not checked; retained chains are checked from
  their first retained event. `EventQuery` can restrict a read to one `subjectId`. The event check
  is opt-in (`events: true`, `nostro doctor --events`) because the log can be larger than the
  movement table.
- **Issuer accounts attest against asset supply.** `BalanceSource` gains an optional `supply()`
  method. When the account issues an asset, `attestBalances()` reads the asset's outstanding supply
  from Horizon's `/assets` endpoint and checks that the issuer's signed movements net to minus it.
  `BalanceCheck` gains `supply_match` / `supply_mismatch` statuses and an `outstanding` field.
  `nostro doctor --attest` shows the supply line in its table and JSON. Issuer accounts are no
  longer listed as "not attested".

- **Bulk import of expectations.** `nostro import <file|->` records expectations from a CSV file (RFC
  4180, with a header row) or JSON Lines. Every row is validated as `nostro expect` validates it, and
  the file is written in one transaction: any refused row writes nothing. Re-running a file skips rows
  already recorded with the same fields; a row whose recorded fields differ is reported as a conflict and
  never changes the recorded expectation. `--dry-run` checks a file without writing. Documented in
  `packages/cli/README.md`.

- **CLI errors have a JSON form.** With `--json`, a failing command prints one JSON object on stderr,
  `{"error":{"code","message"}}`, instead of text. Exit codes are unchanged, and text errors without
  `--json` are unchanged. `exceptions` and `expectations` take `--after <seq>` for paging and `--jsonl`
  for one record per line. The contract is documented in `packages/cli/README.md`.
- **API keys live in the database.** `nostro keys create --tenant <id> --label <text> --scopes <list>`
  prints a new key once; `nostro keys list` shows ids, labels, scopes and last use, never keys; and
  `nostro keys revoke <id>` revokes one. A revoked key is refused on its next request, with no
  restart. Only a SHA-256 digest is stored. Keys from `NOSTRO_API_KEYS` and `--keys-file` still work
  next to stored ones. **Run `nostro migrate` before upgrading**: the store gains an `api_keys` table.
  Keys from the store look like `nstk_` followed by 43 characters, so secret scanners can find a leak.
- **Watched accounts over the API.** `GET /v1/accounts` lists the accounts a tenant syncs, with each
  one's sync state: the saved cursor, when it last synced, whether it is caught up, and the last
  error (cleared by the next good round). `POST /v1/accounts` starts syncing an account on the next
  round, with no restart, and `DELETE /v1/accounts/{account}` stops it. Removing keeps its movements,
  expectations and cursor, and adding it again resumes from that cursor. An account from the
  service configuration cannot be removed over the API (`config_managed`), and one with open
  expectations needs `?force=true` (`has_open_expectations`). The `accounts` scope covers writes.
  The watch list and sync state are kept in the store, so they work across processes. **Run
  `nostro migrate` before upgrading.**
- **Breaking: API keys have scopes.** `apiKeys()` now returns a `Principal` (tenant, scopes and key
  id) where it returned a tenant id, and `Authenticate` follows. A route the key lacks the scope for
  answers `403 forbidden`, a new problem code. Keys written without scopes keep every scope, so
  existing deployments keep working, but `serve` warns about each one at startup. To narrow a key,
  write `tenant[read,events]:key` in `NOSTRO_API_KEYS` or `--keys-file`; brackets are only read
  before the first colon, so existing keys, including keys that contain colons, parse as they did.
  Tenant ids may not contain `[`, `]`, `:` or whitespace.
- Webhook delivery is observable and replayable. Every POST is recorded in a bounded, prunable
  attempt log, and consumers can be listed and inspected before their first delivery round.
- `GET /v1/webhooks`, `GET /v1/webhooks/{consumer}/status`,
  `GET /v1/webhooks/{consumer}/attempts` and `POST /v1/webhooks/{consumer}/replay` join the HTTP
  API; replay is a compare-and-set on the consumer's position and is recorded with its actor.
- The deliverer stops before a POST, as well as at its cursor compare, when a replay has moved the
  consumer underneath it.
- `nostro serve --config <file>` serves every tenant in a JSON file, each with its own accounts,
  network and webhook. Each tenant runs a sync loop and a delivery loop on their own timers
  (`--interval`, `--delivery-interval`), and a failing tenant backs off without holding up the
  others. `--concurrency` bounds the rounds that run at once; `--shutdown-timeout` bounds the wait
  on Ctrl-C. A webhook names the environment variable that holds its secret. The single-tenant flags
  keep working unchanged. Log lines carry `[tenant=<id>]`.

## 0.1.0 (2026-11-06)

The first usable release: ingest a Stellar account, reconcile it against what you are owed, keep a
double-entry journal, check the books against the chain, and serve all of it over HTTP with signed
webhooks.

### `@nostro-labs/nostro`

- **Money and assets.** Exact bigint amounts that are never floats and never rounded. Assets are
  identified as `CODE:ISSUER`, so a lookalike issuer is a different asset.
- **Model and stores.** Movements, expectations, allocations, exceptions, journal entries and
  events. A transactional `Store` contract, with `MemoryStore` and a conformance suite every store
  must pass.
- **Ingestion.** `HorizonEffectsSource` and `HorizonFeesSource` read every credit, debit, trade,
  pool movement, SAC transfer and fee (fees are not effects). `sync()` is bounded and resumable, and
  advances its cursor in the same transaction as the movements it covers
  ([ADR 0005](./docs/adr/0005-cursor-in-transaction.md),
  [ADR 0006](./docs/adr/0006-normalising-horizon-effects.md)).
- **Matching.** `reconcile()` matches by muxed id, id memo and text memo (normalised). An amount
  alone is only ever a suggestion. Overpayments, duplicates, wrong assets, late payments and
  ambiguous matches become exceptions with evidence ([docs/matching.md](./docs/matching.md)).
- **Deciding by hand.** `applyMovement()`, `ignoreMovement()` and `closeException()`, or
  `decideException()` by reference, answer an exception. The movement, its exceptions and the
  journal change together, and what an application leaves over stays open.
- **Journal.** Double-entry, posted in the same transaction as each decision. Cash is posted once,
  and later changes are adjustment entries. The chart of accounts is configurable, and the journal
  exports to CSV ([docs/journal.md](./docs/journal.md),
  [ADR 0007](./docs/adr/0007-journal-adjustments.md)).
- **Invariants.** `doctor()` checks I1 (total disposition) and I3 (balanced journal). With `attest`
  it also checks I2: recorded movements against on-chain balances, per asset, at the ledger each
  balance last changed in ([docs/invariants.md](./docs/invariants.md),
  [ADR 0008](./docs/adr/0008-balance-attestation-at-a-ledger.md)).
- **Events and webhooks.** Every store writes an event in the same transaction as each decision.
  `deliverWebhooks()` posts them in order, signed with HMAC-SHA256, and `verifyWebhook()` checks
  the signature, with replay protection ([docs/webhooks.md](./docs/webhooks.md)).
- **JSON.** A JSON form for every record: amounts as decimal strings, uint64s as strings.

### `@nostro-labs/store-sqlite`, `@nostro-labs/store-postgres`

- Both pass the shared conformance suite and keep amounts exact beyond 64 bits.
- Only `migrate()` changes the schema. `schemaVersion()` reports where a database is, without
  changing it.
- PostgreSQL also checks journal balance itself, at commit. Writers serialise per tenant, so events
  commit in order.

### `@nostro-labs/server`

- An HTTP API: movements, expectations (list and create), exceptions (list and resolve), the
  journal (JSON and CSV), and the event log.
- Each API key belongs to a tenant. Keys are stored as hashes and compared in constant time.
- RFC 9457 problem details, and paging by `seq`. Request bodies containing JSON numbers are
  refused, because a number may already have been rounded by the time it is parsed.
- An OpenAPI 3.1 document at `/v1/openapi.json`, tested against real responses.

### `@nostro-labs/cli`

- `nostro migrate`, `sync`, `expect`, `expectations`, `reconcile`, `exceptions`, `resolve`, `post`,
  `doctor`, `export` and `serve`. `serve` runs the API, syncs and reconciles on an interval, and delivers
  webhooks. Exit codes suit cron and CI.
- A container image (`Dockerfile`) and a Docker Compose example with PostgreSQL and a webhook
  receiver.

### Examples

- `examples/before-after` runs a careful hand-rolled watcher and nostro over the same payments and
  scores both.

### Not handled yet

- **Refunds** are not linked to the payment they refund. A person can ignore both, with reasons.
- **Money paid into another of your own wallets** cannot be applied to an invoice on the wallet it
  should have gone to: allocations stay on one account.
- **Matching:** truncated text memos, `MEMO_HASH` references, known-payer corroboration, amount
  fingerprints, claimable-balance lifecycles, several payments in one transaction, path-payment
  slippage, and one payment covering several invoices with no per-invoice reference.
- **Balance attestation** does not cover issuer accounts, nor history
  that Horizon no longer keeps.
- **Sources:** Horizon only. There is no Stellar RPC source, and no SEP-41 contract tokens.
- **Accounting:** generic CSV export only, with no accounting periods.
