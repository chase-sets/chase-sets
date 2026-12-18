# Inventory reservation projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-reservation-projection` (source and target Inventory, subscription
version 1, revision 1, checkpoint
`inventory-reservation-projection:inventory:v1`), its leased
truncate-and-replay recovery and the operator's blocked-stream retry. Its
settings are checked against Inventory's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `inventory.reservation.confirmed`, `.rejected` or
`.released` fact on an `inventory.` stream becomes the single statement of the
incumbent `buildInventoryReservationProjectionHandlers`, with the values
node-postgres would bind, sent as text: a string as itself, a number or boolean
through `String`, undefined and null as NULL. A confirmation or rejection binds
the fact's recorded time; a release binds the payload's own `releasedAt`. The
pure plan is `statement` in `src/lib.rs`.

The reset is the group's default `truncate-owned-tables` over
`inventory_reservation_pages`; Inventory links no reset to this group. The
shared runner refuses the truncate while a table outside the group holds a
foreign key to the owned table.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly, stalls the group without writing rather than quarantining its
  stream. The incumbent's page read refuses the first itself. It applies the
  others as text (a PostgreSQL array literal, or `JSON.stringify` in the key
  order JavaScript gives the parsed jsonb), so the group needs a handback to
  pass them.
- A truncate refused by a foreign-key dependent stalls the recovery
  (`Error::State`) without truncating. The incumbent would reset the
  dependent's group with it.

## Evidence boundary

Unit tests check the settings against the contract and group, and the planned
statements and binds. They do not establish database parity. The opt-in
[`reservation-native-runner-parity.db.test.ts`](../reservation-native-runner-parity.db.test.ts)
runs the native runner against the incumbent's own handler set, built as the
worker builds its local subscription, and compares rows, the application
ledger, quarantine, generations and receipts. It covers confirmation,
rejection, release, a later decision replacing an earlier one, a release of a
request never confirmed, numbers and booleans bound into text and integer
columns, an offset release time, the prefix and type filters, handback in both
directions, a lost recovery marker, an operator rebuild, a truncate refused by
a foreign-key dependent, CHECK, integer, NOT NULL and timestamp rejections
that quarantine and defer on both sides with operator retries, array and
object binds that stall the native group until a handback, and a replay with
blocked streams that completes no rebuild on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_RESERVATION_RUNNER_PG_MAJOR=16`. Set
`INVENTORY_RESERVATION_RUNNER_URL` to a literal 127.0.0.1 nondefault port,
with database and disposable superuser owner both `reservation_runner_parity`
and an independent 64-hex password. Set the database comment externally to
`reservation-runner-parity:` followed by the fresh 64-hex
`INVENTORY_RESERVATION_RUNNER_MARKER`. Set `INVENTORY_RESERVATION_RUNNER_BINARY`
to the absolute path of the `reservation_runner_parity` example built with
`native-postgres`. Destroy the cluster afterward. This does not prove managed
authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `TRUNCATE` on
  `inventory_reservation_pages`.
- Census stored reservation facts for non-object payloads and array or object
  members, each of which would stall the native group.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the Discovery groups.