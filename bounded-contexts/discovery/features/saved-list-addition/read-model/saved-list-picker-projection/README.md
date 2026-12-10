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
