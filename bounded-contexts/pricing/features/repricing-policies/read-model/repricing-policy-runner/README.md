# Pricing repricing policy projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-repricing-policy-projection` (source and target Pricing,
subscription `pricing.pricing-repricing-policy-projection` version 1,
revision 1, checkpoint `pricing-repricing-policy-projection:pricing:v1`,
streams under `pricing.`), its leased replay-only recovery and the operator's
blocked-stream retry. Its settings are checked against Pricing's worker-graph
contract, `context.json` and the repricing policies runtime's handler set,
and its statements against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the one statement of the incumbent
`buildRepricingPolicyProjectionHandlers` with the values node-postgres would
bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL, and an array as the literal
node-postgres's `arrayString` writes (NULL elements, nested braces, every
other element quoted with backslash escapes).

- `created` inserts the policy as active with its scope columns, exclusions,
  rules, daily limit and creation time, and does nothing over an existing
  policy. It reads the policy id from the payload, not the stream.
- `revised` sets the name, scope columns, exclusions, rules, daily limit,
  revision time and authoring intent of the policy the stream names.
- `paused`, `resumed` and `deleted` set the status and updated time of the
  policy the stream names.

The scope becomes its kind and either category ids or listing ids, as
`scopeColumns` returns them; an unrecognized or missing scope throws, as
does a stream outside `pricing.repricing-policy-` for every handler but the
creation. Both quarantine the stream. `rules` binds `JSON.stringify` of the
member into jsonb (undefined binds NULL, null the JSON text `null`), and the
authoring intent binds its `JSON.stringify` only when it is truthy. jsonb
normalizes member order and number spelling, so neither reaches the row.
PostgreSQL's rejections (a malformed array literal, a fraction for the
integer limit, a time it cannot parse) quarantine the stream on both sides.
The plan is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares: a creation
does nothing over an existing row and every other write sets its columns, so
a replay in order converges over the kept rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- An object bound as text, directly or as an array element, stalls the group
  without writing rather than being applied. The incumbent writes its
  `JSON.stringify` text in its jsonb key order, which this port does not
  reproduce, so the group needs a handback to pass it.

## Evidence and cutover

`repricing-policy-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the table, the checkpoint, the ledger and
quarantine through every handler, array quoting with null and numeric
elements, truthy and falsy intents, JSON null rules, a repeated creation, an
unknown policy, a creation on another stream, handback in both directions,
replay in place, operator rebuild, the handlers' throws, PostgreSQL
rejections and retries, the object stalls with their handback and a replay
that stops on blocked streams. Before wiring, census the stored policy facts
for object members bound as text: one such fact stalls the group until a
handback. The cutover needs the runbook's readiness fingerprint and handback
rehearsal like any other group.
