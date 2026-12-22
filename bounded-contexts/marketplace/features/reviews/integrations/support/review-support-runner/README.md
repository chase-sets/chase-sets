# Marketplace review support reactions runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of either of Marketplace's two
reactions to Platform Operations' support requests, on the shared runner's
`run_fenced`, `recover_fenced` and `retry_fenced`:

- `marketplace-review-hold-reaction`, the host's `hold-reaction`
- `marketplace-review-scoring-reaction`, the host's `scoring-reaction`

Both are revision 1. Each has its own group lease,
`projection-group:marketplace.<projection>`, and checkpoint,
`<projection>:platform-operations:v1`. They are separate groups that cut over
separately; they share a crate because they read the same three facts.

Neither writes a table. Each appends one event to a stream of its own per
order, `marketplace.review-hold-<order>` or `marketplace.review-scoring-<order>`,
from which `marketplace-review-hold-projection` and the review pages follow. A
missed or doubled event is their only way to be wrong.

A support request opened, resolved or cancelled becomes the incumbent's command
(`review-hold-reaction.ts`, `review-scoring-reaction.ts`). A fact without its
time dispatches nothing.

- The order's whole stream is read, folded and decided as `decideReviewHold` or
  `decideReviewScoring` does. A hold ignores a lifecycle time its stream has
  reached, and scoring a support stream version it has scored, so a replayed
  fact appends nothing.
- The event is appended at the version that was read, with the fact's tenant,
  audit and trace, on the group's own target transaction. The event, the stream
  head, the ledger row that records the event's position and the checkpoint
  commit together or not at all.
- What a command throws quarantines the request's stream on both sides: an
  order id that is not text or is blank, a time `Date.parse` rejects, a stored
  event that is not an object and, for the hold alone, a request id that is not
  text or is blank and directions without an `includes`.

The plan is `command` and `decide` in `src/lib.rs`; the read and the append are
the shared runner's `postgres::append`.

## Differences from the incumbent

- A stream that moves between the read and the append is transient: the page
  rolls back, nothing is quarantined, and the same pass applies the fact again.
  The incumbent tries the command three times, then quarantines the request and
  waits for an operator.
- A time outside the ISO forms, or not text, stalls the group. JavaScript may
  read it as a time. So does a scoring fact whose request id is not text, and an
  event on the order's stream in a shape neither command writes.
- Several requests on one order are listed in `localeCompare` order, which this
  port has for ASCII letters, digits, `_` and `-`. An order with more than one
  request to list stalls the group on an id with any other character. Support
  mints its ids from those characters.
- The commit notification for the wake relay is sent only when the worker says
  its own Marketplace event store would send one. The host takes that decision
  beside each group's socket as `NATIVE_HOST_HOLD_REACTION_WAKES` and
  `NATIVE_HOST_SCORING_REACTION_WAKES`. It is not attested: it changes when a
  consumer hears of an event, never what is stored.
- The append supports no configuration grant or request terminal, and closes an
  owner predicate only for a listing. Marketplace's event store enrols none of
  them for these commands.

## Evidence and cutover

`review-support-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runners and review services on separate
schemas of one disposable database. It compares every column of the target's
events except the ids and times each appender makes for itself, the stream
heads, the row count of every Marketplace table, the ledger with its output
positions, the checkpoints and the quarantine through:

- a hold placed, extended, reduced and released by three requests with one
  direction, the other and both, and openings and endings out of order
- each responsibility, recognized or not, for the buyer's and the seller's review
- padded ids, a traced fact, and facts that dispatch nothing
- the commit notifications, and handback in both directions
- lost recovery markers and an operator's rebuild, which append nothing again
- a time this port does not evaluate, which stalls until it is corrected
- each of the commands' rejections, a retry that is still blocked and one that
  appends once its fact names an order, with the fact it had deferred

A stream that moves under the command, and a ledger write that fails after the
append, are the shared runner's own paths. Ordering's
`support-cancellation-native-runner-parity.db.test.ts` proves both.

A census into an empty target replays every fact into empty streams. It shows
whether each stored fact is one this port evaluates, not what the target's own
streams would decide. Before cutover, run it and confirm that neither group has
a blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.
