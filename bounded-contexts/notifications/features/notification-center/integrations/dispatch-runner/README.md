# Notification dispatch

The opt-in `native-postgres` feature runs the worker's
`<context>.notification-dispatcher` jobs. Each pass claims what one context's
`notification_outbox` has due, sends every delivery on its channel and records what
came of it. Email goes out through Amazon SES, or nowhere on a worker without a
provider. Web notifications are rows of Notifications' feed. SMS and RCS are recorded
as sent and go nowhere, as they do on a worker without Twilio.

The worker's native host runs the jobs `WORKER_NATIVE_JOBS` names. Staging names all ten,
production none (see [Projection operations](../../../../../../docs/runbooks/projection-operations.md)).
A worker that sends through Twilio or captures email locally keeps them on TypeScript.

The message, its channel and preferences are in `src/lib.rs`, the emails in
`src/template.rs` and the pass in `src/postgres.rs`. The transactions around a send are
the shared runner's `postgres::steps`; none is open while SES is asked. The caller
passes the check that asks Customer Feedback whether a follow-up may still be sent.

## Waitlist emails

Public Presence's outbox holds news and invitations to people on the waitlist, who can stop them at any time. After
everything else that may hold one back, and right before its request to SES, one statement asks whether the claim
still stands, what the address of its unsubscribe link chose and what our postal address is now
(`createWaitlistSendCheck` in Public Presence). It goes by the database's clock as it runs. An email whose claim is
gone is left alone, and so is one whose claim, or the policy with our postal address, ran out before the answer was there. One whose address stopped, that has no working link, or
for which no postal address is set is recorded as suppressed, for good. The last of these is logged.
Otherwise it goes out with the postal address of that moment, in one request: a failure waits for the outbox's next
attempt, which asks again. No other message is asked about.

## A pass

- It lasts at most 60 seconds. Batches of 10 are claimed in the first 15 seconds and
  no delivery starts after 30, which leaves an email its 20 seconds and time to record it.
  What is then left of a batch is given back without counting an attempt. If the database
  is so slow that the 60 seconds end after SES took an email and before it is recorded, the
  email is sent again once its claim runs out.
- A worker that dies after SES took an email and before it is recorded leaves that email to
  be sent again, once, when its claim runs out. The others it had claimed are sent once.
- A failure is recorded only while the attempt's own claim stands, so an answer that comes
  after another worker took the delivery over does not undo what that worker recorded. An
  email SES took is recorded in any case, which keeps the other worker from sending it if it
  has not begun.
- When the lease is lost, a delivery already sent is still recorded, and the rest of the
  batch is given back. When the end of a transaction on the job's own context is not
  confirmed, the pass ends at once and its claims run out after a minute.
- `due` counts the deliveries tried, `ran` those sent or suppressed and `acted` those
  sent. The others are listed as failed, by message type and with a short code.

## Differences from the incumbent

- A pass claims batches of 10 for 15 seconds. The incumbent claims 50 once.
- An email is tried again within an attempt only when SES could not be reached or
  answered 429 or 5xx, and a waitlist email never is, on either side. For others the incumbent asks three times after any error, on top of the AWS
  client's own retries, so an email whose reply was lost can go out several times. Here the
  outbox tries it again later, which can still send it twice.
- One request to SES has 10 seconds and one email 20. The incumbent sets no limit.
- `last_error` holds a code such as `ses-refused-429-TooManyRequestsException`,
  `feed-unavailable` or `no-recipient`, never the provider's own text.
- A message no dispatcher can read fails for good. The incumbent throws on it, and leaves
  the rest of its batch claimed.
- An email with no `to` fails without asking SES, even when it has a `cc`.
- An email whose data holds a list or an object fails instead of being sent, even when its
  template does not use that value.
- When Customer Feedback's delivery report cannot be recorded, only that delivery stays
  claimed, to be delivered again a minute later. The incumbent throws and leaves the rest
  of the batch claimed as well.
- The incumbent logs every email it tries. Here the pass reports its counts, and lists what
  failed.

## Evidence and cutover

`notification-dispatch-native-runner-parity.db.test.ts`, in
`bounded-contexts/notifications/support/runtime-support/`, runs the jobs of Ordering and
Notifications against the incumbent over two copies of the deployed schemas, with one
stand-in for SES. It compares every email's request, the outbox, the feed, the delivery
reports with their wakes, the row counts and the schedule, and covers claims, retries,
suppressions, refusals, a lost lease, slow replies and handback. It also kills a worker of
each runtime once SES has taken an email, and lets SES answer after the claim ran out, with
each runtime taking over. `native-waitlist-email-dispatch-parity.db.test.ts`, in
`deployables/platform-worker/__tests__/`, does the same for Public Presence's job and the
last check of waitlist emails.

Each job binds its own context, Notifications, Customer Feedback and the control plane.
Their roles need:

- its own context: SELECT and UPDATE on `notification_outbox`; Public Presence's also SELECT on
  `public_presence_waitlist_email_choices` and `platform_policy_documents`;
- Notifications: SELECT on `notification_preferences`; SELECT and INSERT on
  `web_notifications` and `event_store_events`; SELECT, INSERT and UPDATE on
  `event_store_streams`; and USAGE on the sequences of the feed and the events;
- Customer Feedback: SELECT on `event_store_events` and
  `customer_feedback_feedback_cases`.

Before a job is turned on, confirm that the worker's pods reach SES directly, since no
proxy is used, and that its outbox holds no message this job cannot read.
