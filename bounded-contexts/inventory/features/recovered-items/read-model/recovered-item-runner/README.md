# Inventory recovered item projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-recovered-item-projection` (source and target Inventory,
subscription version 1, revision 1, checkpoint
`inventory-recovered-item-projection:inventory:v1`), its leased
truncate-and-replay recovery and the operator's blocked-stream retry. Its
settings are checked against Inventory's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the thirteen `inventory.recovered-item.*.v1` facts on
an `inventory.` stream becomes the incumbent
`buildInventoryRecoveredItemProjectionHandlers` write followed by its audit
row, with the values node-postgres would bind, sent as text: a string as
itself, a number or boolean through `String`, undefined and null as NULL, and
the handler's own `JSON.stringify` for evidence, options, the authority and
the payload (so an absent list binds NULL and a null one jsonb `null`).

- A creation upserts the item under its `last_stream_version` guard. Its
  status is `awaiting-identification` when `observedItemReference` is null or
  `hasDiscrepancy` is truthy in JavaScript, otherwise `quarantined`.
- The sellable, transferred and disposed facts and a value report take the
  item from the payload's `recoveredItemId`. Every other fact takes it from
  the stream, removing the first `inventory.recovered-item-` only, as
  `streamId.replace` does.
- Updates use the recorded time and keep the version guard; the disposition
  facts use the payload's `occurredAt`. A value report inserts its recovery
  once.
- The audit row carries the event id, item, type, the stored actor, the
  string entries of an array `evidenceReferences`, the payload, the
  occurred time and the stream version. The actor is the incumbent's
  `event.audit.performedByUserId`. The shared `Fact` does not carry it, so the
  runner reads `performed_by_user_id` for the fact's id and global position
  through the shared handler's `source_audit`, on the pass's source session
  under a timeout. Any failure there is transient and the group retries the
  fact.

The pure plan is `plan` in `src/lib.rs`, which leaves the actor bind
(`ACTOR_BIND`) to the runner. The reset is the group's default
`truncate-owned-tables` over `inventory_recovered_items`,
`inventory_recovered_item_audit` and `inventory_recovered_item_values`. The
shared runner refuses the truncate while a table outside the group holds a
foreign key to any of them.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly (which node-postgres sends as a PostgreSQL array literal or JSON
  text), stalls the group without writing rather than quarantining its stream.
  The incumbent's page read refuses the first itself; it applies the others,
  so the group needs a handback to pass them.
- A truncate refused by a foreign-key dependent stalls the recovery
  (`Error::State`) without truncating. The incumbent would reset the
  dependent's group with it.

## Evidence boundary

Unit tests check the settings against the contract and group, and the planned
statements and binds. They do not establish database parity. The opt-in
[`recovered-item-native-runner-parity.db.test.ts`](../recovered-item-native-runner-parity.db.test.ts)
runs the native runner against the incumbent's own handler set, built as the
worker builds its local subscription, and compares all three tables
(including each audit row's actor and occurred time), the application ledger,
quarantine, generations and receipts. It covers a full lifecycle under
distinct actors, both creation statuses, mixed and null evidence, option and
authority number and escape shapes, timestamp spellings, numbers, booleans and
nulls bound into text and numeric columns, the version guard across streams,
stream ids with a repeated or missing prefix, the prefix and type filters,
handback in both directions, a lost recovery marker, an operator rebuild, a
truncate refused by a foreign-key dependent, unique, timestamp, NOT NULL and
CHECK rejections that quarantine and defer on both sides with operator
retries, array and object binds that stall the native group until a handback,
and a replay with blocked streams that completes no rebuild on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_RECOVERED_ITEM_RUNNER_PG_MAJOR=16`. Set
`INVENTORY_RECOVERED_ITEM_RUNNER_URL` to a literal 127.0.0.1 nondefault port,
with database and disposable superuser owner both
`recovered_item_runner_parity` and an independent 64-hex password. Set the
database comment externally to `recovered-item-runner-parity:` followed by the
fresh 64-hex `INVENTORY_RECOVERED_ITEM_RUNNER_MARKER`. Set
`INVENTORY_RECOVERED_ITEM_RUNNER_BINARY` to the absolute path of the
`recovered_item_runner_parity` example built with `native-postgres`. Destroy
the cluster afterward. This does not prove managed authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `TRUNCATE` on
  the three owned tables, and the source role `SELECT` on
  `event_store_events`, which the actor read needs besides the page.
- Census stored recovered item facts for non-object payloads and array or
  object members in bound positions, each of which would stall the native
  group.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the Discovery groups.