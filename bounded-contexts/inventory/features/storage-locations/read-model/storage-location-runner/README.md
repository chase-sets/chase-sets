# Inventory storage location projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-storage-location-projection` (source and target Inventory,
subscription version 1, revision 1, checkpoint
`inventory-storage-location-projection:inventory:v1`), its leased
reset-and-replay recovery and the operator's blocked-stream retry. Its settings
are checked against Inventory's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `inventory.storage-location.created`, `.updated` or
`.archived` fact on an `inventory.` stream becomes the single statement of the
incumbent `buildStorageLocationProjectionHandlers`, with the values
node-postgres would bind, sent as text: a string as itself, a number or boolean
through `String`, an object through `JSON.stringify`, undefined and null as
NULL, the ship-from address through the handler's own `JSON.stringify`, and
the fact's recorded time. The pure plan is `statement` in `src/lib.rs`.

The reset is Inventory's linked read-model reset for this group, not the
default truncate: it locks `inventory_storage_locations`, `inventory_items`,
`inventory_holds` and `inventory_restock_decisions` in SHARE ROW EXCLUSIVE
mode, refuses while any item exists, then deletes every location.

## Differences from the incumbent

- A payload that is not an object, an array member bound directly (which
  node-postgres sends as a PostgreSQL array literal), or an object member with
  more than one member at any depth bound directly to text (whose
  `JSON.stringify` member order this port does not rebuild) stalls the group without
  writing rather than quarantining its stream. The incumbent's page read
  refuses the first itself; it applies the others, so the group needs a
  handback to pass it.
- A reset refused because an item exists stalls the recovery
  (`Error::State`) without deleting anything. The incumbent throws the same
  refusal as an error.

## Evidence boundary

Unit tests check the settings against the contract and group, and the planned
statements and binds. They do not establish database parity. The opt-in
[`storage-location-native-runner-parity.db.test.ts`](../storage-location-native-runner-parity.db.test.ts)
runs the native runner against the incumbent's own handler set, built as the
worker builds its local subscription, and compares rows, the application
ledger, quarantine, generations and receipts. It covers creation, update,
archive, re-creation, an update of a location never created, address number
and escape shapes, the prefix and type filters, handback in both directions,
a lost recovery marker, an operator rebuild, a reset refused by an item,
NOT NULL rejections that quarantine and defer on both sides with operator
retries, an array bind that stalls the native group until a handback, and a
replay with blocked streams that completes no rebuild on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_STORAGE_LOCATION_RUNNER_PG_MAJOR=16`. Set
`INVENTORY_STORAGE_LOCATION_RUNNER_URL` to a literal 127.0.0.1 nondefault
port, with database and disposable superuser owner both
`storage_location_runner_parity` and an independent 64-hex password. Set the
database comment externally to `storage-location-runner-parity:` followed by
the fresh 64-hex `INVENTORY_STORAGE_LOCATION_RUNNER_MARKER`. Set
`INVENTORY_STORAGE_LOCATION_RUNNER_BINARY` to the absolute path of the
`storage_location_runner_parity` example built with `native-postgres`. Destroy
the cluster afterward. This does not prove managed authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
  `inventory_storage_locations`, and `SELECT` and `UPDATE` on
  `inventory_items`, `inventory_holds` and `inventory_restock_decisions`,
  which the reset's lock requires; it writes none of those three.
- Census stored storage location facts for non-object payloads and array
  members, each of which would stall the native group.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the Discovery groups.