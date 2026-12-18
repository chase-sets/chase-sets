# Inventory hold projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-hold-projection` (source and target Inventory, subscription version
1, revision 1, checkpoint `inventory-hold-projection:inventory:v1`), its leased
reset-and-replay recovery and the operator's blocked-stream retry. Its settings
are checked against Inventory's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `inventory.hold.placed`, `.released`, `.consumed`,
`.converted`, `.expired` or `.extended` fact on an `inventory.` stream becomes
the single statement of the incumbent `buildInventoryHoldProjectionHandlers`,
with the values node-postgres would bind, sent as text: a string as itself, a
number or boolean through `String`, undefined and null as NULL, a truthy source
reference through the handler's own `JSON.stringify`, and the fact's recorded
time. A placement derives its purpose, source reference, expiry and notes as
`holdAnatomyFromPlacedPayload` does. The pure plan is `statement` in
`src/lib.rs`.

A placement whose item foreign key (`inventory_holds_item_id_fkey`) fails is
transient, as the incumbent's `createTransientProjectionError` makes it: the
pass fails and the fact is retried rather than quarantined, so it applies once
the item projection has written the item. The shared runner's
`Handler::execute_or_retry` matches that one SQLSTATE and constraint.

The reset is Inventory's linked read-model reset for this group, not the
default truncate: it locks `inventory_storage_locations`, `inventory_items`,
`inventory_holds` and `inventory_restock_decisions` in SHARE ROW EXCLUSIVE
mode, refuses while a placement in the target database's `event_store_events`
names an item `inventory_items` lacks, then deletes every hold.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound directly
  (which node-postgres sends as a PostgreSQL array literal or its
  `JSON.stringify` text), stalls the group without writing rather than
  quarantining its stream. The incumbent's page read refuses the first itself;
  it applies the others, so the group needs a handback to pass them.
- A reset refused because a placement names a missing item stalls the recovery
  (`Error::State`) without deleting anything. The incumbent throws the same
  refusal as an error.
- A missing item fails the pass with the shared runner's fixed interruption
  message; the incumbent records its own message. The ledger and checkpoint
  are otherwise the same.

## Evidence boundary

Unit tests check the settings against the contract and group, and the planned
statements and binds. They do not establish database parity. The opt-in
[`hold-native-runner-parity.db.test.ts`](../hold-native-runner-parity.db.test.ts)
runs the native runner against the incumbent's own handler set, built as the
worker builds its local subscription, and compares rows, the application
ledger, quarantine, generations and receipts. It covers placements with and
without a purpose (checkout, ordering commitment, manual notes falling back to
the reason, a falsy purpose), source reference number and escape shapes,
values bound through `String`, every transition with its status and stream
version guards, facts for a hold never placed, the prefix and type filters,
handback in both directions, a missing item that is transient on both sides
until the item exists, a lost recovery marker, an operator rebuild, a reset
refused by a placement whose item is missing, CHECK, NOT NULL and parse
rejections that quarantine and defer on both sides with operator retries,
array and object binds that stall the native group until a handback, and a
replay with blocked streams that completes no rebuild on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_HOLD_RUNNER_PG_MAJOR=16`. Set `INVENTORY_HOLD_RUNNER_URL` to a
literal 127.0.0.1 nondefault port, with database and disposable superuser owner
both `hold_runner_parity` and an independent 64-hex password. Set the database
comment externally to `hold-runner-parity:` followed by the fresh 64-hex
`INVENTORY_HOLD_RUNNER_MARKER`. Set `INVENTORY_HOLD_RUNNER_BINARY` to the
absolute path of the `hold_runner_parity` example built with
`native-postgres`. Destroy the cluster afterward. This does not prove managed
authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
  `inventory_holds`, `SELECT` and `UPDATE` on `inventory_items`,
  `inventory_storage_locations` and `inventory_restock_decisions`, which the
  reset's lock requires (it writes none of those three), and `SELECT` on
  `event_store_events` for the reset's missing-item check.
- Census stored hold facts for non-object payloads and array or object
  members, each of which would stall the native group.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the Discovery groups.