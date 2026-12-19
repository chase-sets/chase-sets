# Inventory hold collision projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-hold-collision-projection` (source and target Inventory,
subscription version 1, revision 1, checkpoint
`inventory-hold-collision-projection:inventory:v1`), its leased
truncate-and-replay recovery and the operator's blocked-stream retry. Its
settings are checked against Inventory's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `inventory.hold-collision-recorded` fact on an
`inventory.` stream becomes the single upsert of the incumbent
`buildInventoryHoldCollisionProjectionHandlers`, with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, an object through `JSON.stringify`, undefined and null as NULL, the
affected orders through the handler's own `JSON.stringify` (so an absent list
binds NULL), the payload's `recordedAt` and the stream version. The upsert
keeps its `last_stream_version` guard, so a lower version of the same
collision on another stream changes nothing. The pure plan is `statement` in
`src/lib.rs`.

The reset is the group's default `truncate-owned-tables` over
`inventory_hold_collisions`, an unlogged table. A crash that empties it also
empties the unlogged recovery markers, so the next recovery step truncates and
replays, the lost-marker case the parity test covers. The shared runner
refuses the truncate while a table outside the group holds a foreign key to
the owned table.

## Differences from the incumbent

- A payload that is not an object, an array member bound directly (which
  node-postgres sends as a PostgreSQL array literal), or an object member with
  more than one member at any depth bound directly to text (whose
  `JSON.stringify` member order this port does not rebuild) stalls the group without
  writing rather than quarantining its stream. The incumbent's page read
  refuses the first itself; it applies the others, so the group needs a
  handback to pass it.
- A truncate refused by a foreign-key dependent stalls the recovery
  (`Error::State`) without truncating. The incumbent would reset the
  dependent's group with it.

## Evidence boundary

Unit tests check the settings against the contract and group, and the planned
statements and binds. They do not establish database parity. The opt-in
[`hold-collision-native-runner-parity.db.test.ts`](../hold-collision-native-runner-parity.db.test.ts)
runs the native runner against the incumbent's own handler set, built as the
worker builds its local subscription, and compares rows, the application
ledger, quarantine, generations and receipts. It covers records and
revisions, the version guard across streams, affected-order number and escape
shapes, timestamp spellings, numbers and booleans bound into text and integer
columns, the prefix and type filters, handback in both directions, a lost
recovery marker, an operator rebuild, a truncate refused by a foreign-key
dependent, CHECK, timestamp, NOT NULL and integer rejections that quarantine
and defer on both sides with operator retries, an array bind that stalls the
native group until a handback, and a replay with blocked streams that
completes no rebuild on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_HOLD_COLLISION_RUNNER_PG_MAJOR=16`. Set
`INVENTORY_HOLD_COLLISION_RUNNER_URL` to a literal 127.0.0.1 nondefault port,
with database and disposable superuser owner both
`hold_collision_runner_parity` and an independent 64-hex password. Set the
database comment externally to `hold-collision-runner-parity:` followed by the
fresh 64-hex `INVENTORY_HOLD_COLLISION_RUNNER_MARKER`. Set
`INVENTORY_HOLD_COLLISION_RUNNER_BINARY` to the absolute path of the
`hold_collision_runner_parity` example built with `native-postgres`. Destroy
the cluster afterward. This does not prove managed authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `TRUNCATE` on
  `inventory_hold_collisions`.
- Census stored hold collision facts for non-object payloads and array
  members, each of which would stall the native group.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the Discovery groups.