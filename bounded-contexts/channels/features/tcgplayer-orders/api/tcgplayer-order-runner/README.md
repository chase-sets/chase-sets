# Channels TCGplayer order runner

The opt-in `native-postgres` feature runs one pass of `channels-tcgplayer-orders`,
the worker job that takes the orders a seller's connector read from TCGplayer out
of the seller's stock. It runs on the shared runner's `run_steps_fenced` under the
job's own lease and schedule row, so it and the TypeScript worker never run the
job at the same time. The native host runs it when `WORKER_NATIVE_JOBS` names it,
and no deployed worker does yet. It reads what the connector already stored and
contacts no provider.

## A pass

A pass does two things, and a failure of one does not keep the other from its
turn:

1. It publishes up to a hundred withdrawals that disconnected sellers left. Each
   is deleted in the transaction that appends its
   `channels.seller-market-evidence.withdrawn` event, which names a pseudonym. One
   that was published before and is queued again only leaves the queue.
2. It gives the twenty TCGplayer connections that waited longest their turn, one
   after the other.

In its turn, a connection is claimed for two minutes and its next hundred stored
events are kept with its cursor. Then up to a hundred unfinished orders and pull
summaries are interpreted one at a time:

- A line is compared with what was recorded for it before, with the order's other
  reads and with what the seller answered. An order of the seller's history also
  obeys the connection's cutoff.
- A line to be sold finds its item by its SKU. The item, its location and the listing
  are committed before Inventory is asked, so an attempt that stops there is made again
  with the same sale, and Inventory returns the one it has.
- `chase-sets-inventory-channel-sale-recorder` takes the units out of stock, and the
  sale is remembered here.
- The first read that says TCGplayer cancelled the order has the same crate tell Inventory
  of every sale any read of it began, before the read is settled. A sale that is finished
  after such a read arrived is told of right after it is made, before it is remembered here.
  Inventory keeps one cancellation for a sale, so a stop in between only repeats it. The
  listing gets its units back from that event. Stock does not.
- What the order says in the end, the seller's open questions about it and the
  state of its pull commit together.

An order that fails is set back: `failed_at` keeps when, and a later pass tries it again
after the connection's other orders. Its own later reads wait behind it, because an
order's first read is its sale. When more is waiting than a pass takes, one place in five
is kept for what was set back, so it is still tried. Once begun, it stays `processing` and
takes no answer from the seller. After five failures, or when a failure cannot be noted,
the connection's turn ends and the rest waits for the next pass. The other connections
still have theirs.

The result counts the connections listed (`due`), those whose turn went without a
failure (`ran`), and the orders and summaries interpreted with the withdrawals published
(`acted`). It names what failed: a read as `<connection>.<sequence>` of its
observation, a connection that could not have its turn by its ID, and the withdrawals as
`evidence-withdrawals`. The code is `record-refused` for data the pass does not take,
`record-unavailable` for a database that did not do what it was asked, and `claim-lost`
when another pass took the connection over. A pass with a failure is not recorded as
completed, and runs again when it is next due. A lost lease, or a commit in Channels that
is not confirmed, still ends the whole pass.

## Grants

The host names three databases beside the control plane: Channels', Inventory's
and Marketplace's. The parity spec grants exactly these:

- Channels: SELECT on `channel_connections`, `channels_connection_facts`,
  `channels_listing_publication_facts`, `channels_inventory_item_facts`,
  `channels_channel_listing_links`, `channel_tcgplayer_row_handovers`,
  `channel_connector_inbound_events`, `channel_connector_inbound_payloads`,
  `channel_ready_to_ship_canaries`, `channel_order_absorption`,
  `platform_policy_documents`, `channel_fulfillment_observations` and
  `channels_ebay_order_lines`; SELECT, INSERT and UPDATE on
  `channel_order_consumer`, `channel_order_observations`, `channel_order_pulls`,
  `channel_order_attention` and `event_store_streams`; SELECT and INSERT on
  `channel_order_lines`, `channel_recorded_sale_receipts` and
  `event_store_events`; SELECT, UPDATE and DELETE on
  `channel_seller_market_evidence_pending_withdrawals`; and USAGE on
  `event_store_events_global_position_seq`.
- Inventory and Marketplace: those of the sale recorder, in its README.
- Control plane: SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
  `platform_control_lease_fencing_tokens`; SELECT, INSERT and UPDATE on
  `platform_scheduled_runners`.

## Differences from the incumbent

- A pass starts no connection or order after 20 seconds and no sale after 40, tells
  Inventory of no sale that was cancelled before after 40 either, and
  is stopped at 60. An order it had no time for stays `processing`, and the next
  pass goes on with it. A statement ends after five seconds. The incumbent has no
  such limits.
- A connection's claim and the page it keeps commit together. The incumbent
  commits the claim first.
- Three records the incumbent admits are kept as invalid: a time whose zone moves
  it out of the years 0 to 9999, a `filter` or `unknownReason` that is a list of one
  known word, and `records` that is not an array. The composer of these records
  writes none of them.
- Another read of the same order whose record is not one of an order counts as
  one that sold something else, so this read records no new sale.
- A host with a commit wake context is told of the withdrawals' events too. The
  incumbent wakes nobody for them, so their readers find them at their next poll.
- An error is a fixed code.
- A stored observation this crate cannot read fails alone, as an order whose sale fails
  does.

What a failure ends, and what waits for the next pass, is otherwise as the incumbent has
it, so both leave the same rows.

## Buyer data

An order record holds an order number, a time and what was sold for how much. It
names no buyer. No error or log line of this crate carries a value from a record.

## Evidence and cutover

`tcgplayer-orders-native-runner-parity.db.test.ts` runs the example binary beside
the worker's own scheduled runner, each over its own copy of Channels', Inventory's
and the control plane's deployed schemas in one disposable database. After every
turn it compares each table a pass writes to, the row count of every other table,
the stored events with their contexts, the schedule rows and the commit wakes, and
the receipts at its end name what each turn did. It covers:

- sales in full, in part, of nothing left and beside open orders, late ones, and
  lines with no link, two links, another seller's item or no location
- a sale key that is another sale's, a changed or superseded order, a cancelled
  one, an order of the seller's history on either side of the cutoff and of a stock
  count, and what the seller answered about each
- pulls that are complete, incomplete for each reason, and a canary
- unreadable and expired records, a policy that cannot be read, and stock reserved
  by a repricing request that ended either way or is still open
- a claim held by another pass, a lease lost between two orders and during a sale,
  a statement refused in each of Channels' and Inventory's transactions, and an
  attempt by one runtime finished by the other
- orders that fail beside others of the same connection and of another, with later reads
  of the same order, five of them in one turn, one tried again while more than a hundred
  others wait, one whose records cannot be read, and one whose own row cannot
- more than a hundred events, orders and withdrawals, more than twenty connections,
  a pass cut short, and both runtimes at once, after which each order is sold once

The unit tests pin the incumbent's statements, schedule and decisions, and compare
the pure rules with answers taken from the incumbent.

Cutover needs the three databases' bindings and the grants above.
