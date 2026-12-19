# Support return label source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`support-return-label-source-projection` (source Fulfillment, target
Platform Operations, subscription `support.return-label-source-projection`
version 1, revision 1, checkpoint
`support-return-label-source-projection:fulfillment:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Platform Operations' worker-graph contract and
`context.json`, and its handlers against the incumbent's text. This crate has
no worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Fulfillment return shipment fact becomes the one
statement of the incumbent `buildSupportReturnLabelSourceProjectionHandlers`:

- `requested.v1` and `requested.v2` upsert the support request's return
  shipment, cost payer and deadlines at `requested` with a `pending` label.
  A repeated request keeps the status, label and tracking.
- `label-ready.v1` records the tracking, label document, postage and time,
  sets `ready-to-ship` and clears a failure.
- `label-purchase-failed.v1` and `label-voided.v1` set the label status; a
  void clears the label document.
- `carrier-accepted.v1`, `in-transit-recorded.v1`, `delivered.v1`,
  `cancelled.v1` and `expired.v1` advance the status with their own time.

Every bind is a member as node-postgres sends it or a literal status. No
handler throws on an object payload. PostgreSQL's rejections (a missing cost
payer, a time that is not a time, a fractional postage amount, a second
request for a return shipment) quarantine the stream on both sides and write
nothing. The plan is `plan` in `src/lib.rs`; the statement runs in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows, as the incumbent's does. An update
that arrived before its request touched nothing the first time; a replay
applies it to the kept row on both sides.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. Fulfillment writes
  none.

## Evidence and cutover

`support-return-label-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Fulfillment facts. It compares every column of the table
as the server renders it, the checkpoint, the ledger and quarantine through:

- both request versions, a repeated request, every label fact and milestone,
  a cancellation before the request, a number cost payer, offset times and a
  zero postage amount
- a request on a foreign stream and the type filter
- handback in both directions, replay in place and operator rebuild
- five rejections with their retries
- a replay that stops on blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
