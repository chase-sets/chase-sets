# Settlement payout readiness projection runner

The opt-in `native-postgres` feature runs one leased pass of
`settlement-payout-readiness-projection` (source and target Settlement,
subscription `settlement.settlement-payout-readiness-projection` version 1,
revision 1, checkpoint `settlement-payout-readiness-projection:settlement:v1`,
streams under `settlement.`), its leased truncating reset-and-replay recovery
and the operator's blocked-stream retry. Its settings are checked against
Settlement's worker-graph contract, `context.json` and the API's handler set,
and its statement against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `settlement.payout-readiness.recorded` fact becomes the
upsert of the incumbent `buildPayoutReadinessProjectionHandlers`, guarded by
the stored stream version, with the values node-postgres would bind, sent as
text: a string as itself, a number or boolean through `String`, undefined
and null as NULL. The two requirement lists bind `JSON.stringify` of an
array, else `[]`; the onboarding, capability, destination, dashboard and
collector members take the incumbent's `??` defaults, which keep a falsy
value such as `""`. The version is the fact's `streamVersion`.

The plan is `plan` in `src/lib.rs`. The incumbent's handler reaches no throw
of its own; PostgreSQL's rejections (a NOT NULL or type failure) quarantine
the stream on both sides.

The reset is the group's `truncate-owned-tables` over its one table, through
the shared runner's `truncate_owned_tables`; a foreign key into it from
outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.
- The requirement lists can list object members in a different order from
  the incumbent's `JSON.stringify`; the jsonb column does not keep member
  order.

## Evidence and cutover

`payout-readiness-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate databases over the same stored facts. It
compares the pages, the checkpoint, the ledger and quarantine through full
and minimal records, stale redeliveries, handback in both directions,
truncate and replay, operator rebuild, PostgreSQL rejections and retries, and
the stalls. Before wiring, census the stored readiness facts for the stalling
shapes above: one such fact stalls the group until a handback.
