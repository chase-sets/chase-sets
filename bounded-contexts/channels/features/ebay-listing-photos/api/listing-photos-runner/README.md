# eBay listing photos

The opt-in `native-postgres` feature runs one pass of `channels.ebay-listing-photos`, the worker
job that brings the photos of a seller's own eBay listings into the draft listings of the same
cards. It takes up the cards of the seller who waits longest, reads the addresses of their photos
at eBay, and puts one photo after another into each card's draft. It publishes nothing, and says
of no photo which side it shows: the seller does that on the page. The worker asks
`ebayListingPhotosWaitingSql` every second and runs a pass only when that finds something.

This crate selects nothing. The worker's native host runs the job when `WORKER_NATIVE_JOBS`
lists it, which is empty by default. Before the first pass the host names the eBay application
and the credential keyring (`chase_sets_channels_ebay::keep`), Marketplace's database, and how
photos are made and kept (`enable`): the picture maker, the libvips that sharp ships with, and the
bucket of listing photos. While sellers may not bring photos in
(`EBAY_LISTING_PHOTOS_ENABLED`), it is given none of the last, eBay is not read, and a pass only
forgets what is no longer needed. The host and the TypeScript worker hold the same job lease and
schedule row, so they never run it at the same time.

## A pass

No transaction is open while eBay or storage is asked or a picture is made. Up to 25 cards of one
seller are claimed for 180 seconds, and those that are not finished again before each photo.
Every change of a card asks that this pass still holds it.

1. The pass reads the drafts. A card whose listing was on sale before, or was withdrawn, ends as
   `closed`. One without a draft waits for its next try.
   A slab that came into inventory on its own, not from the seller's list, has the draft that was
   found by its certificate when its photos were asked for. That is looked at again (`slabs.rs`):
   the last list still names its company, certificate and grade, and one listing here has the
   same, which is that draft. A listing here that was withdrawn can have eBay's grade instead of
   the draft. How old the list is does not count. Otherwise the card waits too.
   A card from the list finds a new draft the same way once its first was withdrawn, whatever the
   new one's grade. A draft belongs to one card, and a card on the last list comes first.
2. It sets aside one call and asks eBay once for the photos of every card that is left. A seller's
   listings are read for this at most 20 times in 24 hours, apart from the checks they ask for.
3. For each photo a draft does not have yet it asks eBay's picture servers, without a token: the
   largest size first, then the address eBay gave. It reads only from `ebayimg.com`, connects only
   to a public address, follows no redirect and stops at the most bytes an upload may have.
4. `chase-sets-marketplace-listing-photos` makes the photo's sizes, keeps them in the bucket and
   records them in the draft. The draft is read again when the photo is recorded. If it can no
   longer take the photo, the files are removed. A draft that was found by its slab must still
   have that company and certificate in Marketplace both times, or the card waits for its next try. What came in is noted with the card after each
   photo, so a later try asks only for the others.

`due` counts the seller whose cards were taken up or gone on with, `ran` one that no database
failure stopped, and `acted` one for whom a photo came in. A pass in which one failed is not
recorded as completed.

## When a pass ends early

- A pass begins no photo once it is 25 seconds old. What the claim still has to do stays in the
  process, the cards stay held, and the next pass goes on with them. The worker's question finds
  held cards, so that pass comes a second later.
- A worker that dies loses that, and its cards are taken up again once their 180 seconds are over.
  Until then the question finds them, and the passes in between do nothing.
- A card is tried four times, 60, 300 and 1,200 seconds apart, when eBay was busy, its draft was
  not there yet or is of another slab, or a photo could not be made or kept. Where the seller's access, eBay's answer or
  the day's calls stop it, it ends with that reason.

## What differs from the incumbent

- Without an application the job is not due.
- The incumbent brings in all photos of a claim in one run. Here that takes as many passes as it
  needs, because the host gives no pass longer than 75 seconds. One card's photos stay in order.
- The largest number of bytes a listing may keep is looked at before a photo's files are stored.
- When a draft was found by its slab, the seller's whole list is read. One choice of it that is
  not as the list job writes it fails the pass, also when that choice is another card's.
- The bucket and the picture servers are asked over connections that use no proxy.
- What the job logs are lines that begin with `[channels]`. They name the connection, the
  listing and a fixed reason or code, never an address or what a server said.
- Requests to eBay have the incumbent's method, address, credentials, language and body,
  without the headers Node adds.

## Evidence and cutover

`../ebay-listing-photos-native-runner-parity.db.test.ts` runs the job against the incumbent, each
over its own copy of the deployed Channels and Marketplace schemas and with a bucket of its own.
One program on the same machine stands in for eBay, and one for its picture servers. After each
pass it compares the requests, the rows and events written, every file in the buckets by its hash,
and the schedule. It covers which photos come in and in which order, what a listing may have, each
failure and its waits, drafts that change while a photo is stored, and photos turned off. For the
native job alone it goes on over several passes, ends the process around each write, takes its
lease and its cards away and cuts its sessions. It also hands a card from one runtime to the other
halfway, and runs both at once over the same databases.

The Channels role needs:

- SELECT on every table of Channels;
- UPDATE on `channel_connections` and `channels_ebay_seller_bindings`, which are only locked;
- UPDATE and DELETE on `channels_ebay_listing_photos`;
- INSERT and UPDATE on `channels_ebay_listing_census_reservations`,
  `channel_connection_health`, `channel_connection_attention` and `event_store_streams`;
- INSERT on `event_store_events`, and USAGE on `event_store_events_global_position_seq`.

The last two lines are for what `listing-check-runner` records of a seller's access.

The Marketplace role needs SELECT and INSERT on `event_store_events` with USAGE on
`event_store_events_global_position_seq`, SELECT, INSERT and UPDATE on `event_store_streams`, and
SELECT on `platform_policy_documents`.

The control plane role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover, confirm that the worker's pods reach eBay, `ebayimg.com` and the bucket
directly, that the image has the picture maker and its library, and that the host has the
application, keyring and environment the TypeScript worker has. A card that is due makes the worker
start an empty pass every second when its Connection is of the other eBay environment, or when the
worker has no eBay application. Look for such rows in `channels_ebay_listing_photos` first.
