# Ordering order page runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of two of Ordering's projection
groups on the shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`.
Both are revision 1 and replay-only, and each has its own lease and checkpoint.

| Host name     | Projection                                 | Source      | Writes                                        |
| ------------- | ------------------------------------------ | ----------- | --------------------------------------------- |
| `order-page`  | `ordering-order-projection`                | Ordering    | the order, line and hold pages                |
| `ship-cancel` | `ordering-fulfillment-cancellation-inputs` | Fulfillment | what a cancellation needs to know of shipping |

Each stored fact becomes the statements of `read-model/projection.ts` or
`integrations/fulfillment/fulfillment-projection.ts`, byte for byte, with the
values node-postgres binds.

A cancelled order and a dispatched shipment also end an Open Order. The handler
releases the order's claim, locks the seller's capacity row, counts the claims
still open and appends `ordering.seller-capacity.reached` or `.cleared` when the
seller has crossed the cap, as `reconcileAndSignalSellerCapacity` does. Both
groups are therefore projections that signal (`Projection::SIGNALS`): the event
commits with the page, the claim, the ledger row and the checkpoint, and the
ledger row records no output position, as the incumbent's does not.

The plan is `plan` and `signal` in `src/lib.rs`; the claim, the lock, the count
and the append are in `src/postgres.rs`.

## Differences from the incumbent

- A seller's signal stream that moves between the read and the append is
  transient: the page rolls back, nothing is quarantined, and the same pass
  applies the fact again over the moved stream. The incumbent quarantines the
  order or shipment on that race and waits for an operator.
- A display reference that another order holds quarantines on both sides. The
  incumbent's retry with a longer suffix runs in a transaction PostgreSQL has
  already aborted, so it never succeeds, and this port does not attempt it.
- A payload that is not an object, or a text member that is an array or object,
  stalls the group rather than store what node-postgres would render. No source
  writes one.
- The commit notification for the wake relay is sent only when the worker says
  its own Ordering event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_ORDER_PAGE_WAKES` and
  `NATIVE_HOST_SHIP_CANCEL_WAKES`. It is not attested: it changes when a consumer
  hears of an event, never what is stored.

## Evidence and cutover

`order-page-native-runner-parity.db.test.ts` runs the example binary against the
incumbent's own subscription runners on separate schemas of one disposable
database. It compares the pages, claims and capacity rows, the target's events
and stream heads, the row count of every Ordering table, the ledger, the
checkpoints and the quarantine of both groups through:

- an order with every optional member, one with none, one created again over its
  lines and holds, and one whose empty and zero members stand
- cancellations and dispatches that end an Open Order: a seller who leaves
  capacity, one found at it only then, one with no cap, and orders with no
  claim, a released claim or no page
- a traced and an untraced signal, and the commit notifications each sends
- handback in both directions for each group
- a lost recovery marker and an operator's rebuild, which signal nothing again
- a stream that moves under the signal, and a ledger write that fails after the
  append and rolls all of it back
- each refusal, a retry that is still blocked and ones that settle and signal

A census into an empty target rebuilds the pages but proves nothing about the
signal: the claims belong to the checkout command, not to either projection, so
none exist there and none is released.

`order-page` reads the store it appends to. Its own signals pass its prefix but
not its event types, so a signal costs it one checkpoint move and no work.

The target role needs SELECT, INSERT and UPDATE on each group's pages, DELETE on
the line and hold pages, SELECT and UPDATE on
`ordering_seller_open_order_claims`, and SELECT, INSERT and UPDATE on
`ordering_seller_order_capacity_inputs`. To append it needs SELECT and INSERT on
`event_store_events`, SELECT, INSERT and UPDATE on `event_store_streams` and
USAGE on the events' position sequence.
