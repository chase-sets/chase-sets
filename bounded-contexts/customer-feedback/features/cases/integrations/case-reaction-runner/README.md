# Customer Feedback case reactions runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of either of Customer Feedback's two
case reactions, on the shared runner's `run_fenced`, `recover_fenced` and
`retry_fenced`:

- `customer-feedback-feedback-case-opening`, the host's `case-opening`, which
  reads Customer Feedback's own events
- `customer-feedback-notification-delivery-recording`, the host's
  `case-delivery`, which reads Notifications

Both are revision 1. Each has its own group lease,
`projection-group:customer-feedback.<projection>`, and checkpoint,
`<projection>:<source>:v1`. They are separate groups that cut over separately;
they share a crate because both decide over the feedback case.

Neither writes a table. Their events are their whole output, so a missed or
doubled event is their only way to be wrong.

- A submitted response scored 3 or lower opens a case on the stream its
  invitation names, and one scored 2 or lower also asks for attention. A
  response whose case is open changes nothing.
- A redacted response protects its case: the case's stream is read, not its
  page. A response without a case, or with one already protected, changes
  nothing.
- A reported follow-up or attention delivery is recorded on its case, which is
  found by id on the case page. A repeated outcome, or one that would take back
  a sending, changes nothing.
- A reported digest delivery is one event on a stream named by the report's
  event id, dated when the delivery was reported.

Each command reads the case's whole stream, folds it as `evolveFeedbackCase`
does and decides as `decideFeedbackCase` does. The events are appended at the
version that was read, with the fact's tenant, audit and trace, on the group's
own target transaction. The events, the stream head, the ledger row that records
their positions and the checkpoint commit together or not at all.

What a command throws quarantines the fact's stream on both sides, such as an
invitation id that is not text, a blank idempotency key, affirmative consent
whose time is null, a case the page does not have, a follow-up nobody requested
and a sending without consent. Affirmative consent with no time at all opens a
case that records none, on both sides.

The plan is `response`, `report`, `fold` and `record` in `src/lib.rs`; the read
and the append are the shared runner's `postgres::append`.

`Delivery::allowed`, and `postgres::deliverable` with the case read, are the check
that Notifications' dispatcher makes before it sends a case's follow-up
(`createFeedbackNotificationDeliveryGuard`). Neither reaction uses it.

## Differences from the incumbent

- A stream that moves between the read and the append is transient: the page
  rolls back, nothing is quarantined, and the same pass applies the fact again.
  The incumbent opens a case again up to five times and lets a digest go, whose
  stream already holds its outcome. It quarantines the stream for anything else
  and waits for an operator.
- A time outside the ISO forms, or not text, stalls the group. JavaScript, or
  PostgreSQL for a digest, may read it as a time. So does a rating that is not a number, two lists or objects
  where a delivery is compared, and a case event in a shape no command writes.
- A digest reported at a time PostgreSQL cannot store stalls both sides, since
  the incumbent's store reports a refused insert as retryable. This port stalls
  before the insert.
- A ledger row lists the positions of every event its fact appended. The
  incumbent's row leaves out an opened case and a digest outcome, which it
  appends past the command handler that reports them. Only a read that waits for
  a reaction's events uses the list, and no context's route waits for either of these.
- The commit notification for the wake relay is sent only when the worker says
  its own Customer Feedback event store would send one, which the wake registry
  does not enable today. The host takes that decision beside each group's socket as `NATIVE_HOST_CASE_OPENING_WAKES` and
  `NATIVE_HOST_CASE_DELIVERY_WAKES`. It is not attested: it changes when a
  consumer hears of an event, never what is stored.

## Evidence and cutover

`case-reaction-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's own subscription runners and case services on separate schemas
of one disposable database. It compares every column of the target's events
except the event ids and times each appender makes for itself, the stream heads,
the row count of every Customer Feedback table, the ledger with its output
positions but for those the incumbent leaves out, the checkpoints and the quarantine. Each side mints its own case ids,
so those are compared by the order of their first use. It covers:

- each score, repeated submissions, consent in full and in part, a traced fact
  and redactions before and after a case opens
- follow-up, attention and digest outcomes, repeated, taken back and without
  the ids their purpose needs
- the commit notifications, and handback in both directions
- lost recovery markers and an operator's rebuild. Both append on both sides: a
  redaction that came before its case opened now protects the case, and a
  follow-up or attention sent under more than one delivery reference records each
  sending again, because a repeat is judged against the latest one alone.
- a time this port does not evaluate, which stalls until it is corrected
- the commands' rejections, retries that are still blocked, and retries that
  append once the fact is corrected or the case page has caught up

A stream that moves under the command, and a ledger write that fails after the
append, are the shared runner's own paths. Ordering's
`support-cancellation-native-runner-parity.db.test.ts` proves both.

A census into an empty target replays every fact into empty streams. It shows
whether each stored fact is one this port evaluates, not what the target's own
streams would decide, and every follow-up and attention report is refused there
because the case page is empty. Before cutover, run it for `case-opening` and
confirm that neither group has a blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs. `case-delivery` also needs SELECT on
`customer_feedback_feedback_cases`.
