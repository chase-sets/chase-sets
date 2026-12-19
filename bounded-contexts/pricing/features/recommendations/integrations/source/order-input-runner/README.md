# Pricing order input projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-order-input-projection` (source Ordering, target Pricing,
subscription `pricing.order-input-projection` version 1, revision 1,
checkpoint `pricing-order-input-projection:ordering:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Pricing's worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statements against the
incumbent's handler text. This crate has no worker selection, grant,
readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Ordering fact becomes the statements of the incumbent
`buildPricingOrderingInputProjectionHandlers`, in its order:

- `ordering.order.created` deletes the order's signal lines, then upserts
  each of `data.lines` as pending payment with the order's buyer and seller.
- `ordering.order.cancelled` and `ordering.order.ready-for-fulfillment-recorded`
  set the status and its time on every line of the order.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, and a number or boolean as its `JSON.stringify` text, so
PostgreSQL parses prices and quantities the same way on both sides.

The incumbent's `for (const line of data.lines)` is followed as JavaScript
runs it. An array yields its elements, and a string yields its code points.
A primitive or array line reads no member, so it binds nulls that PostgreSQL
rejects. Anything else throws after the delete, and a null line throws when
its members are read. A throw quarantines the stream on both sides and rolls
the fact back, as do PostgreSQL's rejections (a missing id, a fractional or
zero quantity). The plan is `plan` in `src/lib.rs`; the statements run in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group at that statement
  rather than send a different text: node-postgres sends a PostgreSQL array
  literal, or the object's `JSON.stringify` text in its jsonb key order.
  Ordering writes none.

## Evidence and cutover

`pricing-order-input-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Ordering facts. It compares the table (prices and times
as the server renders them), the checkpoint, the ledger and quarantine
through:

- text and number prices and quantities, a price PostgreSQL rounds, and an
  order without lines
- a re-creation that drops a line, a cancellation before creation, readiness
  and cancellation
- a creation on a foreign stream and the type filter
- handback in both directions, replay in place and operator rebuild
- throws (null and string lines, a null line after a valid one) and
  rejections (fractional and zero quantities) with their retries
- a replay that stops on blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
