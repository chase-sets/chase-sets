# eBay listing stock

The opt-in `native-postgres` feature runs one pass of `channels.ebay-listing-stock`, the worker
job behind bringing a seller's graded cards from eBay into their stock. It takes up the list
that a seller has waited longest for, reads the listings they have on eBay, and keeps the ones
that can become inventory for the seller to choose from. It adds nothing itself: the seller
confirms each card, and the API makes the item and its draft listing. The worker asks
`ebayListingStockWaitingSql` every second and runs a pass only when that finds something.

This crate selects nothing. The worker's native host runs the job when `WORKER_NATIVE_JOBS`
lists it, which is empty by default. Before the first pass the host calls
`chase_sets_channels_ebay::keep` with the eBay application and the credential keyring, and
`enable` with whether sellers may ask for a list (`EBAY_LISTING_STOCK_ENABLED`). While they may
not, eBay is not read, and a pass only forgets what is no longer needed. The host and the
TypeScript worker hold the same job lease and schedule row, so they never run it at the same time.

## A pass

No transaction is open while eBay is asked. A run is claimed for 180 seconds, and again with
every page it keeps. Every change of a run asks that this pass still holds it.

1. The pass looks at the seller's connection and sets aside the calls the reading may take. A
   seller's listings are read for this at most six times in 24 hours, apart from the checks they
   ask for.
2. It reads the seller's listings, page by page and then each one, and keeps every page. The
   reading, its limits and what a listing must show are those of `listing-check-runner`.
3. It keeps one choice for each single card whose company, grade, certificate, price and
   quantity say what the item would be, and why each other listing was left out. A choice's key and
   the list's proof are digests of its exact text, so a confirmation from either runtime's list
   means the same in the API. A company has only the grades it awards. One that eBay calls
   "Other" is the one the title names, and a title that names none or two leaves the listing out.

`due` counts the list taken up, `ran` one that no database failure stopped, and `acted` one the
seller can now choose from. A pass in which one failed is not recorded as completed.

## When a pass ends early

- A reading that was cut off goes on from the last page it kept, 20 seconds later at the soonest.
  It is tried four times without getting further, and for at most 15 minutes after the seller
  asked. Then the run ends as `incomplete`, and the seller can ask again. Kept progress that a pass
  cannot read counts as such a try.
- Where the seller's access, eBay's answer or the day's calls stop it, the run ends with that
  reason.
- A worker that dies holds the run until its 180 seconds are over.

## What differs from the incumbent

- Without an application the job is not due.
- A pass ends by 70 seconds and a statement after five, because the host gives no pass longer
  than 75. Listings are read until 60 seconds after the pass began, and the incumbent counts its
  60 from the start of the reading.
- What belongs to a connection that ended, and results older than 90 days, are forgotten by
  every pass. The incumbent does so every ten minutes. The worker's question also asks for a
  pass for that alone, in the first five seconds of every ten minutes.
- What the job logs are lines that begin with `[channels]`. They name the connection, and give
  eBay's status and error numbers, never its text.
- Requests to eBay have the incumbent's method, address, credentials and body, without the
  headers Node adds. They use no proxy and follow no redirect.

## Evidence and cutover

`../ebay-listing-stock-native-runner-parity.db.test.ts` runs the job against the incumbent, each
over its own copy of the deployed Channels schema, with one stand-in for eBay on the same
machine. After each pass it compares the requests eBay got, the rows and events written and the
schedule. It covers which listings can become inventory, eBay's failures at every step, the limits
on reading, what is forgotten and lists turned off. For the native job alone it damages what was
kept of a list, ends the process around each write, takes its lease and its run away, cuts its
sessions, locks its rows for longer than a statement waits and keeps eBay silent. It also hands a
list from one runtime to the other halfway, and runs both at once over the same database.

The Channels role needs:

- SELECT on every table of Channels;
- UPDATE on `channel_connections` and `channels_ebay_seller_bindings`, which are only locked;
- UPDATE and DELETE on `channels_ebay_stock_runs`;
- DELETE on `channels_ebay_listing_stock`;
- INSERT and UPDATE on `channels_ebay_listing_census_reservations`,
  `channel_connection_health`, `channel_connection_attention` and `event_store_streams`;
- INSERT on `event_store_events`, and USAGE on `event_store_events_global_position_seq`.

The last two lines are for what `listing-check-runner` records when a seller's access no longer
works.

The control plane role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover, confirm that the worker's pods reach eBay directly, and that the host has
the application, keyring and environment the TypeScript worker has. A run that is due makes the
worker start an empty pass every second when its Connection is of the other eBay environment, or
when the worker has no eBay application. Look for such rows in `channels_ebay_stock_runs` first.
