# Ordering inventory supply input projection runner

The opt-in `native-postgres` feature runs one leased pass of
`ordering-inventory-supply-input-projection` (source Inventory, target
Ordering, subscription `ordering.inventory-supply-input-projection` version 1,
revision 2, checkpoint
`ordering-inventory-supply-input-projection:inventory:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Ordering's worker-graph contract and `context.json`, and its
handlers against the incumbent's text. This crate has no worker selection,
grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Inventory item or hold fact becomes the statements of the
incumbent `buildOrderingInventorySupplyProjectionHandlers`, in its order:

- `inventory.item.created` upserts the item's seller, catalog item, product
  and quantity; `inventory.item.adjusted` adds the delta, floored at zero.
- `inventory.item.offline-sale-recorded` and
  `inventory.item.stock-authority-claimed` advance the item's version. A
  claim whose `operation` is the string `hold-placement` first checks for its
  hold on that item: with none (a source page can end between the claim and
  its hold) it records a pending claim instead.
- `inventory.hold.placed` upserts the active hold, then settles a pending
  claim for that hold and item by advancing the item to the claim's version.
  `converted` and `extended` touch the hold; `released` and `expired` end it
  with their time.

Every upsert and update is guarded by a stream version, and a settled claim
is deleted, so a replay or a redelivery writes nothing new. The handlers never throw; PostgreSQL's rejections (a
missing product, a negative quantity, a delta, quantity or time it cannot
parse) quarantine the stream on both sides with the fact's writes rolled
back. The plan is `plan` in `src/lib.rs`; the statements run in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. Inventory's
  payload types declare every bound member a string or number.

## Evidence and cutover

`ordering-inventory-supply-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Inventory facts. It compares every column of the three
tables (times as the server renders them), the checkpoint, the ledger and
quarantine through:

- creation, adjustment to the floor, recreation, an offline sale and claims
  for a known hold, a sale and a hold that arrives later
- a pending claim whose hold names another item, which stays pending
- hold extension, conversion, release and expiry, writes for a missing item
  or hold, and the type filter
- handback in both directions, replay in place and operator rebuild at
  revision 2
- five rejections with a deferred later fact and matching retries
- a replay that stops on blocked streams

The group is required during bootstrap and its rows feed Ordering's supply
checks, so its cutover needs the runbook's readiness fingerprint, bootstrap
ordering and handback rehearsal like any other group.
