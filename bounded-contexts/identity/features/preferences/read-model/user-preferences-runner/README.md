# Identity user preferences projection runner

The opt-in `native-postgres` feature runs one leased pass of
`identity-user-preferences-projection` (source and target Identity,
subscription `identity.identity-user-preferences-projection` version 1,
revision 1, checkpoint `identity-user-preferences-projection:identity:v1`,
streams under `identity.`), its leased truncating reset-and-replay recovery
and the operator's blocked-stream retry. Its settings are checked against
Identity's worker-graph contract, `context.json` and the API's handler set,
and its statement against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `identity.user-preferences.updated` fact becomes the
upsert of the incumbent `buildUserPreferencesProjectionHandlers`, with the
values node-postgres would bind, sent as text: a string as itself, a number
or boolean through `String`, undefined and null as NULL. The last value is
the fact's recorded time, `event.timing.recordedAt`. The upsert has no
version guard, so the last applied fact for a user wins on both sides.

The plan is `plan` in `src/lib.rs`. The incumbent's handler reaches no throw
of its own; PostgreSQL's rejections (a NOT NULL failure) quarantine the stream
on both sides.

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

`user-preferences-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the rows, the checkpoint, the ledger and
quarantine through full records, numbers and booleans bound as text, updates
from two streams for one user, handback in both directions, truncate and
replay, operator rebuild, PostgreSQL rejections and retries, and the stalls.
Before wiring, census the stored preferences facts for the stalling shapes
above: one such fact stalls the group until a handback.
