# Inventory item ledger projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-item-ledger-projection` (source and target Inventory, subscription
version 1, revision 1, checkpoint
`inventory-item-ledger-projection:inventory:v1`), its leased
truncate-and-replay recovery and the operator's blocked-stream retry. Its
settings are checked against Inventory's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the nine subscribed item, hold and restock decision
facts on an `inventory.` stream becomes the single ledger insert of the
incumbent `buildInventoryItemLedgerProjectionHandlers`, keyed
`<stream>:<version>` and left alone when it exists, with the values
node-postgres would bind, sent as text: a string as itself, a number or
boolean through `String`, undefined and null as NULL, and a truthy source
reference through `JSON.stringify`.

- Creations, adjustments, offline sales, placements and restock decisions
  bind their payload as the incumbent's handlers do, including a placement's
  `purpose ?? "manual"` and a restock decision's `reason || outcome`.
- The actor is `actorFromAudit`: `system` when the stored
  `performed_by_user_id` contains `_system`, otherwise `seller`. Adjustments
  and offline sales take the account from the stored `for_account_id`. The
  shared `Fact` carries neither, so the runner reads both through the shared
  handler's `source_audit` only when a plan binds them, on the pass's source
  session under a timeout. Any failure there is transient and the group
  retries the fact.
- A converted, consumed, released or expired fact with a non-empty string
  `holdId` looks its hold up as `findHoldForLifecycleEvent` does, in the
  target transaction: the stream's latest placement in the ledger when it has
  a quantity and a non-empty purpose, else the hold projection's
  `inventory_holds` row, else a payload with a string account and item and an
  integer quantity. Rows are read as node-postgres renders them. Without a
  hold the fact writes nothing.

The pure plan is `plan` and `fallback` in `src/lib.rs`. The reset is the
group's default `truncate-owned-tables` over `inventory_item_ledger`. The
shared runner refuses the truncate while a table outside the group holds a
foreign key to it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly (which node-postgres sends as a PostgreSQL array literal or JSON
  text), stalls the group without writing rather than quarantining its stream.
  The incumbent's page read refuses the first itself; it applies the others,
  so the group needs a handback to pass them.
- A truncate refused by a foreign-key dependent stalls the recovery
  (`Error::State`) without truncating. The incumbent would reset the
  dependent's group with it.
- Like the incumbent, a lifecycle fact reads the hold group's current rows, so
  a replay can bind a different hold than the first pass did when the hold
  group has moved since. Both sides read the same table, so they agree at any
  one moment.

## Evidence boundary

Unit tests check the settings against the contract and group, the statement
text against `ledger-projection.ts`, and the planned binds and hold fallback.
They do not establish database parity. The opt-in
[`item-ledger-native-runner-parity.db.test.ts`](../item-ledger-native-runner-parity.db.test.ts)
runs the native runner against the incumbent's own handler set, built as the
worker builds its local subscription, and compares the ledger, the
application ledger, quarantine, generations and receipts. It covers every
subscribed type under seller and system actors and distinct audit accounts,
source and number shapes, each hold lookup (placement, blank-purpose
placement, hold row, payload, and none), the prefix and type filters,
handback in both directions, a lost recovery marker, an operator rebuild, a
truncate refused by a foreign-key dependent, integer, numeric and NOT NULL
rejections that quarantine and defer on both sides with operator retries,
array and object binds that stall the native group until a handback, and a
replay with blocked streams that completes no rebuild on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_ITEM_LEDGER_RUNNER_PG_MAJOR=16`. Set
`INVENTORY_ITEM_LEDGER_RUNNER_URL` to a literal 127.0.0.1 nondefault port,
with database and disposable superuser owner both `item_ledger_runner_parity`
and an independent 64-hex password. Set the database comment externally to
`item-ledger-runner-parity:` followed by the fresh 64-hex
`INVENTORY_ITEM_LEDGER_RUNNER_MARKER`. Set
`INVENTORY_ITEM_LEDGER_RUNNER_BINARY` to the absolute path of the
`item_ledger_runner_parity` example built with `native-postgres`. Destroy the
cluster afterward. This does not prove managed authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT` and `TRUNCATE` on
  `inventory_item_ledger` and `SELECT` on `inventory_holds`, and the source
  role `SELECT` on `event_store_events`, which the audit read needs besides
  the page.
- Census stored item, hold and restock decision facts for non-object payloads
  and array or object members in bound positions, each of which would stall
  the native group.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the Discovery groups.