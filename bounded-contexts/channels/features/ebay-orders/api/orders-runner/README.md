# eBay orders

The opt-in `native-postgres` feature runs one pass of `channels-ebay-orders`, the worker job
that keeps a seller's stock and their eBay sales in step. Every minute it tells eBay which
orders shipped, sends listings again whose last change failed, and reads what each seller
sold so that Inventory hears of every sale.

This crate selects nothing. The worker's native host runs the job when `WORKER_NATIVE_JOBS`
lists it, which is empty by default. The host calls `chase_sets_channels_ebay::keep` with the
eBay application and the credential keyring before the first pass, and names the databases of
`inventory` and `marketplace` (`FURTHER`). Without an application there is nothing to do, as
in the incumbent. It and the TypeScript worker hold the same job lease and schedule row, so
they never run it at the same time.

## A pass

Its three parts run side by side, so a slow one never delays the others. No transaction is
open while eBay is asked.

1. Shipments: up to five at once. Each is claimed for three minutes. eBay is asked whether it
   already lists the tracking number, and told of the shipment only if it does not. How that
   ended is appended for Fulfillment as `channels.tracking-writeback.reported`.
2. Listings: one whose last change failed is sent again after six hours, or after five
   minutes where nobody knows whether eBay took it. One whose change eBay refused as invalid
   goes at once when nothing of its item is left: every pass sends it until ten minutes after
   the stock last changed, then every six hours. One held back for a sale is looked at when it
   is due. What sold long ago is kept as a count.
3. Orders: one seller after another. A seller is claimed for three minutes and a stretch of up
   to two days of orders is read. Each sale of stock managed here is recorded by
   `chase-sets-inventory-channel-sale-recorder`, with the listing it was sold from where that
   is still known. After them, the same crate tells Inventory of up to 500 recorded sales
   that eBay cancelled since, so the listing gets its units back. A line that is cancelled
   when it is first read was never recorded, and is not told of. Once every sale up to now is
   known, the orders eBay still waits for are read, and those that can be prepared here are
   handed to Fulfillment.

   A card that was added from its eBay listing sells through that listing too, which nobody
   manages here. Its first sale, or one from up to a day before it was added, links the listing
   to the card. The link has ended from the start, so nothing at eBay is changed through it. A
   sale since the card was added is recorded where the sales still open come to exactly the
   stock there is. Otherwise, or while an earlier question about the card is open, the seller is
   asked whether it was counted. Every sale of such a listing says that the card sold at eBay,
   until the seller answers or a listing check sees the listing for sale again.

The result counts the sellers, shipments and listings taken up (`due`), those that did not
fail (`ran`) and those that came to something (`acted`). A pass in which one failed is not
recorded as completed. The others still have their turn.

## When a pass ends early

- That a sale is about to be recorded is stored before Inventory is asked, and Inventory keeps
  one sale per key. The next pass asks again and gets the sale Inventory has.
- Inventory is told of a cancelled sale before the line says so, and keeps one cancellation for
  a sale. The next pass tells it again and nothing changes.
- eBay may have taken a shipment whose answer was lost. The next claim finds its tracking
  number there and does not tell eBay again.
- Sending a listing again and letting its lane go are two transactions. After the first, the
  next pass only does the second.
- A claim that is left behind lapses after three minutes.
- How a shipment ended is recorded while its claim stands, even where the worker lost the
  job's lease meanwhile. Nothing else is written without the lease.

## What it decides

- A pass ends by 60 seconds. New work begins until 25 seconds, the list of open orders until
  35, what eBay is asked ends by 45 and sales are begun, or told of as cancelled, until 50. A
  seller whose sales were cut off by time is due again at once.
- So a stretch of a seller's orders has between 20 and 45 seconds to be read, where the
  incumbent allows 90. One that takes longer is `unavailable`, and is read again after a
  longer wait each time.
- A statement ends after five seconds.
- A lost claim ends the seller's turn at once.
- Without an application the job is not due.
- A host with a commit wake context is told of this job's Channels events too.
- eBay dates a line's refund once it is issued. A date in another form than the one eBay
  documents, such as a day without a time, says nothing here, so nothing changes. The
  incumbent takes every date that JavaScript reads.
- Requests to eBay have the incumbent's method, address, credentials and body, without the
  headers Node adds. They use no proxy.
- An error is a fixed code: `claim-lost`, `sale-command-refused`, `stale-fence`, or one of the
  sale recorder's.

## Buyer data

A buyer's name and address are never stored or logged. Fulfillment is told that the address
is read from eBay when a label or slip is made.

## Evidence and cutover

`../ebay-orders-native-runner-parity.db.test.ts` runs the job against the incumbent, each over
its own copy of the deployed Channels and Inventory schemas, with one stand-in for eBay on the
same machine. After each pass it compares the requests eBay got, every column of every table
except ids a store decides, the order of the stock events, the schedule and the commit wakes.
It covers sales, refunds and those that did not go through, orders to ship, shipments, eBay's refusals, unusable grants, listings
sent again, stock a repricing request holds, and changes made while a pass waits. For the
native job alone it ends the process at each step above, takes its lease away, cuts its
sessions, locks its rows for longer than a statement waits and keeps eBay silent. It also runs
both runtimes at once over the same databases.

The Channels role needs:

- SELECT on `channel_connections`, `channels_connection_credentials`,
  `channels_ebay_disconnect_records`, `channels_channel_listing_links`,
  `channels_listing_publication_facts`, `channels_inventory_item_facts`,
  `channels_inventory_hold_facts`, `channels_ebay_listing_stock`,
  `channel_fulfillment_item_facts`, `channel_order_observations` and
  `channel_fulfillment_observations`;
- SELECT and UPDATE on `channels_ebay_seller_bindings`, which is only locked,
  `channels_ebay_order_reads`, `channels_ebay_shipments` and `channels_ebay_card_origins`;
- SELECT, INSERT and UPDATE on `channels_ebay_sale_links`;
- SELECT, INSERT, UPDATE and DELETE on `channels_ebay_order_lines`;
- SELECT, INSERT and UPDATE on `channel_order_attention`, `channel_fulfillment_orders`,
  `channel_outbound_lanes`, `channel_outbound_operations` and `event_store_streams`;
- SELECT and INSERT on `event_store_events`, and USAGE on
  `event_store_events_global_position_seq`.

The Inventory and Marketplace roles need what the sale recorder's README lists. The control
plane role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover, confirm that the worker's pods reach eBay directly, and that the host has
the application, keyring and environment the TypeScript worker has. Look at how long the orders
of the seller with the most of them take to read.
