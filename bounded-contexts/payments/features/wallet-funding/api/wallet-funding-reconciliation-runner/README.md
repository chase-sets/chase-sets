# Wallet funding reconciliation

The opt-in `native-postgres` feature runs the worker's
`payments.wallet-funding-reconciliation` job. Each pass takes the hundred wallet
fundings that have waited longest and are not settled, asks Stripe what became of
their payment and of their refunds, and records it. It cancels a payment nobody paid
within a day of its quote, asks for a refund that was wanted and never asked for, and has
Settlement hold, take, free or give back that refund's money. Then it asks about money that was added before and may
have gone back since.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default. Before the first pass the host
names the Stripe account (`chase_sets_stripe::keep`) and says whether Settlement holds added
funds (`postgres::prepaid_balance`, from `SETTLEMENT_PREPAID_BALANCE_ENABLED`). A pass without
either does not start.

## Payments

- **A capture counts only as quoted.** One in another amount or currency
  (`funding-provider-amount-mismatch`), or whose money went back to the payer
  (`funding-provider-money-returned`, which the charge says), is not recorded. The funding is
  reported in every pass until a person looks. The same holds for a cancelled payment that
  Stripe names with another amount or currency, and its amount goes on counting against the
  account's limit.
- **A payment that can still be paid is cancelled** a day after its quote, or at once while
  Settlement holds no added funds. It is left alone when its capture or cancellation was
  recorded while Stripe was asked how it stands.
- **A debit the bank is working on is authorized**, also before Stripe reports that. It is never
  cancelled, and its amount counts for as long as it takes.
- **A debit that failed** is recorded with one of three reasons and then cancelled at once, because
  Stripe would let it be tried again. Its amount counts until Stripe confirms that. If the bank
  turns out to be working on it again, it is authorized again and its amount counts again.
- **A payment Stripe does not have ends its funding** only a day after somebody first set out to
  create it. Until then it is `funding-provider-outcome-unknown`.
- Once nothing can come of a funding, its amount stops counting against its account's limit.

## Refunds

- **Stripe is asked for a refund once.** Settlement sets the money aside first, and the request
  is on record as `submitting` before it is sent. From then on the refund is only looked for: by
  its reference, or among the payment's refunds.
- **A refund that Stripe refused to make** is never asked for again. Its money is freed only
  when Stripe's whole list for the payment does not have it, shows no live refund that this
  funding did not make, and leaves its amount covered by what was added. Otherwise it stays
  held as `create-rejected-proof-indeterminate` or `create-rejected-unknown-live-refund`.
- **Settlement takes the money of a refund that was paid, and gives it back** if Stripe reports
  later that it failed. It frees the money of one that failed or was cancelled before.
- **A success reported after a failure** is asked about first. While that is open, or once Stripe
  is on record with both, the money is neither freed nor given back.
- Without the prepaid setting Settlement is asked nothing: a refund that waits for its money to
  be set aside is refused, and one that ended keeps `authority-unavailable`.
- Settlement does each thing once however often it is asked, so a command whose commit is not
  confirmed is sent again, up to five times in a pass.

## Money that went back

Stripe normally reports a dispute, or a paid refund that failed. A pass also asks about up to 25 captured fundings, the
longest due first, and records what it finds as that report would have been, once, whether the report comes before,
later or never.

- **It asks for the payment's disputes** and, if the funding has refunds that were paid out, for the payment's refunds.
  A refund that is not in that list as it is on record is asked for by itself.
- **A funding is asked about once a day**, until 540 days after anything was last recorded of it. One that Stripe did not
  answer clearly for is asked about again after an hour, however old it is
  (`funding-returned-money-unknown`, unless something more exact is known). Three of those end the check for the pass.
- **What is clear is recorded all the same.** A dispute without its amount, fee or currency, or with a status that is not
  known here, keeps none of the others back.
- **A recorded end of a dispute stands.** Another one is reported as `funding-dispute-outcome-conflict` and not corrected.
- **A refund that failed or was cancelled** has its money given back by Settlement. One of another amount or name is kept
  for a person and moves nothing.
- After six hours without a clear answer the funding counts as one that waits for a person.

## Rules

