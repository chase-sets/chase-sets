# Catalog attention dismissal projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-attention-dismissal-projection` (source and target Catalog,
subscription `catalog.catalog-attention-dismissal-projection` version 1,
revision 1, checkpoint `catalog-attention-dismissal-projection:catalog:v1`,
streams under `catalog.`), its leased truncating reset-and-replay recovery and
the operator's blocked-stream retry. Its settings are checked against
Catalog's worker-graph contract, `context.json` and the API's handler set,
and its statements against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the write of the incumbent
`buildCatalogAttentionDismissalProjectionHandlers`, with the values
node-postgres would bind, sent as text: a string as itself, a number or
boolean through `String`, undefined and null as NULL.

- `catalog.attention-item.dismissed` upserts the parked item as dismissed
  with no deferral time.
- `catalog.attention-item.deferred` upserts it as deferred with its
  `deferredUntil`.
- `catalog.attention-item.restored` deletes it.

The upsert's last value is the fact's recorded time,
`event.timing.recordedAt`. There is no version guard, so the last applied
fact for an item wins on both sides. The incumbent's handlers reach no throw of
their own; PostgreSQL's rejections (a NOT NULL or timestamp failure)
quarantine the stream on both sides. The plan is `plan` in `src/lib.rs`.

The reset is the group's `truncate-owned-tables` over its one table, through
the shared runner's `truncate_owned_tables`; a foreign key into it from
outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.

## Evidence and cutover

`attention-dismissal-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored facts. It compares the rows, the checkpoint, the ledger
and quarantine through dismissal, deferral, restoration and re-parking,
numbers and booleans bound as text, a restoration of an unknown item,
handback in both directions, truncate and replay, operator rebuild,
PostgreSQL rejections and retries, and the stalls. Before wiring, census the
stored dismissal facts for the stalling shapes above: one such fact stalls
the group until a handback.
