# Matching

`reconcile()` takes movements still `pending` after `sync()` and decides each one with a pure
function, `decide(movement, candidates, options)`. Same inputs, same decision: no I/O, no clock, no
randomness, and every decision records its reasons as evidence.

## How a decision is made

1. **Fees are never matched.** They are ignored with a reason and belong to the journal as expense.
1. **Fees and Horizon trade legs are never matched.** Fees are ignored with a reason and belong to
   the journal as expense. Horizon effect ids ending in `:sold`, `:bought`, `:paid` or `:received`
   are ignored as trade conversions, even when a leg happens to equal an open invoice. A leg already
   applied by a person stays allocated.
2. **Every strategy scores every candidate.** Candidates are the account's open and part-paid
   expectations in the same direction, plus any expectation on that account and direction (settled or
   cancelled included) whose muxed id, requested id/hash/text memo, or cross-type key the movement
   names. Exact identifier matches override weak corroborating signals (`memo_contained`,
   `memo_near_miss`, `memo_truncated`) on other candidates so a payment quoting `INV-1043` never
   settles `INV-1042` instead. If the memo names a cancelled expectation and no open expectation
   carries an exact identifier match, `decide()` emits `UNMATCHED_NO_CANDIDATE` naming the cancelled
   expectation (#185).
3. **Scores combine by family.** Within a family only the strongest signal counts; across families
   they combine as `1 − Π(1 − sᵢ)`. A muxed id and a memo both identify the expectation, so finding
   both is not twice the evidence. A memo plus a unique amount is.
1. **A match needs confidence and a clear winner:** a combined score of at least **0.70** and a lead
   of at least **0.15** over the runner-up. Anything else goes to a person as `AMBIGUOUS_MATCH`, with
   every candidate's signals attached.
1. **A confident match can still be refused** (see below).
1. **Otherwise allocate** `min(amount, remaining)`. Anything left over is an overpayment.

## What a round reads, and when

A `reconcile()` call maintains an in-memory view of open and partially paid expectations per `(account, direction)`:

1. **Initial load:** On the first movement for an `(account, direction)` pair, `reconcile()` loads its `open` and `partially_paid` expectations once and computes what is still owed on each via `sumAllocations({ tenantId, expectationIds })` in the database.
2. **Incremental refresh:** At the start of each subsequent movement's transaction, it reads the events written since the last `seq` it observed (`listEvents({ tenantId, afterSeq })`) and reloads only the expectations named by expectation events (`expectation.created`, `expectation.amended`, `expectation.partially_paid`, `expectation.settled`, `expectation.cancelled`). If the event history since that `seq` was pruned, it discards the view and reloads from scratch.
3. **Settled invoice lookups:** Movements carrying a muxed id, id memo, or text memo still check `listExpectations({ tenantId, muxedId })` and `getExpectationsByNormalizedReference()` so settled expectations are caught as `DUPLICATE_PAYMENT`.
4. **Concurrency safety:** `allocate()` still locks and checks the expectation in the database. If it refuses because another worker changed the expectation concurrently, `reconcile()` invalidates its view and retries the movement once from fresh reads.

## Strategies

| Strategy | Family | Score | Fires when | False-positive risk |
|---|---|---|---|---|
| `muxed_id` | identifier | 1.00 | paid to the `M…` address issued for the expectation | none if ids are issued uniquely |
| `memo_id` | identifier | 0.95 | `MEMO_ID` equals the memo id asked for, or the expectation's muxed id | payer typo or a reused old invoice id |
| `memo_hash` | identifier | 0.95 | `MEMO_HASH` equals the 64-hex hash asked for, compared exactly | payer typo or a reused old hash |
| `memo_text` | identifier | 0.85 | normalised text memo equals the normalised reference or requested memo | normalisation is deliberately loose |
| `memo_cross_type` | identifier | 0.75 | id memo sent for a text reference, or text memo sent for an id; see below | any integer reference that happens to equal a pending memo id |
| `memo_contained` | identifier | 0.60 | a text memo contains the reference outside any adjacent digits (so `INV-1042` does not match `INV-104`, and `rent 2026` does not match `202`) | a memo that merely quotes the reference |
| `memo_truncated` | identifier | 0.60 | a 28-byte text memo is a proper prefix of the normalised reference | long references often share a prefix; corroboration only |
| `memo_near_miss` | identifier | 0.10 (digits-only edit) / 0.50 (letter edit) | a text-memo token is one edit from the reference after normalisation; digit-only edits never clear the 0.70 threshold with amount alone | a different reference one character away |
| `fingerprint_amount` | amount | 0.65 | amount matches a fingerprinted expectation (non-null `fingerprintSuffix`) exactly, inside its window | a payer who rounds off (sends 25 instead of 25.0000137) misses; a coincidental sub-unit match is very unlikely |
| `exact_amount` | amount | 0.60 unique / 0.20 shared | exactly the amount still owed, same asset, inside the window | any two invoices for the same amount |
| `rounded_amount` | amount | 0.20 | amount matches the base amount of a fingerprinted expectation with its suffix omitted | multiple fingerprinted invoices share the same base amount; suggestion only, never settles alone |
| `known_payer` | payer | 0.40 | `counterparty` is an account listed in `payers` | accounts are shared and reused; corroboration only, never an identifier |

**An amount alone never settles anything:** 0.65 (`fingerprint_amount`) and 0.60 (`exact_amount`) are
both below the 0.70 threshold. A fingerprinted amount match is strong evidence — the suffix is chosen
to be unique across open expectations on the same account and asset — but not proof: a payer can round
off, and a different payer could coincidentally send the same sub-unit amount. Combined with any
second-family signal (e.g. `known_payer` at 0.40), the combined score crosses 0.70 and settles
automatically. Lowering `threshold` changes that, and should be a deliberate decision.

### Amount fingerprints

An expectation can carry a `fingerprintSuffix`: a positive integer count of the asset's smallest
unit, added to the base amount you supply so the stored `amount` is `base + suffix`. An invoice for
25 USDC with suffix 137 (at 7 decimals) is stored and invoiced as `25.0000137`. The suffix is
unique among `open` and `partially_paid` expectations on the same `(account, asset)` pair; the store
enforces this with a partial unique index (PostgreSQL), a generated column unique index (MySQL), or
triggers (SQLite), plus uniqueness checks in the memory store.

To allocate a suffix automatically, set `fingerprintSuffix: 'allocate'` (`"fingerprint": true` in
HTTP `POST /v1/expectations`, or `nostro expect --fingerprint` in the CLI). The store picks the
lowest free integer from `1` to `9,999` raw units on that `(account, asset)` that is not already in
use and whose `base + suffix` does not collide with another open or partially paid amount on that
account and asset. You can also supply a specific positive `bigint` suffix. The suffix stays reserved
while the expectation is `open` or `partially_paid`, and is released when it becomes `settled` or
`cancelled` (or when `amount` is amended, which sets the full amount and clears `fingerprintSuffix`),
so the value can be reused by later expectations.

**Rounded-off payments:** a payer who sends `25` instead of `25.0000137` does not match
`fingerprint_amount`. They score `0.20` under `rounded_amount` against the base amount, which stays
below threshold (even with `known_payer` at `0.40`), so the payment enters the exceptions queue with
the fingerprinted invoice attached as a suggestion for a person to resolve.

### Cross-type memo matching (`memo_cross_type`)

Payers often send the right reference in the wrong kind of memo field. This strategy covers two cases:

- **Id memo for a text reference.** The payer sends `MEMO_ID 1042` for `INV-1042`. The id is
  converted to its decimal string (`"1042"`) and compared against the expectation's normalised
  reference and any normalised text memo it asked for.
- **Text memo for an id expectation.** The expectation asked for `MEMO_ID 9001`, or the account
  carries `muxedId 9001`, and the payer typed `"9001"` as a text memo. The normalised text is
  compared against the decimal string of the requested id and of the muxed id.

Leading zeros keep their meaning: `MEMO_ID 123` never matches reference `00123`, because the payer
who meant that would have sent the text `"00123"`. Hash and return memos are not candidates for
cross-type matching.

`memo_contained` and `memo_near_miss` are corroborating identifier signals. Both use
`normalizeReference`, skip a memo equal to the reference or the requested memo, and require a reference
of at least four characters after trimming and three after normalisation: `INV-123` (normalised `123`)
and `INV-1O42` (one edit from `INV-1042`) qualify, while `AB1` (only three raw characters) and
`REF-12` (normalised `12`) do not. `memo_contained` finds the reference among the memo's tokens, or as
a substring of the whole normalised memo; `memo_near_miss` accepts one substitution, insertion,
deletion or adjacent transposition. They share the identifier family, so only the stronger of the two
counts, and neither reaches 0.70 alone: both need evidence from another family, usually a unique
amount. A reference quoted in an unrelated memo, or a second invoice whose reference differs by one
character, can score here; with two close candidates the result is `AMBIGUOUS_MATCH`, not a silent
settlement.

Text memos are normalised before comparison (NFKC, zero-width and control characters removed,
upper-cased, `INVOICE` / `INV` / `REF` / `NO` / `#` prefixes dropped at a word boundary, separators
dropped). `INV-00123`, `inv #00123`, `Invoice 00123` and `ＩＮＶ００１２３` are the same reference;
`INVENTORY-5` keeps its word, and `00123` is not `123`.

A wallet cuts a text memo at 28 **bytes**, so a long reference can arrive as a prefix. A cut inside
a multi-byte character may decode as U+FFFD and appear longer than 28 bytes; that is treated as the
same signal. It is scored 0.60: alone it raises `MEMO_TRUNCATED` naming the likely expectation, two
candidates sharing the prefix stay `AMBIGUOUS_MATCH`, and a unique exact amount takes it to 0.84 so
the payment settles.

To add a strategy, see [CONTRIBUTING](../CONTRIBUTING.md#adding-a-matching-strategy).

## Outcomes

| Situation                                                       | Disposition | Exception                      |
| --------------------------------------------------------------- | ----------- | ------------------------------ |
| Matched, paid in full or in part                                | `allocated` | none                           |
| Matched, paid more than was owed                                | `partial`   | `OVERPAYMENT` for the residual |
| Matched an expectation with nothing left owing                  | `exception` | `DUPLICATE_PAYMENT`            |
| Matched, but in another asset (incl. same code, other issuer)   | `exception` | `WRONG_ASSET`                  |
| Matched, but paid after the expectation expired                 | `exception` | `LATE_BEYOND_WINDOW`           |
| Best candidate below 0.70, or two within 0.15                   | `exception` | `AMBIGUOUS_MATCH`              |
| Best evidence is a 28-byte prefix of one reference              | `exception` | `MEMO_TRUNCATED`               |
| Credit with no memo or muxed id, while something is owed        | `exception` | `MEMO_MISSING`                 |
| Credit with no memo or muxed id, nothing owed                   | `exception` | `UNEXPECTED_CREDIT`            |
| Credit whose memo or muxed id matches nothing                   | `exception` | `UNMATCHED_NO_CANDIDATE`       |
| Credit with a return memo (refund signal)                       | `exception` | `MEMO_MALFORMED`               |
| Credit with a text memo that normalises to nothing (`INV`, `#`) | `exception` | `MEMO_MALFORMED`               |
| Credit whose source enrichment is missing                       | `exception` | `ENRICHMENT_MISSING`           |
| Debit that matches no payout                                    | `exception` | `UNEXPECTED_DEBIT`             |
| Network fee                                                     | `ignored`   | none                           |
| Horizon DEX or liquidity-pool trade leg                         | `ignored`   | none; posted to `conversion`   |

Every case above has a test in `packages/core/test/matching.test.ts` or `reconcile.test.ts`.

## When a person decides

An exception is a question for a person. These answer it, each in one transaction with the journal
adjustment it causes, and every event it means:

```ts
import { applyMovement, closeException, ignoreMovement } from '@nostro-labs/nostro'

// "That payment was for INV-1042." Applied by hand, it takes what is left of the movement and still
// owing, unless you give an amount; several expectations split it.
await applyMovement({
  store,
  tenantId,
  movementId,
  allocations: [{ expectationId }],
  note: 'customer called',
})

// "That is not something to reconcile." Whatever was already allocated stays allocated.
await ignoreMovement({ store, tenantId, movementId, reason: 'our own top-up' })

// For an exception no movement depends on.
await closeException({
  store,
  tenantId,
  exceptionId,
  status: 'dismissed',
  note: 'checked',
})
```

| What the person decides                           | Disposition after                                             | Journal adjustment (reclass, cash untouched)       |
| ------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------- |
| A payment with no match was for an invoice        | `allocated`                                                   | Dr unapplied · Cr receivable                       |
| It was only partly for one                        | `partial`, with `PARTIAL_UNRESOLVED` for exactly what is left | Dr unapplied · Cr receivable, for the part applied |
| An overpayment's residual goes to another invoice | `allocated`, or `partial` with `OVERPAYMENT` for what is left | Dr customer credit · Cr receivable                 |
| Money in that is not to be reconciled             | `ignored`, with the reason                                    | Dr unapplied · Cr uncategorized income             |
| Money out that is not to be reconciled            | `ignored`, with the reason                                    | Dr uncategorized expense · Cr suspense             |
| An overpayment is kept                            | `ignored`; the invoice stays settled                          | Dr customer credit · Cr uncategorized income       |

The rules hold for a person too: a lookalike asset cannot settle an invoice, money on one account
cannot settle an invoice on another, nothing can be over-allocated, and a cancelled invoice cannot be
paid. An invoice past its expiry can, because deciding that is what the person is there for. A
movement with nothing left to decide is refused with `movement_not_open`, which is also what the
second of two people deciding at once receives.

Closing the last open exception of an undecided movement is refused, because it would leave the
movement's disposition with nothing to support it (I1). Apply or ignore the movement instead.

## Expectation lifecycle

### Muxed ids

An expectation can reserve a muxed id when it is created, with `nostro expect INV-1042 ... --muxed-id 7`
(or `muxedId: "7"` over HTTP). `--issue-muxed-id` (or `muxedId: "issue"`) asks the store for the next
id: one above the highest muxed id currently recorded for that tenant and account, starting at 1.
Ids must be unique per account within a tenant; an explicit id already held by another expectation
there is refused with `expectation_muxed_id_unique` (HTTP 409 `muxed_id_taken`). Settled and cancelled
expectations keep their ids, so issuing does not take one they still hold. `nostro doctor` reports
duplicates as an I1 `muxed_id_duplicate` finding.

Ids are not permanent: `nostro amend ... --muxed-id none` (or `muxedId: null`) clears one, and an id
can be reassigned. Uniqueness is checked against current rows, not a high-water mark, so clearing the
highest id can make a later issue reuse it.

### Telling the payer what to send

A payment settles an expectation when the payer uses the right address, memo and amount.
`paymentRequest()` says what those are, so they can go on the invoice:

```ts
import { paymentRequestFor } from '@nostro-labs/nostro'
const request = await paymentRequestFor({ store, tenantId, expectationId, network: 'testnet' })
// { account, muxedAddress, memo, amount, asset, uri, warnings }
```

Over HTTP it is `GET /v1/expectations/{id}/payment-request?network=testnet`, and on the command line
`nostro payment-request INV-1042 --network testnet`. Both clients have it (`getPaymentRequest`,
`get_payment_request`).

The memo is chosen by these rules, in order, each of which `reconcile()` matches on its own:

| The expectation has | The payer sends | Matched by |
|---|---|---|
| a memo | that memo, of its type | `memo_text`, `memo_id` or `memo_hash` |
| a muxed id, no memo | `MEMO_ID` equal to the muxed id, to the `G...` account; or no memo, to the `M...` address | `memo_id`, `muxed_id` |
| neither, and a reference of at most 28 bytes | `MEMO_TEXT` equal to the reference | `memo_text` |
| neither, and a longer reference | nothing can identify it: the result has no memo and a `no_memo` warning | amount alone, which never settles |

Some wallets cannot pay an `M...` address, so the request gives both: `muxedAddress` for wallets that
can, and the `G...` account with a `MEMO_ID` for those that cannot. A text memo holds at most 28 bytes
of UTF-8; give a long reference a muxed id or a memo, or it cannot be paid unattended.

`amount` is what is still owed: the expected amount less what has been allocated, so a partly paid
invoice asks only for the rest.

`uri` is a [SEP-7](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0007.md)
`web+stellar:pay` link. It always names the `G...` account with the memo above, because SEP-7 asks for
"a valid account ID or payment address" and does not mention muxed accounts. A hash memo, stored as
hex, is sent base64 as SEP-7 asks. `network` is required, because an expectation does not record one:
`public` or `testnet`, where testnet adds `network_passphrase=Test SDF Network ; September 2015`. A
contract token has no link (`uri: null`, with a `no_link` warning), because SEP-7 names assets by code
and issuer. The link is not signed: nostro holds no keys.

A debit expectation is refused (HTTP 422 `not_payable`): it is money you pay. A settled or cancelled
one is refused too (HTTP 409 `expectation_closed`). An expectation past its `expiresAt` still gets a
request, with an `expired` warning, because a payment now will not settle it.

### Amend and cancel

`nostro amend <reference> --reason <why> ...` (or `POST /v1/expectations/:id/amend`) calls the store
operation `amendExpectation(tenantId, id, changes, reason)`. Only `amount`, `muxedId`, `memo`, `payers`,
`dueAt`, `expiresAt` and `metadata` may change. Open and partially paid expectations are amendable;
settled and cancelled ones are not. At least one field and a non-empty reason are required. Reference,
account, asset and direction are immutable, and an amount cannot change asset or decimals. The amount
also cannot be lowered below what is already allocated: lowering it to exactly that allocation settles
the expectation. A new muxed id must still be unique on the account. Payers and metadata are replaced,
not merged. The amendment writes `expectation.amended` with `{ expectation, previous, reason }`: the
reason is required and stored in that event, not on the expectation itself.

`nostro cancel <reference> --reason <why>` (or `POST /v1/expectations/:id/cancel`) works only on an
expectation with no allocations. The reason is kept as `cancelReason` and the store writes
`expectation.cancelled`. A cancelled expectation is never a match candidate and cannot receive an
allocation.

### Expiry sweep

`EXPECTATION_EXPIRED` is an expectation-level exception, not a movement disposition.
`sweepExpectations({ store, tenantId, asOf?, limit? })` uses the indexed `expiresBefore` filter
to page through open or partially paid invoices expiring by the cutoff (default now).
The exception records the unpaid balance at detection and the expiry date in evidence.
Settlement, cancellation and expiry changes resolve the open exception atomically.
A dismissed date stays dismissed, but a later date can trigger a new exception.
Check `errors` for failed writes. Constraint conflicts and already handled dates count as skipped.
The sweep treats expiry as inclusive; matching's
late exception is a separate, strict past-due-window check that refuses only payments made after the
expiry instant with `LATE_BEYOND_WINDOW`. Both can legitimately produce an exception for the same truly
late, unpaid expectation: the sweep raises `EXPECTATION_EXPIRED` against the expectation and matching
raises `LATE_BEYOND_WINDOW` against the payment. A person can still apply either by hand. `nostro serve`
calls the sweep each round, through `reconcileAll()` before reconciliation when a network is
configured and directly otherwise.

The report is `{ scanned, expired, skipped }`: `scanned` counts expired candidates found, not every
expectation visited; `expired` counts exceptions actually opened; and `skipped` covers expectations
already carrying the exception or lost to a race with payment or cancellation.

## Not handled yet

These are known gaps, each planned as its own self-contained piece of work:

- **Several payments in one transaction** sharing a memo.
- **Slippage tolerance** for path payments delivering slightly less than asked.
- **One payment covering several invoices** with no per-invoice reference. Today this is an
  exception for a person to split.
- **Return memos on credits.** An incoming `MEMO_RETURN` still raises `MEMO_MALFORMED`; automatic refund linking applies to outgoing transfers only.

## Claimed claimable balances

When an account claims a claimable balance, Horizon records `claimable_balance_claimed` and
`account_credited` on the claim transaction. `HorizonEffectsSource` fetches the create side via
`GET /claimable_balances/{id}/operations?join=transactions` (counting against `lookupBudget`) and
stores it on `movement.origin` (`balanceId`, `creator`, `memo`, `txHash`, `ledger`), keeping the
claim's own `memo` and `txHash` unchanged so re-reads never conflict. `counterparty` is set to the
creator so `known_payer` works without change.

If the creator is different from the watched account and wrote a memo on the create transaction,
matching tries `origin.memo` first and falls back to the claim's memo if `origin.memo` finds no
identifier match; the decision record sets `memoSource` to `'origin'` or `'claim'`. If the creator
claimed its own balance back, `origin` is stored but its memo is ignored during matching. If
Horizon no longer keeps the creation, the claim is recorded without `origin` (not `ENRICHMENT_MISSING`).

## Contract tokens and SAC identity

Classic assets and `native` use 7 decimals. Contract tokens (`contract:C...`) must be registered in
the token registry (`nostro token add <C...|CODE:ISSUER>`), which reads `decimals`, `symbol` and
`name` over Soroban RPC via unsigned `simulateTransaction` and fixes `decimals` permanently on first
registration. Every classic asset also computes its Stellar Asset Contract (SAC) id with
`contractIdOf(asset, passphrase)`; payments naming a registered SAC id always resolve to the
canonical `CODE:ISSUER` identity. Token `symbol` is strictly for display and never matches anything.

## Large-payment confirmation

When `reconcile` or `serve` is given `--confirm-horizon <url>` and `--confirm-above <asset>=<amount>`,
credits at or above the threshold remain `pending` until an independent second Horizon (different
host, identical `network_passphrase`) returns the exact same movement (`confirmed`). A mismatching
version opens `SOURCE_GAP_DETECTED` immediately with both versions as evidence; `absent` or
`unavailable` retries each round and opens `SOURCE_GAP_DETECTED` after 15 minutes so a person can
apply or ignore the movement by hand. Waiting movements are paged past so they never block smaller
payments in the pending queue.


## Refunds recorded by return memo

Before expectation scoring, an outgoing transfer with `MEMO_RETURN` is looked up by its exact
transaction hash. There must be one earlier credit on the same tenant, network, wallet, asset and
precision. Unknown, ambiguous, future, wrong-asset or excessive returns raise `REFUND_UNLINKED`;
ordinary debits without a return memo are never guessed to be refunds.

All three stores persist an immutable `RefundLink` containing the original movement, the outgoing
movement, the exact amount and the part returning unallocated money. The credit is locked until the
link, both dispositions, exceptions and journal entries commit together. Competing refunds cannot
return more than the original credit, later allocations cannot spend returned money, and rerunning
reconciliation creates no duplicate links or postings.

Policy: return remaining customer credit or unapplied receipts first. Any remainder that refunds an
already-settled invoice is a return expense; the invoice and its historical allocations stay settled.
This policy deliberately does not reopen invoices or imply that a new payment is due. A business
that needs a new receivable must record a new expectation explicitly. No transaction is signed or sent.

Read links through `store.listRefundLinks({tenantId,creditMovementId})`, by `refundMovementId`, or
by `movementIds`. `GET /v1/movements/{id}` returns `refunds` on either side, with exact decimal
amounts. See [journal treatment](./journal.md#refunds).

## Internal transfers

When value moves between two watched accounts in the same transaction (`txHash`), `reconcile()`
pairs both legs into an `InternalTransferLink`, marks both `ignored` with reason
`internal transfer between watched accounts`, dismisses any open exceptions on either leg with that
note, records an `internal_transfer` decision on each movement, and posts the journal entries
(`in_transit` for same-entity transfers, `due_from` / `due_to` for intercompany transfers).

- **Open invoices do not block pairing:** a leg only blocks internal-transfer pairing if it is aimed
  at an expectation — meaning `decide()` would allocate it, or any candidate produces an
  `identifier` signal (`muxed_id`, `memo_id`, `memo_hash`, `memo_text`, etc.). Amount or `known_payer`
  signals alone do not block pairing. Both legs must pass this check.
- **Multiple equal transfers in one transaction:** when both movements carry an `operationId`, their
  `operationId` must match. When either is missing, there must be exactly one matching partner in the
  transaction.
- **Pairing an existing queue:** `pairInternalTransfers({ store, tenantId, limit })` (or
  `nostro reconcile --pair-transfers`) pairs transfers that already have an open exception, without
  touching any movement that has an allocation, a refund link, or a decision by a person.

## Decisions and replay

Every automatic decision is recorded in `decisions` (one row per movement, storing only candidates
that produced at least one signal plus `considered`, the total candidate count). You can inspect
the reasons for any movement's match via `GET /v1/movements/{id}` (`decision` field) or
`nostro show <movement-id> --json`.

To test proposed matching options read-only before changing configuration, use `replayDecisions`
(`GET /v1/decisions/replay` or `nostro replay [--threshold <n>] [--margin <n>] [--strategy <name>]`).
Replay pages through all decisions in `seq` order (and sets `truncated: true` when stopped by a
`limit`). Outcomes are compared by outcome, expectation, amount/residual, and exception code
(`scores` and detail text do not count as changes), reporting `none`, `would_settle`,
`would_go_to_person`, `would_change_expectation`, `would_change_exception`, or `unreplayable`
(for example when a replay asks for a strategy not in the recorded strategy list, or for
`internal_transfer` / `refund` decisions). `explainMovement` (`GET /v1/movements/{id}/explain` or
`nostro replay <movement-id>`) explains a single movement using the same rules.

## Resolving exceptions in batches

`decideExceptions` (`POST /v1/exceptions/resolve` or `nostro resolve --file <decisions.csv> [--mode atomic|row]`)
resolves up to 200 exceptions in one call:

- **`atomic` mode (default):** all rows run in a single database transaction; if any row fails,
  nothing changes.
- **`row` mode:** each row runs in its own transaction. Rows that succeed stay committed; rows that
  fail with `NotFoundError`, `ConstraintError`, `ValidationError`, or `PrecisionError` are reported
  per row (`HTTP 207` when any row fails). Any unexpected store or serialization error is thrown so
  the caller can safely retry the same file.
- **Retries and stale exceptions:** both single (`POST /v1/exceptions/:id/resolve`) and batch paths
  enforce the same rule inside the transaction: acting through an exception that is no longer
  `open` is refused with `exception_not_open` (HTTP 409) unless it is an exact retry (same
  references, same amounts where given, and manual allocations for `apply`; same final state and
  note for `ignore` and `close`), in which case it returns `alreadyApplied: true` (including when
  the movement is still `partial`).

### Payments received before invoicing

After reconciliation, `nostro serve` runs `rematch`. Run `nostro reconcile --rematch`
to do the same manually. The first run starts at the current invoice event position.
Use `--rematch --all` to check the entire waiting queue once, including older invoices.
The batch size controls page length. A private tenant cursor watches invoice creation
and amendment without holding back webhook retention. A pruned gap triggers a full pass.

Only open unmatched, unexpected credit/debit, missing memo and ambiguous exceptions
with no allocations qualify. The engine compares all current candidates and requires
an identifier on the winner. A tie or payer and amount alone stays with a person.
Resolution preserves prior evidence and records the new decision and journal adjustment
in the transaction holding the payment lock.

### Subscription schedules

Use `nostro schedule create 'SUB-{period}' --account <G-address> --amount 10 --cadence monthly:31 --start-at 2026-01-01 --memo SUB-42 --payers <G-address> --due-after-days 2 --expires-after-days 14`.
The monthly day clamps to the last day of shorter months. Due and expiry offsets count
UTC days from the period date. Due defaults to zero days and expiry is optional.
Generation records its last period transactionally. Amending metadata preserves the
schedule identity. When identifiers tie within one schedule, the oldest unpaid period
wins. Excess stays an overpayment and a fully paid schedule yields a duplicate.
Ties across schedules still require review.

### Allocation reversals

Run `nostro reverse <allocation-id> --reason "wrong invoice"` or POST a JSON reason to `/v1/allocations/:id/reverse`. The invoice reopens and the entire unexplained balance returns to manual review as PARTIAL_UNRESOLVED. Use apply to select the correct invoice. Refunded payments and prohibited journal entries cannot be reversed.
