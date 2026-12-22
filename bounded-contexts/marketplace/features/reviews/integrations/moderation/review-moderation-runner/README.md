# Marketplace review moderation reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`marketplace-review-moderation-reaction`, the host's `moderate-review`, on the
shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`. It is
revision 1, under the lease
`projection-group:marketplace.marketplace-review-moderation-reaction` and the
checkpoint `marketplace-review-moderation-reaction:platform-operations:v1`.

It writes no table. An operator's recorded action on a reported review appends
one event to that review's stream, `marketplace.review-<review>`, from which the
review pages follow. A missed or doubled event is its only way to be wrong.

- The action is read by Platform Operations' closed reader,
  `chase-sets-reported-content-facts`, then becomes the incumbent's command
  (`moderation-reaction.ts`): withdraw the review, redact its feedback or
  withdraw its reply. Every other target and action dispatches nothing.
- The review's whole stream is read, folded and decided as `evolveReview` and
  `decideReview` do. What is already withdrawn or redacted decides nothing, so
  a repeated action appends nothing.
- The event carries the time it was decided, as the incumbent's does, and is
  appended at the version that was read, with the fact's tenant, audit and
  trace, on the group's own target transaction. The event, the stream head, the
  ledger row that records the event's position and the checkpoint commit
  together or not at all.
- What the reader, the fold or the decision throws quarantines the reported
  content's stream on both sides: a record outside the closed contract, an
  action on a review that does not exist, a reply that does not, feedback on a
  withdrawn review, a note over 1000 UTF-16 units, or a stored review event the
  aggregate refuses.

The plan is `command` and `decide` in `src/lib.rs`; the read and the append are
the shared runner's `postgres::append`.

## A replay can quarantine what first applied

`decideReview` refuses to redact a withdrawn review's feedback, whether or not
any is left. A review redacted and later withdrawn therefore refuses its
redaction when a rebuild replays both. The incumbent does the same, and nothing
is lost, but the group cannot complete a rebuild while that stream is blocked.
Check for such reviews before an operator's rebuild.

## Differences from the incumbent

- A stream that moves between the read and the append is transient: the page
  rolls back, nothing is quarantined, and the same pass applies the action
  again. The incumbent tries the command three times, then quarantines it and
  waits for an operator.
- An action recorded before the year 1000 stalls the group. No producer writes
  one.
- The commit notification for the wake relay is sent only when the worker says
  its own Marketplace event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_MODERATE_REVIEW_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.
- The append supports no configuration grant or request terminal, and closes an
  owner predicate only for a listing. Marketplace's event store enrols none of
  them for these commands.

## Evidence and cutover

`review-moderation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and review services on separate
schemas of one disposable database. It compares every column of the target's
events except the ids and times each appender makes for itself, the stream
heads, the row count of every Marketplace table, the ledger with its output
positions, the checkpoint and the quarantine through:

- each action, its repeat, an action without an operator, a padded note and a
  traced fact
- reviews with no feedback, withdrawn by their author, stored before the reveal
  window, stored without their id, and holding a published CSAT fact
- other targets, other actions and another type
- the commit notifications, and handback in both directions
- a lost recovery marker and an operator's rebuild, which append nothing again
- a time this port does not evaluate, which stalls until it is corrected
- each of the refusals above, a retry that is still blocked, and retries that
  append once the review arrives or the record is corrected
- the replay that quarantines a redaction it first applied

A stream that moves under the command, and a ledger write that fails after the
append, are the shared runner's own paths. Ordering's
`support-cancellation-native-runner-parity.db.test.ts` proves both.

A census into an empty target has none of Marketplace's reviews, so it reports
every review action as blocked. It shows only that the reader takes each stored
record: a stall, or a refusal of a record for another target, is a real
finding. Before cutover, confirm that the incumbent's group has no blocked
stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.
