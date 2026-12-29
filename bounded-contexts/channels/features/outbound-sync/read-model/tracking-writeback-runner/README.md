# Channels tracking write-back projection runner

The opt-in `native-postgres` feature runs one leased pass of
`channel-tracking-writeback` (source Fulfillment, target Channels,
subscription `channels.channel-tracking-writeback` version 1, revision 1,
checkpoint `channel-tracking-writeback:fulfillment:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Channels' worker-graph contract and `context.json`, and its
statements and rules against the incumbent's source text. This crate has no
worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. This crate queues the work of the incumbent
`buildTrackingWriteBackProjectionHandlers` and contacts no channel: the
seller's extension claims a TCGplayer write-back, and the worker's own job
sends an eBay shipment.

- A dispatched production package queues one row for each order that is
  pending on a paired channel: a TCGplayer write-back, with tracking or
  without, or a tracked eBay shipment. A queued retry adds one row for its
  order.
- Only USPS, UPS and FedEx tracking is sent. A letter without tracking goes to
  TCGplayer alone.
- A TCGplayer order, by letter or parcel, carries the buyer's message once. The
  pass takes the incumbent's advisory lock for the order, looks for a message
  already queued or sent, then renders the seller's saved template or the
  default. A disabled or broken template, or a missing tracking page, sends
  none. A letter's payload is version 2 and a parcel's version 1; both keep the
  page's link.
- An eBay retry keeps the lines and shipping day of the order's first row in
  the package.
- Both inserts are `ON CONFLICT (operation_id) DO NOTHING`, and the id comes
  from the kind, connection and try, so a repeated fact changes nothing.

What the incumbent throws on quarantines the stream here too: a part that is
missing, empty, not text or over 512 UTF-16 units, a tracking page outside
EasyPost's own host, orders or packed lines that cannot be iterated, a null
order or packed line, and anything the tables refuse. The plan is `plan` in `src/lib.rs`; the reads and writes run in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares: the rows hold
claims and outcomes no event carries. A replay adds the rows that are missing
and leaves the others alone. Channels
exempts both tables from retention, because a replay would queue the work of a
removed row again, here as in the incumbent.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- An array or object as the seller's account, the time, an eBay order's
  tracking number or one of its ids, an array, object or text as a packed
  quantity, and an array as a line id stall the group without writing. The
  incumbent would pass them on as JavaScript coerces them, or quarantine the
  package if this or a later order in it throws. Fulfillment's contract types
  none of them so.
- An eBay line id is read with `serde_json`, which refuses a few texts that
  `JSON.parse` accepts, such as an unpaired surrogate escape or a number too
  large for a double. Such a line counts as unnamed. The ids Channels writes
  hold only text.

## Evidence and cutover

`channel-tracking-writeback-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Fulfillment facts. It compares both tables except eBay's
two insert-time clocks, the checkpoint, the ledger and quarantine through:

- each channel, message rule and order that is passed by, for parcels and
  letters, and the type filter
- retries after a refused, an accepted and an unconfirmed write-back, and a
  repeated try
- handback in both directions
- a coerced member, which stalls the native pass alone
- replay in place over claimed rows and a letter queued as version 1, with one
  of each kind removed, and operator rebuild
- throws and a table refusal with their retries, and a replay that stops on
  blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group. Its writer needs SELECT and INSERT on
`channel_tracking_writeback_operations` and `channels_ebay_shipments`, and
SELECT on `channels_connection_shipped_message_settings`.
