# Inventory order reservation runner

This crate runs two Inventory groups: what an order asks of a seller's stock, and
what a shipped order takes out of it. The second has its own section,
[Order dispatch](#order-dispatch). The others describe the first.

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`inventory-order-reservation-workflow` group (target Inventory, source Ordering,
manifest order 20, reset `replay-only`), on the shared runner's `run_fenced`,
`recover_fenced` and `retry_fenced`. It holds the group lease
`projection-group:inventory.inventory-order-reservation-workflow` and the
checkpoint `inventory-order-reservation-workflow:ordering:v1`. The native host
registers the group as `order-reserve`, off unless a worker selects it.

- A created order (`ordering.order.created`) resolves each reservation it asks
  for. A request that names its checkout's hold converts that hold to the order.
  Any other, and one whose named hold was never placed, has ended, serves another
  order or keeps other stock, claims the item's stock and places a hold,
  `hld_order_reservation_<request>`. Either confirms the reservation. Too little
  stock, or an item the seller does not have, rejects it. The receipts name the
  hold the order asked for, the reservation the one it got.
- A cancelled order (`ordering.order.cancelled`) releases the hold and the
  reservation of each request whose reservation Inventory confirmed. The seller,
  item, quantity and hold are the reservation's: an order can be cancelled before
  it records a confirmation, so its own snapshot of a request is not read. A hold that was already
  released, has expired or was never placed keeps no stock, so only its
  reservation is released. Stock whose hold was consumed
  has left, so the cancellation opens a restock decision
  (`inventory.restock-decision.pending`) for the seller instead.
- An order that ended because its payment was lost in a dispute (`reason`
  `payment-dispute-lost`) after packing had begun (`packingStartedAt`) keeps its
  units off sale: they lie in a parcel. The active hold is consumed as a shipped
  order's is, with the reason `Order ended while packed`, and the seller gets the
  restock decision.
- Each request writes the two receipts of the incumbent's mutation runtime to
  `inventory_mutation_attempts`: one for the request and one for its reservation
  or its hold. A repeated fact finds them and changes nothing.
- What is available, and whether a cancelled order's hold is still active, is
  read from the item's and the holds' own streams, not from a read model. Why
  either changed must be text there, and may be blank.
- An item's stock changes may carry a Channels label in place of the seller's
  tenant, if they name the seller's account. Any other event of an item, and
  every event of a hold, carries the seller's tenant.

Everything one fact writes commits with its ledger row and checkpoint, or not at
all. The incumbent registers this as a projection whose handler appends, not as a
reaction, so the group signals (`Projection::SIGNALS`) and its ledger records no
output position.

An append that changes an item's stock first closes the item's owner keys: its
`repricing-stock` predicate and its item and channel allocation streams. An
exact repricing request that reserved one of them gets its final outcome in
Marketplace first. Neither the source nor the target is Marketplace, so the host
gives the group a third database for that (`Projection::TERMINALS` is
`Terminals::Context("marketplace")`). Its session opens only when a reservation
has to be settled.

`src/lib.rs` reads the facts and decides, `src/dispatch.rs` does so for a
shipment, `src/stock.rs` counts stock, `src/receipt.rs` writes the receipts'
identities and `src/postgres.rs` applies a fact. `src/tests.rs` pins the incumbent rules by the hash of their text.

## Order dispatch

The group `inventory-order-dispatch-workflow` (target Inventory, source
Fulfillment, manifest order 32, reset `replay-only`) holds the lease
`projection-group:inventory.inventory-order-dispatch-workflow` and the checkpoint
`inventory-order-dispatch-workflow:fulfillment:v1`. The native host registers it as
`order-dispatch`, off unless a worker selects it, as staging's and
production's do.

- A shipment that was dispatched, delivered or returned
  (`fulfillment.shipment.dispatched`, `.delivered`, `.returned`) consumes every
  active hold the seller keeps for its order. The order and the seller come from
  the shipment's creation, read from its own stream. A creation alone changes
  nothing.
- A consumption is two events in one append: the item's total goes down
  (`inventory.item.adjusted`) and the hold ends (`inventory.hold.consumed`), so
  what is available stays the same. Each names the other in its metadata. The time
  is the one the shipment's fact names.
- A hold that ended, serves no order or belongs to another seller is passed over,
  so a repeated fact or a second shipment takes nothing out twice. No receipt is
  written.
- The append changes an item's stock, so it settles the item's owner keys in
  Marketplace first, as the reservation group's does.

It needs the grants below with SELECT on Fulfillment's event store and its position
sequence in place of Ordering's, and nothing on `inventory_mutation_attempts`.

It differs from the incumbent in this:

- A time that this port does not read as `Date` would stalls the group at that
  shipment, and so does a replay that meets one. The incumbent reads it.
  Fulfillment stores a carrier's time as it came, so the census has to show that
  every stored one is read. Handing the group back applies such a shipment.
- An item or a hold that moves between the read and the append is transient on both
  sides. Here the same pass decides again, there the next one.
- A request that holds the item's stock without a terminal in Marketplace leaves
  the shipment unapplied. The incumbent tries again on every pass and applies
  nothing after it. This runner tries again for a minute, then quarantines the
  shipment and goes on. It needs an operator's retry once the request has its
  terminal.

The parity spec compares this group too, over the holds the reservation group left:

- shipments that leave by each of the three facts, one dispatched and then
  delivered, one whose order keeps no hold, one whose order has several, one whose
  hold was released, and one of another seller's
- handback in both directions, and the commit notifications each side sends
- a repricing request that holds an item's stock, a host that was given no
  Marketplace, and an item that moves under the command
- the throws that quarantine a shipment, a retry that is still blocked, and one
  that decides after a repair
- an unread time, and lost recovery markers with blocked streams

Its census reads the order's holds and their items, so name `item` and `hold`
before it. The read that lists an order's holds scans the tenant's hold events, so
time it as `CANDIDATES` before cutover.

## Grants

- Ordering source, or Fulfillment for `order-dispatch`: SELECT on the event store and its position sequence.
- Inventory target: SELECT and INSERT on `event_store_events`; SELECT, INSERT and
  UPDATE on `event_store_streams`; USAGE on the events' position sequence;
  SELECT, INSERT and UPDATE on `inventory_mutation_attempts`; SELECT and UPDATE
  on `event_owner_stream_reservations`;
  SELECT, INSERT and UPDATE on `event_owner_stream_invalidations`; and the
  group's checkpoint, ledger, cascade progress, quarantine, generation and marker
  tables.
- Marketplace: SELECT on `event_configuration_store_identity`, and SELECT and
  UPDATE on `event_request_terminals`.

## Differences from the incumbent

- A stream that moves between the read and the append is transient: the page
  rolls back, nothing is quarantined, and the same pass decides again over what
  the stream holds by then. The incumbent also tries a created order again, on
  its next pass. For a cancelled one it does when the hold's status changed or
  the reservation is no longer confirmed, but it quarantines the order when the
  race is on the restock decision of a consumed hold.
- A request that holds an item's stock but has no terminal in Marketplace leaves
  the fact unapplied. The incumbent quarantines the order at once. This runner
  tries again for a minute and then quarantines it. Either way the order needs an
  operator's retry once the request has its terminal.
- An order, request, account, item or hold id that is not text is quarantined.
  The incumbent turns some of them into text, and passes over a cancelled
  request whose id then names no reservation. So is a `reservationRequests` that
  is text with characters in it, which the incumbent reads one at a time.
  Ordering writes none of these.
- An order lost to a dispute while it was packed is quarantined if its reservation
  names a hold that still belongs to a checkout. The incumbent consumes that hold.
  A confirmed reservation names no such hold.
- A stored hold's time that names a day its month does not have stalls the group
  when that hold's item is ordered. The incumbent reads it as a day of the next
  month. Handing the group back applies the order.
- The item's holds are listed in one read and their histories 250 streams at a
  time. The incumbent pages the list too.
- The commit notification for the wake relay is sent only when the worker says
  its own Inventory event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_ORDER_RESERVE_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.

## Evidence and cutover

`order-reservation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and Inventory services on
separate schemas of one disposable database, with two Marketplace schemas because
settling writes there. It compares the target's events except the ids, positions
and times each appender makes for itself, the stream heads, the receipts, the
owner keys' reservations and invalidations, Marketplace's request outcomes, the
row count of every Inventory table, the ledger, the checkpoint and the quarantine
through:

- holds placed and converted, a named hold that has expired, was never placed or
  keeps another quantity, and requests rejected for too little stock, an unknown
  item and another seller's
- the same requests asked twice, and an order that asks for nothing
- handback in both directions, and the commit notifications each side sends
- cancellations of held, consumed, rejected and unknown reservations, one for a
  missed payment, one told twice, ones the order recorded no confirmation for or
  recorded wrongly, and ones whose hold had already been released or belongs to
  another seller, all with no row in `inventory_holds`
- orders lost to a dispute, before and after their seller had begun to pack them
- a lost recovery marker, with and without the stored receipts, and an operator's
  rebuild
- repricing requests that are open, committed or without an outcome, on each kind
  of owner key, and a host that was given no Marketplace
- an item or a hold that moves under the command, and a ledger write that fails after the
  appends and rolls them back
- a fact that is no object, a hold time this port does not read, and their repair
- the rejections, a retry that is still blocked, and ones that decide once the
  fact or the stock is right, with the fact deferred behind one
- an item whose history carries a Channels label, and histories where it may not
- an item and a hold that say no reason for a change

A replay reserves nothing twice: each request finds its receipt, or the
reservation its own stream already resolved. A request that was never resolved is
decided over today's stock, on both sides. A missing generation row starts a
replay, so confirm the group's generation is `active` before cutover, and that no
stream is blocked.

A census that names `item` and `hold` before this group copies the reservation,
item, hold and restock decision streams the commands read. It copies neither
`inventory_mutation_attempts` nor the owner keys' rows, so it replays each
request the way a lost recovery marker without stored receipts does: a request
its reservation already resolved reserves nothing, and it shows nothing about
the receipts themselves.

Before cutover, time the `CANDIDATES` read against the tenant with the most stored
hold events. It scans every hold event of the tenant, as the incumbent's does, but
here one statement may take 5 seconds and one pass 40.

The spec does not run the quarantine that follows a minute without a terminal, a
hold stream without a placed event or whose placed event names no item, or an
order whose second request cannot be settled after its first was.
