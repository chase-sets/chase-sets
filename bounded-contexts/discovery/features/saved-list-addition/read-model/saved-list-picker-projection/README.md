# Saved List picker projection

This is the Discovery-owned mutation plan for the nine Collections facts in
`discovery-saved-list-picker-projection:collections:v1`. The subscription, schema
and TypeScript worker registrations are unchanged. The plan returns a fixed
statement and typed parameters; it cannot execute SQL, change the checkpoint,
or read or modify a Collections database.

The existing `integrations/collections/projection.test.ts` compares those
statements and parameter values against the incumbent projector over synthetic
events. Set `DISCOVERY_SAVED_LIST_PICKER_PROJECTION_PARITY_BINARY` to the absolute
path of the compiled `projection_parity` example to enable that comparison.

Line additions and removals are relative mutations, not individually idempotent.
Before replacing the worker, verify the owned writer transaction binds mutation
and checkpoint advancement together and preserves the replay/rebuild and rollback
contract on disposable PostgreSQL. The statement comparison is not that proof.

The sibling `saved-list-picker-projection-transaction.db.test.ts` prepares that
proof with the actual Discovery subscription and synthetic Collections events.
For a separately authorized run it requires the dedicated literal-loopback PG18
fixture URL, external marker and exact compiled probe in
`DISCOVERY_PICKER_TX_PARITY_URL`, `DISCOVERY_PICKER_TX_PARITY_MARKER` and
`DISCOVERY_PICKER_TX_PARITY_BINARY`. It refuses to create schemas unless the
fixture login owns a fresh marked database and is not a superuser. Without these
settings only the provider-free controls run. The case replaces the handler
inside the existing transaction runner, not the production worker or connector.
