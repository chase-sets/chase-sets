# Pricing Forecast Ledger projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-forecast-ledger-projection` (source and target Pricing, subscription
`pricing.pricing-forecast-ledger-projection` version 1, revision 1,
checkpoint `pricing-forecast-ledger-projection:pricing:v1`, streams under
`pricing.`), its leased replay-only recovery and the operator's
blocked-stream retry. Its settings are checked against Pricing's worker-graph
contract, `context.json` and the forecast ledger runtime's handler set, and
its statement against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `pricing.repricing-policy.evaluated` fact becomes the one
insert of the incumbent `buildForecastLedgerProjectionHandlers`: the entries
`pricedLedgerEntries` derives from the payload, bound column by column as the
arrays node-postgres sends for `unnest`, with `ON CONFLICT (entry_id) DO
NOTHING`. An evaluation that prices nothing writes nothing.

- A listing trace with a truthy `anchor.goal` whose outcome is `changed` or
  whose skip reason is `within-tolerance`, and whose target is not null,
  gives an incumbent entry. A shadow whose `skipped` is exactly null and whose
  target is not null gives a shadow entry. An absent target is not null, so
  it binds NULL and PostgreSQL refuses it, as for the incumbent.
- Entry ids are the incumbent's `join(":")` and template text: an absent or
  null part joins as empty, while the goal's `${goalId}@${goalVersion}` renders
  `undefined` and `null`. Numbers render as JavaScript's `String`.
- Each column is node-postgres's `arrayString`: NULL for undefined and null,
  every other element quoted with backslash escapes. Forecasts bind
  `JSON.stringify(forecasts ?? {})` into jsonb, which normalizes member order
  and number spelling.
- The derivation throws, and the stream is quarantined, when `listings` is not
  an array, a trace or shadow entry is null, or a trace's `shadow` is present
  but not an array. PostgreSQL's rejections (a NOT NULL column, a fractional
  or out-of-range integer, an unparseable time or number, a negative
  quantity) quarantine the stream on both sides.

The plan is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`,
checked for its placeholder count and the array types sent as text.

The group's reset is replay-only, as `context.json` declares: an entry is
written once and a replayed evaluation does nothing over it, so a replay in
order converges over the kept rows.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies the fact, or quarantines it when it throws or
PostgreSQL refuses the statement. A throw anywhere in the evaluation still
quarantines it natively, as it would before the incumbent binds anything.

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object or array rendered into an entry id (JavaScript gives
  `[object Object]`, the joined elements, or a throw for an object with its
  own `toString` member).
- An object or array as a column element (node-postgres sends an object's
  `JSON.stringify` text in JavaScript's member order and an array as a nested
  literal, which `unnest` flattens).
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

The repricing engine writes none of these. The census before wiring should
look for them.

## Evidence and cutover

`forecast-ledger-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column of the table (times as stored
text), the ledger and quarantine through incumbent and shadow entries, quoting
and JavaScript rendering, repeated and duplicate entries, an evaluation that
prices nothing, handback in both directions, replay-only recovery, an
operator rebuild, the derivation's throws, PostgreSQL rejections with their
retries, and the object and array stalls with their handback. The cutover
needs the runbook's readiness fingerprint and handback rehearsal like any
other group. The group is not required during bootstrap; its readers are the
forecast ledger's own queries in `queries.ts`.

An `evaluatedAt` without a time zone is read in the writing session's
`TimeZone`, on both sides. Before handoff, confirm the native target role and
the incumbent's pool resolve the same `TimeZone` default.