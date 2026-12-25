# eBay account deletion receipt expiry

The opt-in `native-postgres` feature runs the worker's
`channels.ebay-account-deletion-receipt-expiry` job. It deletes the receipts of
eBay's account deletion notices once their 30 days have passed, 500 at a time and
the oldest first, until none that had expired when the pass began is left. What was
recorded about acting on a receipt goes with it.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

## Differences from the incumbent

- The incumbent keeps an unfinished sweep in its process, goes on with it in later
  runs for up to half an hour, and sweeps once whenever a worker starts. Here a
  pass that did not finish is due again a minute after it began, whether it failed,
  ran out of time or its process was lost, so neither is needed. Each pass takes
  its own cutoff.
- A pass starts no batch after 10 seconds, and the next one is due a minute after
  it began. A large backlog therefore takes several times longer than under the
  incumbent, which deletes without a pause. A receipt another session holds ends
  the pass once nothing else can be deleted; the incumbent asks again after a
  second.
- Once nothing expired is left, the next sweep is due half an hour after the pass
  that finished began. Until then a starting worker does not sweep.
- The incumbent logs each finished or incomplete sweep with its count and reason.
  The host reports the pass, and the worker logs its counts, or that it failed.

## Evidence and cutover

`../ebay-receipt-expiry-native-runner-parity.db.test.ts` runs the job against the
incumbent on two copies of the deployed Channels schema. It compares the receipts,
what was recorded about them and the row count of every table.

The target role needs SELECT, UPDATE and DELETE on
`channels_ebay_account_deletion_receipts`. UPDATE is for the row locks; no receipt
is changed. The completions are deleted by the foreign key, under their owner.

Before the job is turned on, count the receipts already expired on the target. If
they need more than one pass, let the incumbent finish them first.