- Stripe has ten seconds for each call, and a redirect is refused.
- No funding is started after 20 seconds of a pass, and nothing is asked about a refund after
  30, so that a call that takes its whole ten seconds can still be recorded within the 60 a pass
  may take. No funding is asked about again after 30 seconds, and nothing about one after 40. A slow Stripe leaves some of the hundred to the next pass, which takes them first.
- Each decision reads the funding's facts and appends to them in one transaction that holds the
  stream's row.
- One reason is logged for each funding, the first thing about it that is still open: one of the
  codes above, the refund's own exception, or `funding-intent-missing`,
  `refund-provider-outcome-unknown`, `refund-failure-contradicted`, `stripe-unreachable`,
  `stripe-refused-<status>`, `stripe-unreadable`, `time-spent`, `record-refused` for facts that do not fit together, and `record-unavailable` for a database
  that did not take the record. The log takes four words, so it says `unknown-live-refund` for
  `create-rejected-unknown-live-refund` and `success-after-failure-unverified` for
  `refund-success-after-failure-unverified`, and a hyphen for each underscore. What is on record keeps its whole name.
- Every pass counts the refund matters nobody took on and the fundings Stripe does not answer for
  (`operatorAttentionAmount`) and the
  refunds Stripe refused to make in the last day (`refusedCreationsAmount`), as `3.00` for
  three. The worker warns with the type `payments.wallet-funding-refund-attention` when either
  is above zero, as it does for the incumbent.

`src/reviewed.rs` has what an operator does about such a refund through the
[native API](../../../payments/api/payments-api/README.md): take a matter on, have Stripe's list read again, or have
refunds that were made outside taken off the balance. The job does none of it.

## When a pass dies

No transaction is open while Stripe is asked, and none is on both Payments' and Settlement's
database. Stripe is never asked to do something again because its answer did not come.

- **A cancel** carries no idempotency key, since Stripe refuses to cancel what it has cancelled
  or collected. If its outcome is not recorded, the next pass asks how the payment stands and
  records that. A payment that was cancelled is then recorded as `cancelled` instead of `failed`
  with `stale_pending`.
- **After Settlement set money aside**, and before Payments recorded it, the next pass asks again
  and is given the same reservation.
- **After Stripe was asked for a refund**, the next pass looks for it. One that never reached
  Stripe is not found, and is reported with `refund-provider-outcome-unknown` in every pass. A
  person has to settle it.
- **After Settlement took, freed or gave back money**, the next pass asks again, finds it done and
  records that.
- **A worker that loses its lease** while Stripe answers a cancel or a refund still records the
  answer and then stops. Another worker that starts meanwhile finds the refund claimed and looks
  for it.
- The funding's facts and the release of its amount against the account's limit are committed
  together. `reconciled_at` follows in its own transaction, so a pass that dies before it takes
  the same funding first again.

## Differences from TypeScript

- One reason is logged for each funding, where TypeScript counts all of them.
- Nothing is asked of Stripe about a refund after 30 seconds of a pass, and nothing about money that went back after 40.
- The log does not name what a check for money that went back found. The recorded facts do: those of the job were
  performed by `usr_identity_system`.
- The proof that a refund was not made is read in the pass Stripe refused it in only when there is
  time, and otherwise in the next.

A refund that waits for Settlement, or whose outcome Stripe does not know yet, is recorded again in
every pass by both, because the time in it is new.

## Evidence and cutover

`deployables/platform-worker/__tests__/native-wallet-funding-reconciliation-job-parity.db.test.ts`
runs the job against the incumbent over two copies of the deployed Payments and Settlement schemas,
with one stand-in for Stripe on the same machine. It compares every request with its key and API
version, the facts, stream heads and reservations of both contexts, the row count of every table and
the schedule.

The host binds Payments, Settlement and the control plane. The Payments role needs:

- SELECT on `payments_wallet_funding_pages`
- SELECT and UPDATE on `payments_wallet_funding_creation_reservations`
- SELECT and INSERT on `event_store_events`, with USAGE on its position sequence
- SELECT, INSERT and UPDATE on `event_store_streams`

The Settlement role needs the same on Settlement's event store. The control role needs what every
scheduled job needs.

Before the cutover, look for fundings the job would report with a `funding-provider-` code, and for
refunds that already wait for a person: listing the job settles neither. Confirm also that the worker's
pods reach Stripe directly, since the host uses no proxy.
