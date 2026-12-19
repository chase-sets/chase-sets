# Pricing fulfillment input projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-fulfillment-input-projection` (source Fulfillment, target Pricing,
subscription `pricing.fulfillment-input-projection` version 1, revision 1,
checkpoint `pricing-fulfillment-input-projection:fulfillment:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Pricing's worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statements against the
incumbent's handler text. This crate has no worker selection, grant,
readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Fulfillment fact becomes the statements of the incumbent
`buildPricingFulfillmentInputProjectionHandlers`, in its order:

- `fulfillment.shipment.created` deletes the shipment's signal lines, then
  upserts each of `data.lines` as awaiting package with the shipment's order,
  stamped with the payload's `createdAt` (not the stored fact's time).
- `fulfillment.shipment.delivered` and `fulfillment.shipment.returned` set
  the status, its time and `updated_at` on every line of the shipment.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, and a number or boolean as its `JSON.stringify` text, so
PostgreSQL parses quantities and times the same way on both sides.

The incumbent's `for (const line of data.lines)` is followed as JavaScript
runs it. An array yields its elements, and a string yields its code points.
A primitive or array line reads no member, so it binds nulls that PostgreSQL
rejects. Anything else throws after the delete, and a null line throws when
its members are read. A throw quarantines the stream on both sides and rolls
the fact back, as do PostgreSQL's rejections (a missing id or time, a
fractional or zero quantity). The plan is `plan` in `src/lib.rs`; the
statements run in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group at that statement
  rather than send a different text: node-postgres sends a PostgreSQL array
  literal, or the object's `JSON.stringify` text in its jsonb key order.
  Fulfillment writes none.

## Evidence and cutover

`pricing-fulfillment-input-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Fulfillment facts. It compares the table (times as the
server renders them), the checkpoint, the ledger and quarantine through:

- number and text quantities, a shipment without lines and an offset time
- a re-creation that drops a line and clears its delivery, a return before
  creation, delivery and return
- a creation on a foreign stream and the type filter
- handback in both directions, replay in place and operator rebuild
- throws (null and string lines, a null line after a valid one) and
  rejections (fractional and zero quantities, a missing creation time) with
  their retries
- a replay that stops on blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
