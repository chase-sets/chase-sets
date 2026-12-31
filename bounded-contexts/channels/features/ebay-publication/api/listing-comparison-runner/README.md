# eBay listing comparison

The opt-in `native-postgres` feature runs one pass of `channels.ebay-listing-comparison`, the
scheduled worker job that notices what a seller changed on eBay itself. It reads the eBay
listings Chase Sets manages, compares their price and quantity with what the seller has here,
and keeps each difference for the seller to answer. It also records a listing that ended on
eBay. It only reads eBay: when a seller asks for a listing to be sent again, the API queues that
as an ordinary send.

This crate selects nothing. The worker's native host runs the job when `WORKER_NATIVE_JOBS`
lists it, which is empty by default. Before the first pass the host calls
`chase_sets_channels_ebay::keep` with the eBay application and the credential keyring. While
`EBAY_LISTING_COMPARISON_ENABLED` is off the worker has no such job, so it does not ask the host
for one either. The host and the TypeScript worker hold the same job lease and schedule row, so
they never run it at the same time.

## A pass

No transaction is open while eBay is asked.

1. Every managed listing gets a row that says when it is looked at next, which is every six
   hours. The pass takes up to 50 due listings of the seller who has waited longest.
2. It looks at five side by side. A listing with a change still on its way to eBay is left for 15
   minutes. For any other, eBay is asked for the offer once.
3. What eBay shows is compared with what the next send would leave there, so a sale that Chase
   Sets has not counted yet is no difference. A first finding is looked at again after 15
   minutes, and only the second one that agrees is shown to the seller.
4. A listing that two looks found ended, or up again under another number, is taken out of the
   newest listing check, as if the seller had checked again. While a check runs, or the seller's
   access does not allow it, the listing is looked at again in 15 minutes.

When eBay asks for fewer calls, or the seller's access does not work, the seller's listings are
left for an hour. One that eBay could not answer for is left for an hour by itself. One that eBay
refuses, or that failed on our own database, is looked at again after its regular six hours.

`due` counts the listings the pass looked at, `ran` those that no database failure stopped, and
`acted` those eBay answered for. A seller's recorded ends count as one more. A pass in which one
failed is not recorded as completed.

## What differs from the incumbent

- A pass ends by 60 seconds and a statement after five. No listing is begun after 30 seconds, and
  those not reached are due again at once, so the next pass goes on with them. The incumbent goes
  on until it has looked at all 50.
- A pass that ends early, because its lease or a session was lost or it reached the 60 seconds,
  leaves the listings it had taken up for six hours, as a TypeScript worker that dies does.
- A stored wanted state whose price or quantity is not a number fails that listing's look. No
  command writes one.
- Without an application the job is not due.
- What the job logs are lines that name the connection and the listing's number on eBay, never
  eBay's text.
- Requests to eBay have the incumbent's method, address, credentials and language, without the
  headers Node adds. They use no proxy and follow no redirect.

## Evidence and cutover

`../ebay-listing-comparison-native-runner-parity.db.test.ts` runs the job against the incumbent,
each over its own copy of the deployed Channels schema, with one stand-in for eBay on the same
machine. After each pass it compares the requests eBay got, the rows and events written and the
schedule. It covers every kind of difference and listing, listings that ended, what eBay refuses, whose
turn it is and an eBay that answers slowly. For the native job alone it ends the process around its
writes and takes its lease, its rows and its sessions away. It also hands a seller from one runtime to
the other between two looks, and runs both at once over the same database.

The Channels role needs:

- SELECT on every table of Channels;
- UPDATE on `channel_connections` and `channels_ebay_seller_bindings`, which are only locked;
- UPDATE on `channels_ebay_sale_links`;
- INSERT and UPDATE on `channels_ebay_listing_looks` and `event_store_streams`;
- INSERT on `event_store_events`, and USAGE on `event_store_events_global_position_seq`.

The control plane role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover, confirm that the worker's pods reach eBay directly, and that the host has
the application, keyring and environment the TypeScript worker has.
