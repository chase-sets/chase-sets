# Settlement wallet sweeps and account linkage

The opt-in `native-postgres` feature runs one leased pass of any of three of
Settlement's scheduled jobs, on the shared runner's `postgres::steps` and `postgres::job`:

- `settlement.spend-hold-sweep` returns the credit a buyer's spend hold
  reserved, once the hold's expiry has passed. A hold whose payment still waits
  for confirmation is kept 14 days longer.
- `settlement.seller-funds-release` makes a seller's pending sale proceeds and
  shipping allowances available, once their clearance window has passed or
  their order has been refunded in full at the seller's cost.
- `settlement.account-linkage-closer` publishes which accounts share a payment
  instrument or an address, and clears a cluster that too few still share.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A pass takes the lease `job:<name>` and claims the job's row in
`platform_scheduled_runners`, as the worker's own runner does, so while both
workers know the job only one of them runs it in each interval. It then reads
up to 500 due rows with the incumbent's statements and handles each in a
transaction of its own.

A wallet sweep takes the oldest rows first. It folds the wallet's whole stream
with the fulfillment source runner's `wallet`, decides `ReleaseSpendHold` or
`MarkLedgerEntryAvailable` again, and appends the result at the version it
read, with the worker's system identity. A row the stream has moved past
changes nothing.

A hold or an entry that a wallet sweep cannot release does not keep the others from
theirs. Nothing of it is written: no part of a wallet is decided from a stream that
could not be read whole. It stays due, the pass counts it as failed, and the pass
is not recorded as completed. The worker logs the first eight by name. `record-refused` is one whose wallet refuses it or has an
event this port does not read, and `record-unavailable` one whose wallet moved
meanwhile or could not be read or written.

Whether a payment still waits is read from `settlement_payment_sources`, which
the payment source group writes. A hold with no payment there ends at its expiry,
so while that table is empty after a crash the holds of waiting payments do too.

A sale with pending refunds against it is released as a whole: the first of its credits that
is due brings the others of the order and then those refunds, in one append, and the others'
own rows then change nothing.

A released hold gives each lot of money the buyer added back what it set
aside. A lost card dispute that waited only for that hold is taken back in the same
append, as the fulfillment source runner's README says.

The clearance windows and the high-value threshold come from the
`settlement.clearance-window` policy document in force at the pass's own time,
or from the launch values without one. A document that does not decode ends the
pass. It never falls back to the launch values.

The funds release first asks where `settlement-support-hold-projection` stands,
because it reads the holds that projection writes. While the group waits for a
rebuild, or any of its three sources has a blocked stream, an event the
projection reads and has not come to, or cannot be read, the pass releases
nothing for any seller. Its `due` then counts the reasons, one for each source at
most, with `ran` and `acted` at 0. From the third such pass in a row it also
names them as failed items, `support-holds.<source>` with `blocked-streams`,
`events-unapplied` or `source-unreadable`, or `support-holds` with
`rebuild-due`. The host counts those passes, so its restart starts the count
again. It reads the events of Payments and Platform Operations read-only, over
the endpoints the host names (`FURTHER`).

The linkage closer takes the clusters in the order of their signal and key,
behind the cursor its last full pass left, and starts again from the first once
a pass finds fewer than 500. It gives a new cluster a random hash, which is all
its stream and its facts name the cluster by, and appends as Settlement's own
system user. The number of accounts and the signals that count come from the
`settlement.account-linkage-flags` document in force. As in the incumbent, one
that does not decode leaves the launch policy.

## Differences from the incumbent

- The incumbent logs its reasons with the numbers of blocked streams and waiting
  events, on every pass. A pass here names each source and what is wrong, and
  only from the third pass in a row, where the incumbent's log becomes a warning.
- The incumbent also waits when its worker does not mount the projection. This
  crate reads the stored checkpoints instead, whichever runtime applies the
  group, so a projection nothing runs shows as events not applied once there are
  any.
- A read of Settlement's own database that fails while asking ends the pass. The
  incumbent releases nothing either, but for its own events it counts such a
  pass as held.
