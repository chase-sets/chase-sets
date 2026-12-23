# Settlement wallet sweeps

The opt-in `native-postgres` feature runs one leased pass of either of two of
Settlement's scheduled jobs, on the shared runner's `postgres::job`:

- `settlement.spend-hold-sweep` returns the credit a buyer's spend hold
  reserved, once the hold's expiry has passed.
- `settlement.seller-funds-release` makes a seller's pending sale proceeds and
  shipping allowances available, once their clearance window has passed.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A pass takes the lease `job:<name>` and claims the job's row in
`platform_scheduled_runners`, as the worker's own runner does, so while both
workers know the job only one of them runs it in each interval. It then reads
up to 500 due rows with the incumbent's statements, oldest first, and handles
each in a transaction of its own: it folds the wallet's whole stream with the
fulfillment source runner's `wallet`, decides `ReleaseSpendHold` or
`MarkLedgerEntryAvailable` again, and appends the result at the version it
read, with the worker's system identity. A row the stream has moved past
changes nothing.

The clearance windows and the high-value threshold come from the
`settlement.clearance-window` policy document in force at the pass's own time,
or from the launch values without one. A document that does not decode ends the
pass. It never falls back to the launch values.

## Differences from the incumbent

- The funds release writes no `settlement_work_claims` rows and does not read
  the incumbent's. The job's lease and the stream's version keep an entry from
  being released twice. An entry another worker has claimed waits for the
  incumbent and not for this sweep.
- The incumbent counts an entry that is already available as released. A pass
  here counts only the wallets it changed.
- A wallet that moves between the read and the append ends the pass, and the
  hold or entry is still due at the next interval. The incumbent decides a hold
  again up to five times at once, and fails on an entry as this one does.
- The policy document is read once in every pass. The incumbent may use one it
  read earlier, for as long as its cache allows or while the database cannot
  be read.
- A pass stops starting items once it has used half its 60 seconds. The rest
  are still due at the next interval.
- A stored fact or time this port does not read as V8 does ends the pass
  rather than being guessed.

On both sides the first failure ends the pass and leaves `last_completed_at`
as it was. An item that always fails holds back those behind it.

## Evidence and cutover

`wallet-sweeps-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's own services on separate schemas of one disposable database and
compares the stored events, the stream heads, the row count of every table and
the schedule rows.

Before cutover:

- Confirm that the native role and the incumbent's role have the same session
  `TimeZone`. A window of days is subtracted in it, so a daylight saving change
  inside the window would move the release by an hour.
- Time the matured entries statement on the target. No index covers pending
  entries, so it reads the whole ledger, and a statement may take 15 seconds.

The target role needs SELECT on `settlement_ledger_entry_pages`,
`settlement_wallet_spend_holds`, `settlement_order_fulfillment_sources`,
`settlement_account_risk_sources`, `settlement_order_trust_signal_sources`,
`settlement_support_holds` and `platform_policy_documents`, SELECT and INSERT
on `event_store_events`, SELECT, INSERT and UPDATE on `event_store_streams`,
and USAGE on the sequence of the events' position. The control role needs
SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the lease
grants every group needs.
