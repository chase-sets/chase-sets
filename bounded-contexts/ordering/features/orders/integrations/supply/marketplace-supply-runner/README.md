# Ordering Marketplace supply inputs runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`ordering-marketplace-supply-input-projection`: what Ordering keeps of
Marketplace's listings to plan an order. The worker's host serves it as
`listing-supply`. The group is revision 1 and replay-only, and its two
subscriptions share one lease and run in manifest order:

| Source      | Checkpoint                                                    | Order |
| ----------- | ------------------------------------------------------------- | ----- |
| Marketplace | `ordering-marketplace-supply-input-projection:marketplace:v3` | 30    |
| Catalog     | `ordering-marketplace-supply-input-projection:catalog:v1`     | 31    |

Each stored fact becomes the statements of
`buildOrderingMarketplaceSupplyProjectionHandlers`, byte for byte, with the
values node-postgres binds. The plans are `marketplace`, `catalog`, `resolved`
and `replacement` in `src/lib.rs`.

- A listing fact writes the listing's row. A price or a repeated creation applies
  only over an older stream version, as the incumbent's fence does.
- A seller availability fact sets the seller's latch, which a later listing
  reads, and the listings the seller already has.
- A seller order capacity fact stores the cap and then reconciles the seller's At
  Capacity signal through the order page runner's `reconcile_capacity`: it locks
  the capacity row, counts the seller's Open Orders and appends
  `ordering.seller-capacity.reached` or `.cleared` when they have crossed the
  cap. The Marketplace member is therefore a projection that signals
  (`Projection::SIGNALS`): the event commits with the row, the ledger entry and
  the checkpoint.
- Catalog's Product Measure facts go through the shared runner's
  `postgres::measures` staging under this subscription's checkpoint key, then
  replace the snapshot of each listing of the item.

The `marketplace.ordering-marketplace-offer-acceptance` reaction shares the
incumbent's handler builder and is not part of this group.

## Differences from the incumbent

- A seller's signal stream that moves between the read and the append is
  transient: the page rolls back, nothing is quarantined, and the same pass
  applies the fact again over the moved stream. The incumbent quarantines the
  capacity stream on that race and waits for an operator.
- A payload that is not an object, or an array or object where the handler binds
  a text, number or time, stalls the group without writing. The incumbent's page
  read refuses the first itself; it binds the JSON of the second, so a handback
  passes it. Marketplace writes neither.
- The commit notification for the wake relay is sent only when the worker says
  its own Ordering event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_LISTING_SUPPLY_WAKES` and does not
  attest it.

A replay applies every stored cap again in turn, against the Open Orders of the
moment, so both sides append each crossing it passes through again. The last cap
is the current one, so the signal settles where it was. The listing, latch and
capacity rows are kept: a group reset clears only the staged measure parts.

A blocked stream of the Marketplace member halts the Catalog member until it is
resolved, as the incumbent's group does.

## Evidence and cutover

`marketplace-supply-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own worker runner on separate schemas of one disposable
database. It compares every column of the inputs, the staged parts, the target's
events and stream heads, the row count of every Ordering table, both checkpoints,
the ledger and the quarantine through:

- listings created in full, with only what they must have, with members of other
  shapes, and again over an older and under a newer version
- every later listing fact with and without its optional members, facts for no
  row, and a stream id without the listing prefix
- a seller hidden and shown again, and listings created meanwhile
- caps below, at and above a seller's Open Orders, none, zero, and one that
  crosses nothing; a traced signal and the commit notifications
- resolved, multi-part, incomplete and mismatched Product Measures
- handback in both directions, a lost recovery marker on either member and an
  operator's rebuild
- a stream that moves under the signal, and a ledger write that fails after the
  append and rolls all of it back
- each refusal, a retry of each member that is still blocked and one that settles
  and signals

Census the stored facts before wiring: a cap or a member of a shape listed above
stalls or quarantines the group.

The target role needs SELECT, INSERT and UPDATE on
`ordering_market_listing_inputs`, `ordering_seller_listing_availability_inputs`
and `ordering_seller_order_capacity_inputs`, SELECT on
`ordering_seller_open_order_claims`, and SELECT, INSERT, UPDATE and DELETE on
`event_projection_measure_publication_parts`. To append it needs SELECT and
INSERT on `event_store_events`, SELECT, INSERT and UPDATE on
`event_store_streams` and USAGE on the events' position sequence.
