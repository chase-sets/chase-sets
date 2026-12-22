# Ordering support cancellation reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`ordering-support-cancellation` reaction group (Platform Operations into
Ordering, revision 1, order 65) under the group lease
`projection-group:ordering.ordering-support-cancellation` and the checkpoint
`ordering-support-cancellation:platform-operations:v1`, on the shared runner's
`run_fenced`, `recover_fenced` and `retry_fenced`.

It is the first native group that appends events. It writes no table of its
own: the Inventory hold releases and the cancellation refund follow from the
`ordering.order.cancelled` event it appends, so a missed or doubled event is
its only way to be wrong.

A resolved support request whose resolution is `cancel-order` becomes the
incumbent's `CancelOrder` command (`support-cancellation-reaction.ts`):

- The order's whole stream is read, folded and decided as
  `evolveOrderingOrder` and `decideOrderingOrder` do. An order already
  cancelled appends nothing, so a replayed resolution is harmless.
- The event is appended at the version that was read, with the resolution's
  tenant, audit and trace, on the group's own target transaction. The event,
  the stream head, the ledger row that records the event's position and the
  checkpoint commit together or not at all.
- What the command throws quarantines the request's stream on both sides: an
  order with no events, a blank or absent `resolvedAt`, no resolution, an
  email that is not text, or a stored order event the aggregate does not know.
- Any other resolution, and any other event type, passes by.

The plan is `command` and `decide` in `src/lib.rs`; the read and the append are
the shared runner's `postgres::append`.

## Differences from the incumbent

- An order's stream that moves between the read and the append is transient:
  the page rolls back, nothing is quarantined, and the same pass applies the
  resolution again on its own, reading the moved stream. If it moves again the
  pass ends with a database error and the next pass retries. The incumbent
  quarantines the request on that race and waits for an operator.
- An `orderId` that is an array or object stalls the group rather than name a
  stream the incumbent might not. No source writes one.
- The commit notification for the wake relay is sent only when the worker says
  its own Ordering event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_SUPPORT_CANCEL_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.
- The append supports no configuration grant or request terminal, and closes an
  owner predicate only for a Marketplace listing. Ordering's event store enrols
  none of them for this command.

## Evidence and cutover

`support-cancellation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and command handler on separate
schemas of one disposable database. It compares every column of the target's
events except the ids and times each appender makes for itself, the stream
heads, the row count of every Ordering table, the ledger with its output
positions, the checkpoints and the quarantine through:

- an order in each status that can be cancelled, one already cancelled, and
  reservation requests confirmed, rejected, released and held again
- a traced and an untraced resolution, and the commit notifications each sends
- handback in both directions
- a lost recovery marker and an operator's rebuild, which append nothing again
- a stream that moves under the command, and a ledger write that fails after
  the append and rolls it back
- each of the command's rejections, a retry that is still blocked and one that
  appends once its order exists

A census into an empty target proves nothing here, because the order streams
the command reads are missing there. Before cutover, count the stored
`cancel-order` resolutions whose `orderId` is not text, and confirm the group
has no blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.
