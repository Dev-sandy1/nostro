# Operations guide

## Install and first sync

Install the CLI globally or run the container image, then initialize the database
and verify the resolved configuration:

<!-- guide:install -->
```bash
nostro migrate --db "$DATABASE_URL"
nostro config --db "$DATABASE_URL" --json
```

Run an initial sync for each watched account, record an expectation, reconcile,
and start `nostro serve`:

<!-- guide:first-sync -->
```bash
nostro sync --db "$DATABASE_URL" --account "$NOSTRO_ACCOUNT" --once
nostro expect INV-1001 --db "$DATABASE_URL" --account "$NOSTRO_ACCOUNT" --amount 25
nostro reconcile --db "$DATABASE_URL"
nostro doctor --db "$DATABASE_URL"
```

## Retaining Horizon source records

By default, sync stores normalized movements only. To retain the raw Horizon records used to create
each movement, pass `--keep-source-records` to `nostro sync` or `nostro serve`; library users can set
`sourceRecords: true` in `SyncOptions`. `nostro show <movement-id> --source` and
`GET /v1/movements/{id}/source-records` read the retained evidence. The API uses the `read` scope.

The median effect and its operation in the project fixtures use about 3.2 KB, or roughly 320 MB per
100,000 movements. Fees also retain their transaction records. The database controls compression.
This option only saves records encountered by future syncs; it does not backfill old movements, and
the records are not automatically pruned.

## Import history older than Horizon

First sync the account on the target network so the database contains its first Horizon movement.
Then query Hubble's public `crypto-stellar.crypto_stellar.token_transfers` table and import the JSONL:

```sh
ACCOUNT=G...
START=2015-09-30
END=$(date -u +%Y-%m-%d)
bq query --use_legacy_sql=false --format=json \
  --parameter="account:STRING:${ACCOUNT}" \
  --parameter="start:TIMESTAMP:${START} 00:00:00+00" \
  --parameter="end:TIMESTAMP:${END} 00:00:00+00" \
  < fixtures/hubble/query.sql \
  | jq -r '.[].row' > export.jsonl
nostro import-history --network public --account "$ACCOUNT" --file export.jsonl --json
```

