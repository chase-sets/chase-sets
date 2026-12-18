# Inventory item projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-item-projection` (source and target Inventory, subscription version
1, revision 1, checkpoint `inventory-item-projection:inventory:v1`), its leased
reset-and-replay recovery and the operator's blocked-stream retry. Its settings
are checked against Inventory's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `inventory.item.created`, `.adjusted` or
`.stock-authority-claimed` fact on an `inventory.` stream becomes the single
statement of the incumbent `buildInventoryItemProjectionHandlers`, with the
values node-postgres would bind, sent as text: a string as itself, a number or
boolean through `String`, undefined and null as NULL, the selected options
through the handler's own `JSON.stringify` (an empty array unless they are an
array), the graded card through `JSON.stringify` when it is an object or array
(NULL otherwise), and the fact's recorded time. The acquisition cost binds as
text into its `numeric` column. The pure plan is `statement` in `src/lib.rs`.

A creation whose storage location foreign key
(`inventory_items_storage_location_id_fkey`) fails is transient, as the
incumbent's `createTransientProjectionError` makes it: the pass fails and the
fact is retried rather than quarantined, so it applies once the location
projection has written the location. The shared runner's
`Handler::execute_or_retry` matches that one SQLSTATE and constraint.

The reset is Inventory's linked read-model reset for this group, not the
default truncate: it locks `inventory_storage_locations`, `inventory_items`,
`inventory_holds` and `inventory_restock_decisions` in SHARE ROW EXCLUSIVE
mode, refuses while any hold or restock decision exists, refuses while a
creation in the target database's `event_store_events` names a storage
location `inventory_storage_locations` lacks, then deletes every item.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound directly
  (which node-postgres sends as a PostgreSQL array literal or its
  `JSON.stringify` text), stalls the group without writing rather than
  quarantining its stream. The incumbent's page read refuses the first itself;
  it applies the others, so the group needs a handback to pass them.
- A reset refused because a dependent exists or a creation names a missing
  location stalls the recovery (`Error::State`) without deleting anything. The
  incumbent throws the same refusal as an error.
- A missing location fails the pass with the shared runner's fixed
  interruption message; the incumbent records its own message. The ledger and
  checkpoint are otherwise the same.

## Evidence boundary

Unit tests check the settings against the contract and group, and the planned
statements and binds. They do not establish database parity. The opt-in
[`item-native-runner-parity.db.test.ts`](../item-native-runner-parity.db.test.ts)
runs the native runner against the incumbent's own handler set, built as the
worker builds its local subscription, and compares rows, the application
ledger, quarantine, generations and receipts. It covers options and cards with
number and escape shapes, options that are not an array, cards that are not
objects or are arrays, costs bound as strings and numbers, values bound through
`String`, a re-creation at a later version, adjustments, claims, facts for an
item never created, the prefix and type filters, handback in both directions,
a missing location that is transient on both sides until the location exists,
a lost recovery marker, an operator rebuild, resets refused by a hold and by a
creation whose location is missing, CHECK, NOT NULL and parse rejections
(including an adjustment below zero) that quarantine and defer on both sides
with operator retries, array and object binds that stall the native group
until a handback, and a replay with blocked streams that completes no rebuild
on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_ITEM_RUNNER_PG_MAJOR=16`. Set `INVENTORY_ITEM_RUNNER_URL` to a
literal 127.0.0.1 nondefault port, with database and disposable superuser owner
both `item_runner_parity` and an independent 64-hex password. Set the database
comment externally to `item-runner-parity:` followed by the fresh 64-hex
`INVENTORY_ITEM_RUNNER_MARKER`. Set `INVENTORY_ITEM_RUNNER_BINARY` to the
absolute path of the `item_runner_parity` example built with
`native-postgres`. Destroy the cluster afterward. This does not prove managed
authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
  `inventory_items`, `SELECT` and `UPDATE` on `inventory_storage_locations`,
  `inventory_holds` and `inventory_restock_decisions`, which the reset's lock
  and dependent check require (it writes none of those three), and `SELECT` on
  `event_store_events` for the reset's missing-location check.
- Census stored item facts for non-object payloads and array or object
  members, each of which would stall the native group.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the Discovery groups.