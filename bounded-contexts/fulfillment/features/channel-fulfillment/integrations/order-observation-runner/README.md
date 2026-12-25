# Fulfillment channel order observation runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`fulfillment-channel-observation-subscription` group (Channels into
Fulfillment, revision 1) under the group lease
`projection-group:fulfillment.fulfillment-channel-observation-subscription`
and the checkpoint `fulfillment-channel-observation-subscription:channels:v1`,
on the shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`. The
worker's host serves it as the group `channel-order`.

Channels reports each order a seller sold on another channel, and each later
change of its status. Every order has one Channel Fulfillment Record stream, whose
id is a digest of the connection, the provider and the order's reference there:

- The first acceptance creates the record with its package plan. A record over
  the event store's payload limit is stored as parts and a header that proves
  them.
- An order over that limit is itself reported in parts, and then by an acceptance
  that counts them and holds the digest of the whole. A part does nothing. The
  acceptance reads its own stream back and goes on with the whole order.
- A cancellation or refund cancels a record that is not labelled yet and flags
  one that is. A record that is cancelled or delivered stays as it is.
- A report whose seller, tenant or lines differ from the record it names, or with
  a line sold through another provider, quarantines the record.
- A report the record already carries appends nothing, so a replay is harmless.

The facts, the stream head, the record's own rows, the ledger row and the
checkpoint commit together or not at all. The record's rows are written by the
`channel-record` runner's `project`, as the incumbent's append runs that
projector in its own transaction.

What does not fit is treated as the incumbent treats it:

- A status change with no record yet, and any read or plan that fails, is
  transient. The group stalls on it and quarantines nothing.
- A line without a sale key, and stored parts whose text is not JSON, quarantine
  the report's stream.
- So does an acceptance that does not directly follow exactly its own parts:
  waiting cannot repair a stored stream, and no record is made of half an order.

The incumbent registers this as a projection whose handler appends, not as a
reaction. The group therefore signals (`Projection::SIGNALS`) and its ledger
records no output position.

The decision is `decide`, `record` and `creation` in `src/lib.rs`, and the
plan is the shared runner's `package_plan`; the append is the shared runner's
`postgres::append`.

## Orders in parts

`whole_order` in `src/lib.rs` rebuilds the order from the acceptance's stream,
which the shared runner reads twice on the pass's source session. `source_prefix`
gives its events, and refuses a gap and another tenant's event. It does not give
the account an event was stored for, which `source_audits` does. Each part must
have the acceptance's: the tenant cannot stand in for it, because Channels stores
every seller's orders under one.

## Further contexts

Creating a record reads three contexts the group is not bound to otherwise
(`Projection::READS`): Ordering's active postage policy, Catalog's resolved
product measures and Inventory's storage locations. Each is read on a session of
its own, opened and closed in that order, so a pass holds at most four sessions.
Each session is read-only and is bound to the configured role and database, which
the host attests. No other report opens one.

A line with a null product id is a card not linked to stock. Catalog is not asked
about it, and is not read at all when no line names a product. A single card
among them is planned at the fixed size `channelPlanLines` gives it; anything
else has no known size, which the record notes as missing measures.

## Differences from the incumbent

- Each fact commits alone, where the incumbent applies up to 100 to a
  transaction: a page of new orders opens many sessions, and could outlast the
  pass and roll back whole. A stall therefore keeps the facts before it.
- A member the incumbent would coerce as JavaScript does, such as a status or a
  product id that is no text, stalls the group.
- A stored part is decoded as strict base64. The incumbent skips what is not
  base64 and then refuses the digest; both read no record from such parts.
- So is a part of an order. If the incumbent's reading of it still has the right
  digest, the incumbent takes the order and this port quarantines the report. It
  does the same with text that only `JSON.parse` accepts, such as half of a
  surrogate pair. Channels writes neither.
- An event before the parts whose payload is not an object stalls the group,
  where the incumbent quarantines the report.
- A record's stream that moves between the read and the append is transient on
  both sides. Here the same pass applies the report again over the moved stream.
- The commit notification for the wake relay is sent only when the worker says
  its own Fulfillment event store would send one, which today it does not. The
  host takes that decision beside the group's socket as
  `NATIVE_HOST_CHANNEL_ORDER_WAKES`. It is not attested: it changes when a
  consumer hears of an event, never what is stored.

## Evidence and cutover

`order-observation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and record runtime on separate
schemas of one disposable database. It compares the target's events except the
ids and times each appender makes for itself, the stream heads, every Fulfillment
table, the ledger, the checkpoints and the quarantine through:

- plans of each kind, incomplete plans, a record stored in parts, and each status
- an order in parts, one whose acceptance comes in a later pass than its parts, and
  the same order reported whole
- handback in both directions
- the commit notification, a lost recovery marker and an operator's rebuild,
  which append nothing again
- a stream that moves under the command, and a ledger write that fails after the
  append and rolls it back
- each report that has to wait: one that arrives before its order, a context that
  cannot be read, one that is not bound, and stored rows no plan can be made from
- each throw, each damage to an order's parts, a retry that is still blocked, and
  one that settles its stream

A census copies the deployed record streams and binds none of the further
contexts: every report it replays must already have its record, and one that has
none fails the census. Before cutover, confirm the group has no blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams`, USAGE on the events' position sequence, and
SELECT, INSERT and UPDATE on `fulfillment_channel_package_pages` and
`fulfillment_channel_fulfillment_record_tenant_resolutions`, beside the grants
every group needs. The further roles need SELECT on
`ordering_postage_policy_pages`, `catalog_resolved_product_measures` and
`inventory_storage_locations`.
