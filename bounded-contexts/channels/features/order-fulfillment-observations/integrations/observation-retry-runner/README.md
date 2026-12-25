# Channels fulfillment observation retry runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`channel-fulfillment-observation-retry` group (target Channels, revision 1): its
Inventory subscription (`inventory.external-channel-sale.recorded`, checkpoint
`channel-fulfillment-observation-retry:inventory:v1`, manifest order 64) and its
Channels subscription (`channels.channel-listing.desired-state-changed` and
`channels.channel-publication-configuration.mapping-review-decided`, checkpoint
`...:channels:v1`, order 65), both under the group lease
`projection-group:channels.channel-fulfillment-observation-retry` on the shared
runner's `run_group_fenced`, `recover_group_fenced` and `retry_group_fenced`. Its
settings are checked against the worker graph and `context.json`, and the
incumbent's statements and decisions are pinned. The native host registers the
group as `observe-retry`, off unless a worker selects it, and serves it only
with the commit wake decision for Channels. This crate has no grant, readiness,
session or serving change.

Each fact names a connection. In the fact's own transaction the runner interprets
that connection's TCGplayer order reads as `interpretConnection` does: the
newest unsettled ones and the next hundred of its sweep, in the order they were
admitted. A read leaves its order accepted, followed, ended, waiting for its sale
or refused, and the seller's open questions about the order are brought up to
date. An accepted order appends
`channels.order-fulfillment-observation.accepted` to its own stream, and a later
change of its status appends `...status-changed`. Everything commits with the
fact's checkpoint and ledger row.

## The scheduled job

The crate also holds `channels-order-fulfillment-observations`, the worker job
that does the same for every TCGplayer connection each minute
(`src/postgres/due.rs`, on the shared runner's `run_job_fenced`). The native host
runs it when `WORKER_NATIVE_JOBS` names it, and no deployed worker does yet. It
reads only what the connector already stored and contacts no provider.

A pass takes the next twenty connections and gives each one two transactions. The
first interprets its reads as above. The second accepts up to a hundred orders
whose cards were not matched to stock, so the seller can pack them:

- An order waits half an hour from its first read for its cards to be matched.
  One whose stock the seller settled by hand does not wait.
- A card nobody linked is described by the newest of the last twenty Live
  inventory reads that has it, or else by the listing it is linked to. While
  neither names it, the order waits a day, and then says its product number.
- An unlinked card is packed where the rest of its order is, or at the
  connection's first location. A connection without a location accepts nothing.
- No stock is taken. A card matched later records its sale by itself, once.

## Grants

- Inventory source and Channels source: SELECT on the event store and its
  position sequence.
- Channels target: SELECT on `channel_connector_inbound_events`,
  `channel_connector_inbound_payloads`, `channel_connections`,
  `channels_connection_facts`, `channels_listing_publication_facts`,
  `channels_inventory_item_facts`, `channels_channel_listing_links`,
  `channel_tcgplayer_row_handovers`,
  `channel_order_lines`, `channel_order_observations`,
  `channel_fulfillment_item_facts` and `channels_ebay_order_lines`; EXECUTE on
  `channel_tcgplayer_listing_sku`; SELECT, INSERT and UPDATE on
  `channel_fulfillment_consumer`, `channel_fulfillment_observations`,
  `channel_fulfillment_orders` and `channel_order_attention`; the event store's
  append grants; and the group's lease, checkpoint, ledger, quarantine, generation
  and marker tables.
- The job needs the same Channels grants without the group's tables, and SELECT on
  `channel_inventory_snapshots` and `channel_inventory_snapshot_rows`. On the
  control plane it needs the job lease and schedule tables.

## Differences from the incumbent

- The ledger names the positions of the events a fact appended. The incumbent's
  leaves them out.
- The incumbent reads a connection's page in a transaction of its own. This runner
  reads it under a savepoint it then rolls back, which gives up the admission lock
  at the same point.
- A question whose lines have no identity in text, or tie on a detail that is
  neither text nor null, stalls the member. The incumbent's comparison throws,
  which quarantines the stream.
- A stored value of a type its column's writer never writes stalls the member.
- A payload that is not an object stalls the member without writing, as the
  incumbent's page read refuses it itself.
- Recovery is the incumbent's `replay-only` rebuild over both subscriptions. It
  runs both members in rounds and settles once neither has a blocked stream.

The job differs in these ways:

- A statement ends after five seconds, the wait for a connection's lock included.
  The pass then fails and the job is tried again at its next interval.
- A pass starts no new half after 20 seconds and is stopped at 40. The next one
  goes on where it left off, which may be a connection's second half, or after
  the connection it was stopped at. The incumbent has no such limit.
- When the lease is lost or a commit fails after a half's work, the next pass goes
  on with what follows that half, and the lost work waits for the round.
- The hundred orders of a connection commit together, as the incumbent's do, so
  they must fit in what is left of the pass.
- A stored value of a type its column's writer never writes fails the pass at that
  connection. What was committed before it stands.

As with the incumbent, a connection that fails ends the pass. The next pass goes
on after it, and meets it again when the round comes back. Each process keeps its
own place in the round, so a restarted worker begins with the first connection.

## Replay

A replay interprets again what is still unsettled, once for each past fact. A
settled read keeps its state, and an accepted order is not appended twice. Each
fact also moves its connection's sweep on by a page. Confirm that the group's
generation is `active` before cutover, because a missing row starts a replay.

## Buyer data

A read holds the buyer's address. The accepted event says `"shipTo": null` as the
incumbent's does, and no error, marker or log line of this crate carries a value
from a read. A native group census has no connection stored, so it interprets no
read and cannot prove the stored ones. Rehearse on a connection whose reads are
known.

## Evidence and cutover

`channel-observation-retry-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's group runner on separate schemas of one disposable
database. It compares the reads, orders, questions, sweep cursors, appended events
with their streams, both checkpoints, the ledger, the quarantine and the counts of
every other table through:

- reads accepted, followed, cancelled, shipped early, waiting, asked about after a
  day, unmapped, refused for each reason, superseded and expired
- a sale whose listing has given its row up since, first, at the same moment as
  another, or exactly when the order was placed
- the order of a question's lines, and a sweep of more than two pages with reads
  admitted meanwhile
- handback in both directions, and facts that concern no TCGplayer connection
- the stalling shapes above, a replay, an operator's rebuild, a quarantined
  connection id and cursor with their retries, and a reset with a blocked stream
  that leaves both rebuilds unfinished

Commit wakes are proven by the shared runner's own tests, not by this spec.

`order-fulfillment-observations-native-runner-parity.db.test.ts` does the same for
the job against the worker's own scheduled runner, on Channels' whole deployed
schema. It also compares the schedule rows and the row count of every table, and
covers the waits, names and locations above, reads that follow an accepted order,
refused lines, the limit of a hundred orders, failed passes, commit wakes, a
handover in both directions and a round of more than two pages with a connection
that keeps failing. The fixture does not reach the time limits; the crate's unit
tests cover where a cut-short pass goes on.

Cutover still needs the runbook's readiness fingerprint, a census of stored facts
and a handback rehearsal, and a check that no stream is blocked.
