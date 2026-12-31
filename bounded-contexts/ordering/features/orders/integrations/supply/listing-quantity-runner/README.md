# Ordering listing quantity runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`ordering-listing-quantity-reaction`: the units each Marketplace listing offers,
and the end of an order's claim on them. The worker's host serves it as
`quantity-claims`. The group is revision 1 and replay-only, and its two
subscriptions share one lease and run in manifest order:

| Source      | Checkpoint                                          | Order |
| ----------- | --------------------------------------------------- | ----- |
| Marketplace | `ordering-listing-quantity-reaction:marketplace:v1` | 52    |
| Ordering    | `ordering-listing-quantity-reaction:ordering:v1`    | 53    |

It is a reaction, one event a transaction, that appends nothing. Each stored fact
becomes the statements of `buildOrderingListingQuantityReactionHandlers`, byte
for byte, with the values node-postgres binds (`plan` in `src/lib.rs`).

- A created listing, a new cap and a sale that sells a listing out (which offers
  none) store the quantity over an older version of the listing's row. Any other
  pause changes no quantity.
- A cap or a pause that counts a sold order deletes the order's claims on that
  listing in the same transaction, so the units never look free in between.
- The first Marketplace fact recorded after the quantities were first kept marks
  them ready. Until then nothing is refused for a shortage.
- A cancelled order deletes every claim it holds.

It waits for no other group: it decides from the fact and its own tables.

## What is different here

An array or object where the handler binds a text, number or boolean stalls the
group without writing; Marketplace and Ordering write none, and a handback passes
it. A payload that is not an object stalls both.

## Recovery

A replay applies every stored fact again over the kept rows. A stored quantity is
never replaced by an older one, a claim of an order already counted or cancelled
goes again, and the ready time stays. A blocked stream of the Marketplace member
halts the Ordering member until it is resolved.

## Evidence and cutover

`listing-quantity-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own worker runner on separate schemas of one disposable
database. It compares every column of the quantities and claims, the start, the
row count of every Ordering table, both checkpoints, the ledger and the
quarantine through caps with and without stock following, sold-out and other
pauses, counted, returned and cancelled orders, an older version, handback in both
directions, a lost recovery marker, an operator's rebuild, a ledger write that
fails after the statements, each refusal and an operator's retry.

The target role needs SELECT, INSERT and UPDATE on `ordering_listing_quantities`,
SELECT and DELETE on `ordering_listing_quantity_claims`, and SELECT and UPDATE on
`ordering_listing_quantity_start`.