- The funds release writes no `settlement_work_claims` rows and does not read
  the incumbent's. The job's lease and the stream's version keep an entry from
  being released twice. An entry another worker has claimed waits for the
  incumbent and not for this sweep.
- The incumbent counts an entry that is already available as released. A pass
  here counts only the wallets it changed.
- A wallet that moves between the read and the append leaves its hold or entry due
  at the next interval. The incumbent decides a hold again up to five times at once,
  and ends its pass at an entry. The linkage closer ends its pass at a cluster that
  moved, where the incumbent decides up to four times.
- A wallet sweep goes on past a hold or an entry that fails. The incumbent's first
  failure ends its pass, so one that always fails keeps those behind it from theirs.
- The linkage closer marks a cluster as flagged together with the fact it
  appends. The incumbent marks it first, so a cluster it then fails on stays
  marked, with no fact, until a later pass serves it.
- The linkage closer moves its cursor with the last cluster of a page, or to the
  last one it served when its time ends the pass first. A pass that fails starts
  from the same place next time, as the incumbent's does.
- A pass of the linkage closer counts every cluster it changed. The incumbent
  counts only those it flagged.
- A linkage policy that cannot be read ends the closer's pass. The incumbent
  takes the last one it read, or the launch policy.
- The policy document is read once in every pass. The incumbent may use one it
  read earlier, for as long as its cache allows or while the database cannot
  be read.
- A pass stops starting items once it has used half its 60 seconds. The rest
  are still due at the next interval.
- A stored fact or time this port does not read as V8 does fails its item, or the linkage
  closer's pass, rather than being guessed.

On both sides a pass with a failure leaves `last_completed_at` as it was. Each pass reads
the 500 oldest due rows and begins none after 30 seconds, so the rest are held back only by
as many that always fail, or by fewer at the front that each run into the time limit of a
statement.

## Evidence and cutover

`wallet-sweeps-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's own services on separate schemas of one disposable database and
compares the stored events, the stream heads, the row count of every table, the
schedule rows, and the linkage clusters and cursor. Each side makes its own
cluster hashes, so a linkage stream is compared by its cluster's signal and key.
Both sides read the same events of Payments and Platform Operations, and the
fixture stores where the support hold projection stands on each.

Before cutover:

- Confirm that the native role and the incumbent's role have the same session
  `TimeZone`. A window of days is subtracted in it, so a daylight saving change
  inside the window would move the release by an hour.
- Time the matured entries statement on the target. No index covers pending
  entries or refunds, so it reads the whole ledger a few times, whatever the
  number of pending entries, and a statement may take 15 seconds.
- Confirm that the native roles of Payments and Platform Operations may read
  `event_store_events` there. A role that may not holds every release.
- Time the linkage closer's statement on the target too. It groups every active
  payment instrument and address on every pass. A listing that takes half
  the pass leaves no time for a cluster, so no pass would get anywhere.

The target role needs SELECT on `settlement_ledger_entry_pages`,
`settlement_wallet_spend_holds`, `settlement_payment_sources`,
`settlement_order_fulfillment_sources`,
`settlement_account_risk_sources`, `settlement_order_trust_signal_sources`,
`settlement_support_holds`, `settlement_support_hold_releases`,
`settlement_support_hold_operator_releases`,
`settlement_account_instrument_risk_sources`,
`settlement_account_address_risk_sources` and `platform_policy_documents`,
SELECT and INSERT on `event_store_events`, SELECT, INSERT and UPDATE on
`event_store_streams` and `settlement_account_linkage_clusters`, SELECT,
INSERT, UPDATE and DELETE on `settlement_account_linkage_closer_cursors`, and
USAGE on the sequence of the events' position. For the funds release it also
needs SELECT on `event_projection_group_revisions`,
`event_subscription_checkpoints`, `event_projection_recovery_markers` and
`event_projection_blocked_streams`, and the roles of Payments and Platform
Operations need SELECT on their `event_store_events`. The control role needs
SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the lease
grants every group needs.
