# Fulfillment shipment page projection runner

The opt-in `native-postgres` feature runs one leased pass of
`fulfillment-shipment-projection` (source and target Fulfillment, subscription
`fulfillment.fulfillment-shipment-projection` version 1, revision 1, checkpoint
`fulfillment-shipment-projection:fulfillment:v1`, streams under
`fulfillment.`), its leased replay-only recovery and the operator's
blocked-stream retry. Its settings are checked against Fulfillment's
worker-graph contract, `context.json` and the runtime's handler set, and its
statements and binds against the incumbent's text. The host serves it as the
`shipment-page` group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the sixteen handled facts becomes the statements of the
incumbent `buildFulfillmentShipmentProjectionHandlers`, in the pass's
transaction, over the passthrough payload:

1. `fulfillment.shipment.created` upserts the page, records the shipment's
   tenant and seller for postage, and replaces its lines. The tenant is the
   stored fact's. A second creation under another tenant or seller quarantines
   the postage authority and rewrites the page. A repeated creation keeps the
   page's status, label and times.
2. The packing facts move the page to packing, set each line's packed quantity
   and move the page's time.
3. The label facts write the purchased label, the audit of a changed address,
   a refused purchase, a void and its refund. A refund applies only while a void
   is open and, where it names a label, only to that label.
4. Cancelled, dispatched, delivered and returned set the page's status. The last
   two clear its exception.
5. A cancellation conflict keeps the first record of each origin. An exception
   sets the page's current one and keeps a history row for its time.

Each bind is node-postgres's text: a number through `String`, undefined and
null as NULL. The plan is `plan` in `src/lib.rs`; the statements run in
`src/postgres.rs`.

`context.json` resets the group by replay only, so a rebuild re-applies each
fact over the kept rows and truncates nothing. The page, line, exception,
conflict and audit tables are unlogged, so after a crash the replay writes them
again.

## Quarantine

PostgreSQL's permanent rejections and a creation whose `lines` the incumbent
cannot read (anything but an array, or one that holds a null) quarantine the
stream on both sides and write nothing.

The display reference is unique. The incumbent means to retry a collision with
a longer suffix, but its retry runs in the transaction the first attempt
aborted, so it fails and quarantines the shipment. This port tries once and
quarantines the same stream. Two shipments collide only when their ids share
their last eight characters.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object, other than the shipping and address
  snapshots (node-postgres sends a PostgreSQL array literal or `JSON.stringify`
  text);
- a number beyond the double range (`1e400`) in a fact payload, which does not
  parse.

Fulfillment writes none of these. The census before wiring should look for
them.

A timestamp without a zone, or a bare date, is parsed under the session's
`TimeZone` and `DateStyle`. Neither driver sets them, so the worker's native
role and its TypeScript role must not differ in `ALTER ROLE ... SET timezone` or
`datestyle`.

## Evidence and cutover

`shipment-page-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts, with the deployed unique indexes. It compares every column of the
six written tables, the ledger and quarantine through packing, labels, voids and
refunds, address audits, conflicts, exceptions, repeated creations, another
tenant, the filters, handback in both directions, a replay over kept rows,
operator rebuild, PostgreSQL rejections, a colliding reference and handler
throws with their retries, and the stalls. The native checkpoint is pinned
through the receipts; the two sides' checkpoints are not compared.

The group also lists the API's two postage tables
(`fulfillment_postage_label_operations` and
`fulfillment_postage_provider_events`), which no handler writes. The API is a
second writer of `fulfillment_shipment_tenant_resolutions`: a postage
operation quarantines an authority it cannot trust
(`read-model/postage-operation-authority.ts`), which either runner leaves
quarantined.

Buyers' and sellers' shipment screens, packing slips, the label workflow, return
labels and support lookups read these pages, so a stall or handback lag shows
them older shipments and can refuse a label for a shipment that was just
created.
