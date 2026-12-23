# Marketplace seller availability sweeps

The opt-in `native-postgres` feature runs one leased pass of either of two of
Marketplace's scheduled jobs, on the shared runner's `postgres::job`:

- `marketplace.seller-availability-restore-sweep` makes a seller's listings or
  offers available again at the instant the seller chose.
- `marketplace.seller-away-window-start-sweep` makes them unavailable when a
  scheduled away window starts.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A pass takes the lease `job:<name>` and claims the job's row in
`platform_scheduled_runners`, as the worker's own runner does, so while both
workers know the job only one of them runs it in each interval. It then reads
up to 100 due accounts with the incumbent's statements and handles each side or
window in a transaction of its own:

- The seller's whole stream, `marketplace.seller-listing-availability-<account>`,
  is read and folded as `evolveSellerListingAvailability` does, and the command
  is decided again from it. A seller who has come back, or cancelled or moved
  the instant since the row was read, gets no event.
- What is decided is appended at the version that was read, with the worker's
  system identity.

The decisions are `restore` and `start` in `src/lib.rs`.

## Differences from the incumbent

- A pass stops starting items once it has used half its 40 seconds. The rest
  are still due at the next interval.
- A stored time this port does not read as V8 does ends the pass rather than
  being guessed.

On both sides the first failure, which includes a stream that moves between the
read and the append, ends the pass and leaves `last_completed_at` as it was.
The accounts are read oldest first, so one that always fails holds back those
behind it.

## Evidence and cutover

`seller-availability-sweeps-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's own services on separate schemas of one
disposable database and compares the stored events, the stream heads and the
schedule rows.

Both sides put PostgreSQL's text of the away window's start into the event that
takes a seller's listings off sale (`disabledAt`), and that text follows the
session's `TimeZone`. Before cutover, confirm that the native role and the
incumbent's role have the same one. The event that puts them back carries the
worker's own clock as an ISO UTC instant (`enabledAt`).

The target role needs SELECT on
`marketplace_seller_listing_availability_pages`, SELECT and INSERT on
`event_store_events`, SELECT, INSERT and UPDATE on `event_store_streams` and
USAGE on the events' position sequence. The control role needs SELECT, INSERT
and UPDATE on `platform_scheduled_runners` beside the lease grants every group
needs.
