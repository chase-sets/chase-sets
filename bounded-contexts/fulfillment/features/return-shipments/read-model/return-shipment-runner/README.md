# Fulfillment return shipment projection runner

The opt-in `native-postgres` feature runs one leased pass of
`fulfillment-return-shipment-projection` (source and target Fulfillment,
subscription `fulfillment.fulfillment-return-shipment-projection` version 1,
revision 1, checkpoint `fulfillment-return-shipment-projection:fulfillment:v1`,
streams under `fulfillment.`), its leased replay-only recovery and the
operator's blocked-stream retry. Its settings are checked against
Fulfillment's worker-graph contract, `context.json` and the runtime's handler
set, and its statements and binds against the incumbent's text. The host serves
it as the `return-shipment` group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the sixteen handled facts becomes the statements of the
incumbent `buildFulfillmentReturnShipmentProjectionHandlers`, in the pass's
transaction, over the passthrough payload:

1. Either version of `requested` upserts the operator and the customer page.
   Over a kept row it restarts the milestones, exceptions, corrections and scan
   count, and keeps the status, label and times. Version 1 names no order lines.
2. The label facts write a purchased, refused or voided label to both pages.
3. Carrier accepted, in transit, delivered, cancelled and expired set both
   pages' status and add a milestone to the operator's.
4. A completed intake records the package as received and ends its exception. A
   correction changes the bin, and every discrepancy's owner and next action,
   where it names them. A repeated scan is counted.
5. An exception sets both pages' current one and adds to the operator's history.
6. A package no return matches has its own page, which a reconciliation links to
   a return.

Each bind is node-postgres's text: a number through `String`, undefined and
null as NULL. JSON is `JSON.stringify`'s, which leaves out an undefined member.
The plan is `plan` in `src/lib.rs`; the statements run in `src/postgres.rs`.

`context.json` resets the group by replay only, so a rebuild re-applies each
fact over the kept rows and truncates nothing.

## Quarantine

PostgreSQL's permanent rejections, a second package in a bin another package
holds, and a missing or null destination, postal address, metadata, intake or
correction, where the incumbent's handler throws, quarantine the stream on both
sides and write nothing.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object, other than the snapshots, package
  requirements, order lines, intake, correction and evidence (node-postgres
  sends a PostgreSQL array literal or `JSON.stringify` text);
- a number beyond the double range (`1e400`) in a fact payload, which does not
  parse.

Fulfillment writes none of these. The census before wiring should look for
them.

A timestamp without a zone, or a bare date, is parsed under the session's
`TimeZone` and `DateStyle`. Neither driver sets them, so the worker's native
role and its TypeScript role must not differ in `ALTER ROLE ... SET timezone` or
`datestyle`.

## Evidence and cutover

`return-shipment-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares every column of the three written tables, the ledger
and quarantine through labels, scans, exceptions, intake and its corrections,
unmatched packages, both request versions and a repeated request, the filters,
handback in both directions, a replay over kept rows, operator rebuild,
PostgreSQL rejections and handler throws with their retries, and the stalls. The
native checkpoint is pinned through the receipts; the two sides' checkpoints are
not compared.

The group also lists `fulfillment_return_shipment_provider_events`, the API's
carrier webhook ledger, which no handler writes.

The customer's and operator's return screens, the facility's intake queue and
metrics, the match of carrier tracking to a return and the return deadlines read
these pages, so a stall or handback lag shows them an older return and can leave
a carrier scan of a return that was just labelled unmatched.
