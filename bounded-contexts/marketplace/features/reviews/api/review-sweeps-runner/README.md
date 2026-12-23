# Marketplace review sweeps

The opt-in `native-postgres` feature runs one leased pass of either of two of
Marketplace's scheduled jobs, on the shared runner's `postgres::job`:

- `marketplace.review-window-sweep` makes reviews visible once both parties to
  an order have written theirs, or once a review's window has passed.
- `marketplace.review-opportunity-reminder-sweep` reminds a party who was
  invited to review an order seven days ago and has not.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A pass takes the lease `job:<name>` and claims the job's row in
`platform_scheduled_runners`, as the worker's own runner does, so while both
workers know the job only one of them runs it in each interval. It then reads
what is due with the incumbent's statements and handles each item in a
transaction of its own.

**The window sweep** reads up to 100 pairs and up to 100 reviews past their
window. For each it folds the order's review hold from its own stream: a pair
waits while either direction is held, a single review while its own is. It then
folds each review's stream with the moderation runner's `fold` and decides
`RevealReview` again (`reveal` in `src/lib.rs`), so a review withdrawn or
revealed since the row was read gets no event. The event is appended at the
version that was read, with the worker's system identity.

**The reminder sweep** reads up to 100 parties, longest waiting first. It files
the notification through the source runner's `invite`, which the invitation
itself uses, and marks the party as reminded.

## Differences from the incumbent

- A pair's two reviews commit together. The incumbent commits them one after
  the other, so a failure between them shows one party's review before the
  other's.
- A reminder and its mark commit together. The incumbent files the reminder
  first and marks it afterwards. Filing the same reminder again changes
  nothing on either side.
- A pass stops starting items once it has used half its 40 seconds. The rest
  are still due at the next interval.
- A stored fact or time this port does not read as V8 does ends the pass
  rather than being guessed.

On both sides the first failure, which includes a stream that moves between the
read and the append, ends the pass and leaves `last_completed_at` as it was. An
item that always fails holds back those behind it, and in the window sweep a
pair that fails holds back every review past its window.

## Evidence and cutover

`review-sweeps-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's own services on separate schemas of one disposable database and
compares the stored events, the stream heads, the filed notifications, the
marks and the schedule rows.

A reminder's idempotency key contains PostgreSQL's text of when the order
became reviewable, and that text follows the session's `TimeZone`. Before
cutover, confirm that the native role and the incumbent's role have the same
one, or a reminder whose mark was lost would be sent twice.

The target role needs SELECT on `marketplace_review_pages`,
`marketplace_review_account_sources` and `marketplace_review_order_sources`,
SELECT and UPDATE on `marketplace_review_eligibility_pages`, SELECT, INSERT and
UPDATE on `marketplace_review_opportunity_work` and `notification_outbox`,
SELECT and INSERT on `event_store_events`, SELECT, INSERT and UPDATE on
`event_store_streams`, and USAGE on the sequences of the outbox and of the
events' position. The control role needs SELECT, INSERT and UPDATE on
`platform_scheduled_runners` beside the lease grants every group needs.
