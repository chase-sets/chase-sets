# Payments Fulfillment dispute evidence source runner

The opt-in `native-postgres` feature runs one leased pass of
`payments-fulfillment-dispute-evidence-source-projection` (source
Fulfillment, target Payments, subscription
`payments.fulfillment-dispute-evidence-source-projection` version 1, revision
1, checkpoint
`payments-fulfillment-dispute-evidence-source-projection:fulfillment:v1`),
its leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Payments' worker-graph contract and
`context.json`, and its handlers against the incumbent's text. This crate has
no worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Fulfillment shipment fact becomes the one statement of
the incumbent `buildPaymentsFulfillmentDisputeEvidenceProjectionHandlers`:

- `created` upserts the shipment's order, buyer, seller, destination and
  lines at status `created`, stamped with its creation time. A re-creation
  keeps the status, method, carrier, tracking and times.
- `label-attached` records the method, carrier, tracking and time.
- `dispatched` records the time.
- `delivered` replaces the order, buyer and destination, keeps the label's
  tracking unless the fact carries one, and records the time.
- `cancelled` and `returned` set the status and time.

The destination and lines are sent as `JSON.stringify(member ?? null)` and
`JSON.stringify(member ?? [])` for the `jsonb` placeholders, so a missing
destination is JSON `null`, not SQL NULL, and any other parsed value renders
as JavaScript renders it. No handler throws on an object payload.
PostgreSQL's rejections (a missing id, a time that is not a time) quarantine
the stream on both sides and write nothing. The plan is `plan` in
`src/lib.rs`; the statement runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows, as the incumbent's does. An update
that arrived before its shipment's creation touched nothing the first time;
a replay applies it to the kept row, on both sides.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A scalar member bound as an array or object stalls the group rather than send
  a different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. Fulfillment writes
  none.

## Evidence and cutover

`payments-dispute-evidence-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Fulfillment facts. It compares every column of the table
as the server renders it, the checkpoint, the ledger and quarantine through:

- every status, a delivery that keeps the label's tracking, a re-creation
  that keeps its status, a label before creation, number and boolean members,
  missing, false and text JSON members, an offset time
- a creation on a foreign stream and the type filter
- handback in both directions, replay in place and operator rebuild
- rejections (two invalid times, a number time, a missing order and seller)
  with their retries
- a replay that stops on blocked streams

The group is not required during bootstrap. Its cutover still needs the
runbook's readiness fingerprint and handback rehearsal like any other group.
