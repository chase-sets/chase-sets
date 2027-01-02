# Marketplace listing quantity runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of two reactions by which a sale uses
up the quantity a seller typed for a listing, and a cancelled one gives it back.
Both are revision 1 and replay-only, each under a lease of its own:

- `marketplace-listing-quantity-reaction` for orders, which the worker's host
  serves as `sold-quantity`. Its two subscriptions run in manifest order.
- `marketplace-channel-sale-quantity-reaction` for what TCGplayer and eBay sell,
  served as `channel-sold`.

| Source    | Checkpoint                                                | Order |
| --------- | --------------------------------------------------------- | ----- |
| Ordering  | `marketplace-listing-quantity-reaction:ordering:v1`       | 96    |
| Inventory | `marketplace-listing-quantity-reaction:inventory:v1`      | 97    |
| Inventory | `marketplace-channel-sale-quantity-reaction:inventory:v2` | 98    |

Each applies one event a transaction.

- A created order stores what it takes from each listing, under the reservation
  of the listing's stock item. The first record of an order stands.
- A confirmed reservation takes those units from each listing's quantity, the
  newest units first. When none are left the listing goes off sale as
  `quantity-sold`, with the reason that kept it off sale before.
- A reservation released because its order was cancelled or not paid in time
  gives them back at the fee terms they were locked under and the listing's price
  of now, as many as fit beside the item's other listings. Those that wait for
  photos count as well, because their seller's channels sell them. A listing that
  was sold out goes on sale again where only stock kept it off, or says what it
  still waits for. One that waits for photos is paused as `inventory-capacity`
  where its units do not fit.
- A stock change that names a channel's sale and its listing takes the units that
  left stock, unless the seller set the quantity after the channel made the sale.
- A channel's cancellation of a sale gives those units back in the same way,
  unless the listing's stream shows that the seller set the quantity after the
  sale took them. Stock does not change with it, so a listing whose units are not
  in stock stays off sale for that.
- After each the item's listings are kept within its stock again.

A listing takes a sale's units once and returns them once: each change names
its order, or the channel's sale, in `quantityUse`, and the listing's stream is read for it. Nothing is
used up of a listing that follows stock, sells on a channel only or is withdrawn,
or by an order's sale from before `marketplace_listing_quantity_start`.

One change appends to `marketplace.inventory-listing-capacity-<item>` and to the
listing's stream. Both appends, the ledger row and the checkpoint commit together
or not at all.

`src/lib.rs` decides what a fact asks for, `src/quantity.rs` the units and fee
locks, and `src/postgres.rs` reads and appends. The item's listings, its stock
and what returns a listing to sale come from
`chase-sets-marketplace-inventory-supply-runner`, a listing's fee locks from
`chase-sets-marketplace-listing-stock-runner`.

## What it waits for

A confirmed reservation waits for its order's record and for its hold in
`marketplace_supply_holds`, a released one for the end of that hold. The holds
are `marketplace-inventory-supply-projection`'s. A channel's sale waits until that
projection has applied the same stock change. The host follows the projection's
checkpoint, whoever runs it. A wait quarantines nothing and stops this
subscription for every seller until the row is there.

A cancellation waits in the same way for the stock change it names. Inventory
stores that change first, so this group has counted the sale by then, unless it
blocked the item's stream at the change or before. The cancellation's own stream
is then blocked too, and nothing else waits. An operator retries the item's stream
first, then the cancellation's. A later block of the item holds no cancellation.

## What is different here

- The incumbent runs the orders' two subscriptions at once. This port runs Ordering, then
  Inventory, so a reservation rarely waits for its order.
- A payload value or stored listing of a shape no command writes stalls the group
  until it is corrected or an operator hands the group back.
- A stream that moves between the read and the append is transient: the
  transaction rolls back and nothing is quarantined.
- The incumbent stores an aggregate snapshot of a listing now and then. This port
  reads the whole stream and stores none. A snapshot is a cache.

## Evidence and cutover

`listing-quantity-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own reactions and listing services on separate schemas of
one disposable database, with the incumbent's supply projection on both. It
compares every column of the orders kept and of the target's events except the
ids and times each appender makes for itself, the stream heads, the owner
predicates, the row count of every Marketplace table, the ledger, the checkpoints
and the quarantine.

Before cutover:

- Move `marketplace-inventory-supply-projection` first, or leave it on the
  incumbent. Both groups follow its checkpoint either way.
- Confirm that the incumbent's groups have no blocked stream.
- A census must name `inventory-supply` before either group.

The Ordering and Inventory roles need SELECT on `event_store_events` and its
position sequence. The Marketplace target role needs SELECT and INSERT on
`marketplace_order_listing_quantities` and `event_store_events`; SELECT on
`marketplace_listing_quantity_start`, the three `marketplace_supply_` tables,
`marketplace_catalog_items`, `marketplace_account_pages`,
`platform_policy_documents`, `platform_policy_document_history` and
`event_configuration_store_identity`; SELECT, INSERT and UPDATE on
`event_store_streams` and `event_owner_stream_invalidations`; SELECT and UPDATE on
`event_owner_stream_reservations` and `event_request_terminals`; and USAGE on the
events' position sequence, beside the grants every group needs.
