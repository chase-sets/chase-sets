# Marketplace review opportunity publication

The opt-in `native-postgres` feature runs one leased pass of either of two of
Marketplace's scheduled jobs, on the shared runner's `postgres::job`:

- `marketplace.review-opportunity-publication` appends
  `marketplace.review-opportunity.changed.v1` for each order whose review
  opportunities changed: which party may still review the other, until when, and
  whether that is held.
- `marketplace.review-opportunity-backfill` marks every known order as changed,
  a page at a time, once the projections those facts are read from have been
  rebuilt.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A pass takes the lease `job:<name>` and claims the job's row in
`platform_scheduled_runners`, as the worker's own runner does, so while both
workers know the job only one of them runs it in each interval.

**The proof.** Both jobs act only while the eight source projections are active
at their revision, recovered and without a blocked stream, no reaction is behind
the support projection, and the two local projections have read Marketplace's
last review fact. Otherwise a pass does nothing and the work waits.

**The publication** publishes up to 100 orders a pass, each in a repeatable-read
transaction of its own. It locks the three source tables, reads the proof, takes
the next changed order (skipping one another worker holds), folds its snapshot
into the fact, appends it at the version last published and acknowledges the
generation it read. An order that changes meanwhile is left for the next turn.

**The backfill** marks one page of 100 orders a pass and keeps its place in
`marketplace_review_opportunity_backfill`, which starts over when the source
generation changes.

## Differences from the incumbent

- The publication counts the changed orders before it reads the proof, so an
  idle pass does not search the event store for the last review fact. The
  backfill likewise asks first whether it has finished for the generation.
- Each turn reads the proof again, and a turn that publishes nothing (the order
  was taken, or it moved) does not end the pass. The incumbent stops at the
  first such turn. What remains is still due a second later on both sides.
- Each statement may run for 5 seconds; the incumbent sets no limit. While a
  source projection's reset holds one of the three tables, a pass that has work
  fails after that time instead of waiting, and the next second tries again.
- The incumbent takes any serialization failure as "moved, try later". Here only
  the read that picks an order does. The later writes cannot raise one while this
  job is the only writer of an order's opportunity stream, which it is.
- The publication reports the turns it took and the backfill one page, where the
  incumbent reports the facts published and the orders in the page.
- A pass stops starting orders once it has used half its 40 seconds.
- A snapshot the fact's own guard, `isReviewOpportunityChangedV1`, would refuse
  fails the pass, as it does in the incumbent. A stored time this port does not
  read as V8 does fails it too, rather than being guessed.

On both sides the first failure ends the pass and leaves `last_completed_at` as
it was, and orders are taken in order of their id, so an order that always fails
holds back those after it.

## Evidence and cutover

`review-opportunity-publication-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's own runners on separate schemas of one disposable
database and compares the stored facts, the acknowledgements, the stream heads,
the backfill's place, the wakes and the schedule rows.

The publication is due every second, and each pass opens a target and a control
session and holds the host's fleet-wide admission while it runs. The worker
therefore asks its own pool first whether an order waits, so an idle second takes
neither. While the proof fails, orders wait and every second takes a pass: before
selecting the job, measure how long that holds the admission against the
projections that wait for it. Time the head query (`HEAD` in
`src/postgres.rs`) against the 5 second statement limit on a copy the size of
the deployed event store.

The target role needs SELECT on `event_subscription_checkpoints`,
`event_projection_recovery_markers`, `event_projection_group_generations`,
`event_projection_group_revisions`, `event_projection_blocked_streams`,
`marketplace_review_order_sources`, `marketplace_review_eligibility_pages` and
`marketplace_review_pages`, SELECT, INSERT and UPDATE on
`marketplace_review_opportunity_work`, `marketplace_review_opportunity_backfill`
and `event_store_streams`, SELECT and INSERT on `event_store_events`, and USAGE
on the sequence of the events' position. The control role needs SELECT, INSERT
and UPDATE on `platform_scheduled_runners` beside the lease grants every group
needs.
