# Settlement API

Twenty-two reads of wallets, payouts and payout setup under `/api/settlement`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `settlement`. Both read the same
tables, so requests may be split between them. Nothing here writes or asks Stripe.

| Route                                                      | Handler             |
| ---------------------------------------------------------- | ------------------- |
| `GET /account-status`                                      | `status.rs`         |
| `GET /wallet`                                              | `wallet.rs`         |
| `GET /wallet/entries`                                      | `wallet.rs`         |
| `GET /wallet/adjustments/{reference}`                      | `wallet.rs`         |
| `GET /payout-readiness`                                    | `readiness.rs`      |
| `GET /payout-setup/progress`                               | `readiness.rs`      |
| `GET /payouts`                                             | `payouts.rs`        |
| `GET /payouts/{id}`                                        | `payouts.rs`        |
| `GET /payouts/{id}/timeline`                               | `payouts.rs`        |
| `GET /payouts/quick-amounts`                               | `payouts.rs`        |
| `GET /payouts/reconciliation`                              | `operations.rs`     |
| `GET /payouts/reconciliation/runs`                         | `operations.rs`     |
| `GET /payouts/reconciliation/jobs/{jobId}`                 | `operations.rs`     |
| `GET /payouts/reconciliation/jobs/{jobId}/events`          | `operations.rs`     |
| `GET /payouts/provider-idempotency`                        | `operations.rs`     |
| `GET /accounts/{accountId}/payout-review-hold`             | `holds.rs`          |
| `GET /wallet-adjustments`                                  | `adjustments.rs`    |
| `GET /wallet-adjustments/{adjustmentId}`                   | `adjustments.rs`    |
| `GET /wallet-adjustments/reconciliation`                   | `reconciliation.rs` |
| `GET /wallet-adjustments/accounts/{accountId}/summary`     | `adjustments.rs`    |
| `GET /wallet-adjustments/accounts/{accountId}/adjustments` | `adjustments.rs`    |
| `GET /wallet-adjustments/accounts/{accountId}/ledger`      | `wallet.rs`         |

The host relays every other request under `/api/settlement`: all writes, and these reads.

1. `/payouts/platform-balance-forecast` and `/money-health` ask Stripe for the platform's balance.
2. `/provider-health` tells how the TypeScript API's own Stripe connection is set up.
3. `/payouts/reconciliation/jobs/{jobId}/events`, a [stream](../../../../../../deployables/platform-api/native/README.md#streams), unless the host is told where
   streams are counted (`PLATFORM_CONTROL_DATABASE_URL`).
4. `/wallet/staging-proof-credits/{accountId}` is for staging only.
5. `/wallet/prepaid/attention` and `/wallet/prepaid/accounts/{accountId}`, which are for operators,
   and `/wallet/prepaid-funding-candidates` and `/wallet/prepaid-funding-candidates/{fundingId}`,
   which are for the account itself. Prepaid Balance is off.
6. `/clearance-policy` and `/payout-bounds-policy` are the policy documents every context has.
7. `/accounts/{accountId}/support-holds` lists the holds an operator may release, for the wallet
   workbench and nothing else.

## Who may read what

1. The first ten need `payouts.view` and read only what belongs to the session's account. Another
   account's payout or adjustment is not found.
2. Unfinished payouts, runs and jobs need `payouts.reconcile` or `payouts.platform.view`, and
   idempotency keys need `payouts.reconcile`. Without `payouts.platform.view` a caller sees the
   payouts, jobs and keys of their own account.
3. A review hold needs `payout-review-holds.manage` or `payouts.platform.view`.
4. Everything under `/wallet-adjustments` needs `wallet-adjustments.view` and reads any account.
5. The provider's codes and words are for operators. An account reads why a payout failed in
   Settlement's own words (`seller.rs`), and no description of an adjustment or of a payout that
   came back.

## Database access

The host reads `DATABASE_URL_SETTLEMENT`, besides what every context needs. In it its login needs
`SELECT` on:

1. `settlement_wallet_pages`, `settlement_ledger_entry_pages`, `settlement_wallet_adjustment_pages`,
   `settlement_wallet_spend_holds`, `settlement_support_holds`, `settlement_support_hold_releases` and
   `settlement_support_hold_operator_releases`.
2. `settlement_payout_pages`, `settlement_payout_readiness_pages`,
   `settlement_provider_idempotency_keys`, `settlement_provider_operations`,
   `settlement_reconciliation_runs`, `settlement_payout_reconciliation_jobs` and
   `settlement_payout_reconciliation_job_events`.
3. `platform_policy_documents`, for the payout bounds, and `event_store_events`, for review holds
   and for what a wallet with money added by card can spend.
4. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

## What it refuses and what it keeps

1. A page of entries or payouts has 1 to 250 rows, 50 unless asked. A list of unfinished payouts has
   up to 500 rows, and a list of runs or keys up to 100. A limit out of range is held within it.
2. Under `/wallet-adjustments` a limit or an offset out of range is 400 `validation_failed` with the
   field, and a page has at most 100 rows.
3. A limit or an offset that is no whole number is 400: `validation_failed` under
   `/wallet-adjustments` and `invalid_query` elsewhere. So is an offset of 2^63 or more.
4. The summary of open payouts covers 250. With more it says that it is incomplete and names none.
5. Quick amounts go by the payout bounds in force when they are asked for, and by the launch bounds
   where there are none. Bounds that cannot be read are 500, and so is a wallet that is not in US
   dollars. The parity spec pins where these statuses are not the TypeScript route's.
6. A timeline tells everything there is of a payout, in the order it happened.
7. A database that fails and a row that cannot be read are 500.
8. A read that names the writes it must see waits for the projections in `routes.rs`.
   `settlement-fulfillment-source-projection` is not among them: only the workers know whether it
   runs, and the TypeScript API does not wait for it either.
9. What a wallet can spend is on its page unless it has money added by card. Then it is folded from
   all of the wallet's events, 500 at a time. TypeScript starts from the wallet's last snapshot, so
   it reads fewer events of a long history; the answer is the same.

## Proof

`deployables/platform-api/__tests__/native-settlement-parity.test.ts` sends the same requests to
the TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
