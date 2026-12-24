# Notification dispatch

The opt-in `native-postgres` feature runs the worker's
`<context>.notification-dispatcher` jobs. Each pass claims what one context's
`notification_outbox` has due, sends every delivery on its channel and records what
came of it. Email goes out through Amazon SES, or nowhere on a worker without a
provider. Web notifications are rows of Notifications' feed. SMS and RCS are recorded
as sent and go nowhere, as they do on a worker without Twilio.

This crate selects nothing, and no host runs it yet. A worker that sends through
Twilio or captures email locally must keep these jobs on TypeScript.

The message, its channel and preferences are in `src/lib.rs`, the emails in
`src/template.rs` and the pass in `src/postgres.rs`. The transactions around a send are
the shared runner's `postgres::steps`; none is open while SES is asked. The caller
passes the check that asks Customer Feedback whether a follow-up may still be sent.

## A pass

- It lasts at most 60 seconds. Batches of 10 are claimed in the first 15 seconds and
  no delivery starts after 30, so that one that takes its longest is still recorded. What
  is then left of a batch is given back without counting an attempt.
- When the lease is lost, a delivery already sent is still recorded, and the rest of the
  batch is given back. When the end of a transaction on the job's own context is not
  confirmed, the pass ends at once and its claims run out after a minute.
- `due` counts the deliveries tried, `ran` those sent or suppressed and `acted` those
  sent. The others are listed as failed, by message type and with a short code.

## Differences from the incumbent

- An email is tried again within an attempt only when SES could not be reached or
  answered 429 or 5xx. The incumbent asks up to three times after any error, so an email
  whose reply was lost can go out three times. Here the outbox tries it again later, which
  can still send it twice.
- One request to SES has 10 seconds and one email 20. The incumbent sets no limit.
- `last_error` holds a code such as `ses-refused-429-TooManyRequestsException`,
  `feed-unavailable` or `no-recipient`, never the provider's own text.
- A message no dispatcher can read fails for good. The incumbent throws on it, and leaves
  the rest of its batch claimed.
- An email for nobody fails without asking SES.
- An email whose data the plain template cannot write, such as a list, fails instead of
  being sent.
- When Customer Feedback's delivery report cannot be recorded, only that delivery stays
  claimed, to be delivered again a minute later. The incumbent throws and leaves the rest
  of the batch claimed as well.
- An account's preferences are read once in a batch.

## Evidence and cutover

`notification-dispatch-native-runner-parity.db.test.ts`, in
`bounded-contexts/notifications/support/runtime-support/`, runs the jobs of Ordering and
Notifications against the incumbent over two copies of the deployed schemas, with one
stand-in for SES. It compares every email's request, the outbox, the feed, the delivery
reports with their wakes, the row counts and the schedule, and covers claims, retries,
suppressions, refusals, a lost lease, slow replies and handback.

Each job binds its own context, Notifications, Customer Feedback and the control plane.
Their roles need:

- its own context: SELECT and UPDATE on `notification_outbox`;
- Notifications: SELECT on `notification_preferences`; SELECT and INSERT on
  `web_notifications` and `event_store_events`; SELECT, INSERT and UPDATE on
  `event_store_streams`; and USAGE on the sequences of the feed and the events;
- Customer Feedback: SELECT on `event_store_events` and
  `customer_feedback_feedback_cases`.

Before a job is turned on, confirm that the worker's pods reach SES directly, since no
proxy is used, and that its outbox holds no message this job cannot read.
