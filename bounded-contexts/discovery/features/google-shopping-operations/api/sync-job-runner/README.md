# Scheduled Google Shopping jobs

The opt-in `native-postgres` feature runs two of the worker's scheduled jobs. Neither
reaches Google: each queues at most one job for the worker's Google Shopping lanes, which
do.

- `discovery.google-shopping-maintenance` queues an incremental sync of the listings
  Google still has and should not, then of those it will soon forget.
- `discovery.google-shopping-diagnostics` queues a diagnostics refresh when there is any
  row Google was sent and still has.

This crate selects nothing. A host runs a job by naming it, and gives both their settings
with `keep` before the first pass. The worker's native host does both when
`WORKER_NATIVE_JOBS` lists a job, which is empty by default. The mode is part of what a
job is queued with, so a host in dry-run mode queues dry runs only.

The crate also holds what a lane decides about one feed row: what to ask Google, what the
row then keeps and what the job counts (`rows`, `issues` and `progress`). No lane runs
natively yet, so only the crate's tests use these.

## Differences from the incumbent

- When another worker takes the lease, or the process dies, before the job is stored,
  nothing is queued and the next interval does it. The incumbent goes on without the
  lease, so two workers can queue the same work.
- A statement waits ten seconds for a lock and then the pass fails. The incumbent waits
  without end.
- A refresh window of more than 36,525 days counts as that many. The incumbent fails when
  the window begins before the year 0.

As with the incumbent, no job looks whether an earlier one still waits. If the lanes are
off, each interval queues another.

A pass counts the job it queued. A failure is a refused statement or a lost lease, without
a listing or what the database wrote.

## Evidence and cutover

`../sync-job-native-runner-parity.db.test.ts` runs both jobs against the incumbent over
two copies of the deployed Discovery schema. It compares every column of the queued jobs
and their events, the notifications, the feed rows, the row count of every table and the
schedule. It covers which rows are due and in which order, limits, windows, refused reads
and writes, a lost lease, a crash, a held lock, two passes at once and a handover in both
directions, and the incumbent's lanes finish what the native jobs queued.

The host binds Discovery and the control plane. The target role needs:

- SELECT on `discovery_google_shopping_feed_rows`
- SELECT and INSERT on `discovery_google_shopping_sync_jobs`
- INSERT on `discovery_google_shopping_sync_job_events`

The worker schedules these jobs only while `GOOGLE_MERCHANT_SYNC_ENABLED` is on and the
job's own interval is set, and it hands them over on the same conditions. With the sync
off a listed job is refused with the reason `google-shopping`; without an interval it runs
in neither runtime. The mode is live only when `GOOGLE_MERCHANT_DRY_RUN` is `false`.
