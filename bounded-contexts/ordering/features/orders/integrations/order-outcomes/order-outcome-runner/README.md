# Ordering order outcome reactions runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of either of the two reactions that
move an order along, on the shared runner's `run_fenced`, `recover_fenced` and
`retry_fenced`:

- `ordering-inventory-reservation-outcomes`, the host's `reserve-outcome`,
  which reads what Inventory decided about an order's reservation requests
- `ordering-payment-capture`, the host's `payment-capture`, which reads what
  became of its payment

Both are revision 1. Each has its own group lease,
`projection-group:ordering.<projection>`, and checkpoint,
`<projection>:<source>:v1`. They are separate groups that cut over separately;
they share a crate because both decide over the order.

- A confirmed reservation is recorded on its order. The last one to be
  confirmed also starts the order's wait for payment, with its deadline.
- A rejected reservation is recorded and cancels the order.
- A released reservation is recorded, on a cancelled order too.
- A started payment gives each of its orders that awaits one a deadline: the
  order's own for its payment method, or ten minutes from the payment's start
  when that is later. That never reaches past six days from when the order began
  to wait. An order whose page does not say yet since when it waits is asked
  itself, from its own stream.
- A captured payment is stored, and each of its orders that is not cancelled is
  marked ready for fulfillment, one after another.
- A failed or cancelled payment gives its orders the short deadline that
  follows a terminal failure.

An outcome an order already recorded appends nothing. Each command reads the
order's whole stream, folds it as `evolveOrderingOrder` does and decides as
`decideOrderingOrder` does. Its events are appended at the version that was
read, with the fact's tenant, audit and trace, on the group's own target
transaction. The rows, the events, the stream heads, the ledger row that records
their positions and the checkpoint commit together or not at all.

What the incumbent throws quarantines the fact's stream on both sides, such as
an order nobody placed, a confirmation that names another hold, a rejection of
confirmed stock, a release of stock never confirmed, a blank reason, a payment
whose failure has no time and a value a column refuses. One order that cannot
become ready takes the whole capture back: the stored row and the events of the
payment's other orders roll back with it.

The plan is `outcome`, `ready` and `payment` in `src/lib.rs`. The order is the
support cancellation runner's `order` module; the read and the append are the
shared runner's `postgres::append`.

## Differences from the incumbent

- An order's stream that moves between the read and the append is transient:
  the page rolls back, nothing is quarantined, and the same pass applies the
  fact again on its own, reading the moved stream. If it moves again the pass
  ends with a database error and the next pass retries. The incumbent
  quarantines the fact on that race and waits for an operator.
- A database error while a captured payment's orders are marked ready is retried
  when it is transient, as it is everywhere else. The incumbent reports one
  failure for the whole capture, which hides what caused it, so it quarantines
  the payment even when the cause was a lost connection.
- A list or object where text is stored, order ids that are not a list of texts,
  a stored time since when an order waits that is not text, and a time outside the
  ISO forms stall the group. JavaScript may read each as
  something else.
- The commit notification for the wake relay is sent only when the worker says
  its own Ordering event store would send one. The host takes that decision
  beside each group's socket as `NATIVE_HOST_RESERVE_OUTCOME_WAKES` and
  `NATIVE_HOST_PAYMENT_CAPTURE_WAKES`. It is not attested: it changes when a
  consumer hears of an event, never what is stored.

## Evidence and cutover

`order-outcome-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's own subscription runners and command handler on separate schemas
of one disposable database. It compares every column of the target's events
except the ids and times each appender makes for itself, the stream heads, both
tables, the row count of every other Ordering table, the ledger with its output
positions, the checkpoints and the quarantine through:

- each outcome told once and again, for orders with one request and with two,
  and a cancelled order whose stock is released
- a payment started, failed, cancelled and captured, one that covers two orders,
  and one whose order was cancelled before it was captured
- a traced fact, the commit notifications, and handback in both directions
- lost recovery markers and an operator's rebuild, which append nothing again
- a stream that moves under the second order of a payment, and a ledger write
  that fails after the appends: both take the first order's events back too
- a value this port does not evaluate, and a fact that is no object
- a card payment started over page times with microseconds, for one order whose
  own deadline is the same as ten minutes from the start and one whose is a
  millisecond earlier
- a card payment started after its order's own deadline, one started after a bank
  payment failed, two started about six days or more after an order began to
  wait, and one without a start whose order awaits no payment
- a confirmation told after its release, and a payment that names one order twice
- each of the refusals, retries that are still blocked, and retries that append
  once the order is placed or awaits payment

A replay keeps both tables' rows and writes each again. The deadline of an
order whose payment failed and then started again is the started one's, because
a started payment clears the failure. A deadline an operator's repair changed is
back. The incumbent does the same.

A census into an empty target replays every fact into empty streams. It shows
whether each stored fact is one this port evaluates, not what the target's own
orders would decide: every reservation outcome and every capture that names an
order is refused there, and so blocks its stream. Before cutover, run it for both
groups and confirm that neither stalls. Then confirm on the deployment itself
that the incumbent's two groups have no blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs. `payment-capture` also needs SELECT on
`ordering_order_pages`, and SELECT, INSERT and UPDATE on
`ordering_payment_capture_inputs` and `ordering_payment_deadline_inputs`.