The query uses the data-dictionary names `closed_at`, `amount_raw`, `event_topic`, `from`, `to`,
`asset_type`, `asset_code`, and `asset_issuer`; it joins `history_transactions` by
`transaction_hash` to attach `memo_type` and `memo`. Hubble marks `amount` as deprecated: its fixed
seven-decimal scaling is wrong for some tokens, so the importer reads exact `amount_raw` strings.
The TTP dictionary documents negative fee rows as refunds; fee rows are summed per transaction.
See the [Hubble token transfer data dictionary](https://github.com/stellar/stellar-dbt-public/blob/master/models/docs/sources/token_transfers_raw.md),
the [curated token transfer model](https://github.com/stellar/stellar-dbt-public/blob/master/models/marts/tokens/transfers/token_transfers.yml),
and the [transaction memo dictionary](https://github.com/stellar/stellar-dbt-public/blob/master/models/docs/sources/history_transactions.md).

`import-history` streams rows and commits batches of 500. It skips and counts rows at or after the
first Horizon movement and contract-token rows. It refuses accounts with an opening balance. Keep the
date range no later than your intended backfill: BigQuery partitions this table by `closed_at`, and
the account filter does not avoid scanning unrelated rows in the selected dates. BigQuery can charge
for scanned bytes; check the query estimate before running it. Hubble updates in batches, so recent
history may lag Horizon. The import records data from the selected export only and does not call
Google or Horizon itself.

## Safe shutdown and restart

`nostro serve` and `nostro sync` are safe to stop with `SIGTERM` or `SIGINT`.
The current pull is allowed to finish, and the cursor is committed in the same
transaction as its movements. Stop the process, then run the same command again:
it resumes from the saved cursor and the movement identity constraint makes a
replayed page harmless.

For a controlled deployment, send `SIGTERM`, wait for the process to exit with
status 0, and only then replace the container or database volume. A forced kill
may leave an unfinished transaction, but it cannot leave a partially advanced
cursor.

## SQLite backup and restore

Stop writers before copying a SQLite database. The simplest portable backup is:

```bash
nostro serve --db /var/lib/nostro/nostro.db &
PID=$!
kill -TERM "$PID"
wait "$PID"
cp --reflink=auto /var/lib/nostro/nostro.db /backups/nostro-$(date -u +%Y%m%dT%H%M%SZ).db
```

Restore by replacing the database while the service is stopped, then verify the
schema and invariants before accepting traffic:

```bash
cp /backups/nostro-20261124T120000Z.db /var/lib/nostro/nostro.db
nostro doctor --db /var/lib/nostro/nostro.db
nostro serve --db /var/lib/nostro/nostro.db
```

For PostgreSQL and MySQL, use consistent snapshot tools (`pg_dump --format=custom`
/ `pg_restore`, or `mysqldump --single-transaction`). Never copy live database
files from those servers.

CI runs `scripts/check-backup-restore.mjs` against a migrated SQLite database to
ensure a backup can be restored and opened by the current binary.

## PostgreSQL and MySQL backup and restore

Stop `nostro serve` (and any `nostro sync` cron jobs) before restoring so no
writers race with the restore, and take a consistent snapshot before every
upgrade:

<!-- guide:pg-backup -->
```bash
# PostgreSQL
pg_dump --format=custom --file="nostro-$(date -u +%Y%m%dT%H%M%SZ).dump" "$DATABASE_URL"
pg_restore --clean --if-exists --dbname="$DATABASE_URL" nostro-20261124T120000Z.dump
```

<!-- guide:mysql-backup -->
```bash
# MySQL
mysqldump --single-transaction --routines --triggers nostro > "nostro-$(date -u +%Y%m%dT%H%M%SZ).sql"
mysql nostro < nostro-20261124T120000Z.sql
```

After any restore, run `nostro doctor --db "$DATABASE_URL"` before starting
`nostro serve`.

> **Webhook replay after a restore:** The `webhook` consumer cursor is stored in
> the database, so restoring an older backup also rolls that position back.
> Receivers will see events emitted between the backup and the crash again;
> dedupe on event `id` as described in [docs/webhooks.md](./webhooks.md).

## Upgrading and rolling back

`nostro migrate` is the only command that changes the schema; `serve` and every
other command refuse a database whose schema version differs from what they
expect. Migrations only go forward—there is no `down` migration.

1. Stop `nostro serve` with `SIGTERM` and wait for exit status `0`.
2. Back up the database (see above).
3. Run `nostro migrate --db "$DATABASE_URL"`.
4. Start the new `nostro serve` binary and verify `nostro doctor --db "$DATABASE_URL"`.

To roll back, stop the new `nostro serve`, restore the pre-upgrade database
backup, and start the previous binary version against it.

## Rotating API keys and webhook secrets

**API keys:** Create a second key, update clients, then revoke the old key—no
restart is required because `serve` checks key revocations on each request:

<!-- guide:rotate-keys -->
```bash
nostro keys create --tenant acme --label "prod-next" --scopes read,write --db "$DATABASE_URL"
nostro keys list --tenant acme --db "$DATABASE_URL"
nostro keys revoke <old-key-id> --db "$DATABASE_URL"
```

**Webhook secret:** `nostro serve` signs deliveries with one `--webhook-secret`
(`NOSTRO_WEBHOOK_SECRET`). To rotate without dropping deliveries, update your
receiver first so it calls `verifyWebhook()` with both the old and new secrets
(accepting a match on either), then restart `nostro serve` with the new secret,
and finally remove the old secret from the receiver.

## Daily checks and what to do when

Run `nostro doctor --db "$DATABASE_URL"` daily (and `nostro doctor --attest --account <G...> --db "$DATABASE_URL"`
periodically against Horizon) to verify invariants I1–I4. `doctor` exits `0`
when clean and `1` when any error finding is present.

| Finding / symptom | Meaning | What to do |
|---|---|---|
| `disposition_unsupported`, `allocation_asset`, `allocation_over_movement`, `allocation_over_expectation`, `allocation_account_mismatch`, `allocation_direction_mismatch`, `expectation_status_mismatch`, `expectation_cancelled_with_allocations`, `supply_missing_issue`, `supply_short`, `muxed_id_duplicate` (I1) | Movement, allocation, or expectation state violates total disposition. | Inspect the reported `movementId` with `nostro show <id>` and open or resolve exceptions via `nostro exceptions` / `nostro resolve`. |
| `balance_mismatch` (I2) | Recorded movements do not match the on-chain Horizon balance. | Re-run `nostro sync --account <G...>`; if history predates Horizon retention, backfill with `nostro import-history`. |
| `journal_unbalanced`, `journal_posting_sequence`, `journal_asset`, `journal_cash_mismatch`, `journal_stale`, `manual_entry_touches_cash`, `accrual_mismatch` (I3) | Journal entries are missing, stale, or out of balance. | Run `nostro post` for `journal_stale`; inspect `entryId` with `nostro show <id>` for other I3 errors. |
| `event_missing`, `event_chain_broken` (I4) | A decided movement has no event, or its retained decision chain is broken. | Stop writers and inspect the database before resuming webhook delivery; restore from a clean backup if tampered. |

### Sync, API, and store errors

| Error / symptom | Likely cause | What to do |
|---|---|---|
| Schema version mismatch on startup | Binary upgraded without running `nostro migrate`. | Stop `serve`, back up the database, run `nostro migrate`, and restart `serve`. |
| Horizon `429` or `5xx` during `sync` / `serve` | Upstream rate limit or transient Horizon outage. | Retry `nostro sync`; in `serve`, the next poll resumes from the saved cursor without data loss. |
| Soroban RPC `4xx` / `5xx` on `--rpc` | Stale ledger window or unreachable RPC node. | Verify `--rpc` URL and network; re-run `nostro sync` once the endpoint is healthy. |
| `resolution_refused` or `conflict` | Exception already resolved, or expectation reference conflicts. | Fetch the current state with `nostro show <id>` before retrying. |
| `SQLITE_BUSY` / database locked | Multiple writers (`serve` and `sync`) sharing one SQLite file. | Run only one writer against SQLite, or move to PostgreSQL / MySQL for concurrent writers. |

Run `node scripts/run-guide.mjs --check` (or `pnpm guide:check`) in CI to
verify that every `FindingCode` is documented and all `<!-- guide:<name> -->`
steps parse cleanly.

## Listing and removing tenants

`nostro` keeps multiple tenants in one database. Listing and removing tenants are
operator-only commands run directly against the database (they are not on
`StoreReader` and not exposed over the HTTP API):

```bash
nostro tenants --db /var/lib/nostro/nostro.db
nostro tenants --db /var/lib/nostro/nostro.db --json
```

Each row reports the tenant id, number of movements, journal entries and open
exceptions, and the first and last recorded activity timestamps.

To preview deleting a tenant that has left without changing anything:

```bash
nostro tenants remove acme --dry-run --db /var/lib/nostro/nostro.db
nostro tenants remove acme --dry-run --json --db /var/lib/nostro/nostro.db
```

To remove a tenant permanently:

```bash
# Interactive: asks you to type the tenant id to confirm.
nostro tenants remove acme --actor alice@example.com --reason "Contract ended" --db /var/lib/nostro/nostro.db

# Non-interactive / scripts:
nostro tenants remove acme --yes --actor automation --reason "Contract ended" --json --db /var/lib/nostro/nostro.db
```

Removal runs in a single transaction and deletes from every table with a
`tenant_id` column. The append-only triggers on the journal, period actions,
refund links, and event log remain in place and accept deletes only while
`removeTenant()` is running and only for the targeted tenant.

Removal refuses while the tenant still has any watched accounts or unrevoked API
keys and lists them so you can stop watching those accounts and revoke the keys
first. One audit row stays in `tenant_removals` with `id`, `removed_tenant_id`,
`removed_at`, `actor`, `reason`, and deleted row counts per table; it holds no
payment data.

> **Retention and backups:** Accounting records often must be kept for years by
> law, and existing database backups still hold the removed tenant's data until
> those backups expire or are rotated. Checking legal retention obligations and
> handling backups is the operator's responsibility.

## Second-Horizon confirmation for large payments

For high-value credits, pass `--confirm-horizon <url>` and repeatable
`--confirm-above <asset>=<amount>` to `nostro reconcile` or `nostro serve`:

```bash
nostro serve --account G... \
  --horizon https://horizon.stellar.org \
  --confirm-horizon https://horizon-backup.example.org \
  --confirm-above native=10000 \
  --confirm-above USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN=50000
```

Startup refuses a confirming Horizon with the same host or a differing
`network_passphrase`. Large credits remain `pending` until confirmed (never
settling, posting, or emitting `movement.decided` on an unconfirmed or forged
report); mismatched facts open `SOURCE_GAP_DETECTED` immediately, and
persistent `absent`/`unavailable` responses open `SOURCE_GAP_DETECTED` after
15 minutes so an operator can inspect and apply or ignore them by hand. Without
these flags, `reconcile()` makes no extra network requests.

## Moving to another host

Stop writers on the source database, dump the tenant to NDJSON, migrate the
target database, and load the dump:

<!-- guide:move-host -->
```bash
nostro dump --db "$SOURCE_DATABASE_URL" --tenant acme --output acme.ndjson
nostro migrate --db "$TARGET_DATABASE_URL"
nostro load acme.ndjson --db "$TARGET_DATABASE_URL"
nostro keys create --tenant acme --label "prod" --scopes read,write --db "$TARGET_DATABASE_URL"
```

API keys are never included in a dump, and external API client `?after=<seq>`
cursors must be reset on the target. Webhook consumer positions are translated
automatically. See [docs/dump-and-load.md](./dump-and-load.md) for details.

## Exit codes

| Command | `0` | `1` | `2` |
|---|---|---|---|
| `serve` | Clean shutdown on `SIGTERM` or `SIGINT`. | Startup or runtime failure (schema mismatch, DB error). | Invalid CLI flags or configuration. |
| `sync` | Sync completed cleanly. | Horizon, RPC, or store error during sync. | Invalid CLI flags or missing required options. |
| `doctor` | All checked invariants (I1–I4) hold. | One or more error findings reported. | Invalid CLI flags or schema mismatch. |
## Sponsored wallet discovery

Platforms that create customer wallets and pay their reserve as sponsor can watch them automatically
with sponsor discovery rules:

```bash
nostro discover add --sponsor G... --max 1000 --db /var/lib/nostro/nostro.db
nostro discover list --db /var/lib/nostro/nostro.db
nostro discover run --network public --db /var/lib/nostro/nostro.db
nostro discover remove --sponsor G... --db /var/lib/nostro/nostro.db
```

Rules live in `discovery_rules`. `nostro serve` runs every rule every 15 minutes (sharing Horizon's
rate limiter), takes only accounts whose own `sponsor` field matches the rule's sponsor (ignoring
trustline-only sponsorships), records them with source `discovered` in `watched_accounts`, stops
adding once `--max` is reached without unwatching existing accounts, and never re-adds a discovered
wallet removed via `DELETE /v1/accounts/{account}`.

## Wallet health checks and balance limits

`nostro serve` checks every watched account every 5 minutes, and operators can run an on-demand
check with `nostro check-wallets` (which exits `1` when any problem is detected). Failed Horizon
reads change nothing.

Balance limits per tenant, account and asset can be managed via CLI or API (`GET/PUT/DELETE /v1/limits`):

```bash
nostro limit set --account G... --asset native --min 5 --max 5000
nostro limit list --account G...
nostro limit remove --account G... --asset native
```

When something goes wrong, nostro opens one `WALLET_PROBLEM` exception per `(account, asset, problem)`
and resolves it automatically once clear:

- **`frozen`**: A trustline has `is_authorized: false`. `evidence.holderMayKeepOffers` shows whether existing offers stay open. Contact the asset issuer or direct customers to another settlement asset.
- **`no_trustline`**: The account has an open incoming expectation in an asset for which it holds no trustline (skipped when the account is the issuer). Establish the trustline on-ledger or cancel/reissue the invoice.
- **`closed`**: Horizon returned HTTP `404` because the account was merged away or never funded. Fund/recreate the account or stop watching it via `DELETE /v1/accounts/{account}`.
- **`low_balance`**: Spendable balance fell below `--min`. For native XLM, spendable balance deducts selling liabilities and the CAP-33 reserve `(2 + subentry_count + num_sponsoring - num_sponsored) * base_reserve`. Top up the account.
- **`high_balance`**: Spendable balance exceeded `--max`. Sweep excess funds to treasury or adjust `--max`.
