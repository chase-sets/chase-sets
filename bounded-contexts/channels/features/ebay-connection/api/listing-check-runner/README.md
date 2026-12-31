# eBay listing checks

The opt-in `native-postgres` feature runs one pass of `channels.ebay-listing-checks`, the
worker job behind a seller's eBay setup. It takes the check that is due and compares what the
seller has on eBay with their stock here. When none is due, it lists on eBay what one seller
asked for and eBay does not have yet. The worker asks `ebayListingChecksWaitingSql` every second
and runs a pass only when that finds either.

This crate selects nothing. The worker's native host runs the job when `WORKER_NATIVE_JOBS`
lists it, which is empty by default. The host calls `chase_sets_channels_ebay::keep` with the
eBay application and the credential keyring before the first pass, and names the database of
`inventory` (`FURTHER`), which says whether a seller is switching over. It and the TypeScript
worker hold the same job lease and schedule row, so they never run it at the same time.

## A pass

No transaction is open while eBay is asked.

1. A check is claimed for 90 seconds, and for another 90 each time it keeps how far it got. It
   reads the seller's inventory and offers, then the listings they made without the Inventory
   API, within the calls the seller's request reserved. What it found is compared with the
   stock here in one transaction, which links what the seller confirmed and records the scan.
   Listings the seller chose to move to the Inventory API are moved after that commit, which
   already says that eBay was asked to. Where eBay refuses some, the scan is recorded again
   without them.
2. New listings are claimed for five minutes, up to 100 of one seller, and five are sent at
   once. Each is drafted, read here again, and published only if nothing about it changed. All
   that eBay took are then linked in one transaction.

A graded card whose certificate the last check saw for sale on eBay is not listed again,
whatever the seller answered about that listing and whenever the card was added here. Listings
that ended or have no stock left do not count. Where the last check kept no list, as after a
confirmation that failed, nothing is sent until another has finished.

A new listing whose eBay policy or location no longer works, as the last setup check found it,
is not sent. It stays asked for and is looked at every 10 minutes without asking eBay, and has
all its tries once the setup works. One that eBay may already have from an earlier try is
looked for first.

`due` counts the check or the new listings taken up, `ran` those that no database failure
stopped, and `acted` those that came to something. A pass in which one failed is not recorded
as completed.

## What eBay answers

- A page may count its rows or its pages. The link to the next page shows which, and only its
  number is read. Ids may be whole numbers.
- That a SKU has no such offer is an empty list, unless something is linked with that SKU
  here. Then the check stops, as only a whole list says that an offer is gone.
- An item with a condition descriptor that has no single readable value is shown and never
  linked.
- An offer without a quantity has the item's own. With both, the smaller one counts.
- When both are left out, the quantity is the one the listing search of the same check shows for
  the same listing and SKU, only when that is exactly 1 and the listing is up. For a card with a
  certificate, eBay must also give its count of sales, and that must be 0. Otherwise the listing
  is not linked, as `quantity-missing`, and one already managed is held. A quantity that is there
  and can't be read is `quantity`, and nothing stands in for it.
- A card whose details the Inventory API leaves out, as for a listing made elsewhere and moved,
  has the condition, grader, grade and certificate that the listing search of the same check
  gives for the same listing and SKU (`described.rs`). What the Inventory API does say stands. Where
  the two differ, or the search did not finish, the listing is not linked. One already managed
  here stays managed.
- A listing that can't be managed keeps the first reason why in the scan, as `blocker`.
- A listing without a title, or with one that can't be shown, is shown with the title that the
  listing search of the same check has for it, if that search finished. Only what the seller sees
  depends on it.
- A slab eBay names by its certificate is that one card, wherever eBay says that it ships
  from. Everything else about it still has to agree.
- A listing has moved when it has an offer id beside a success. It was refused when it has
  none beside a status from 400 to 499. Any other answer, or none, leaves the move uncertain.

## When a pass ends early

- A check that was cut off goes on from the offers it had read, unless the seller's inventory
  changed. It starts over at most twice, and is tried three times.
- eBay is never asked twice for one move. That it is about to be asked is stored first, with
  the check and in the scan. When its answer is lost, unclear or cannot be recorded, the check
  ends as `adoption-uncertain`. It ends so too, without asking eBay anything, when another
  worker of either runtime takes it over after that. The next scan links what eBay did move.
  A worker that died before it was stored had asked for nothing, and the next try moves them.
- That a listing is about to be published is stored before eBay is asked. The next pass finds
  the listing on eBay and links it. While eBay may have it without showing it, no other is made.
- What eBay was told is recorded even where the worker lost the job's lease meanwhile. Nothing
  else is written without the lease.

## What differs from the incumbent

- Without an application the job is not due, so checks wait for a worker that has one. The
  incumbent counts a try and fails the check at the third.
- A pass ends by 70 seconds and a statement after five, because the host gives no pass longer
  than 75. So every time below counts from the start of the pass, and the incumbent has no
  such end.
- A check reads eBay until 60 seconds, as in the incumbent. One that is to move listings reads
  until 35, which leaves eBay the same 30 seconds to move them, until 65 at the latest. What
  it read by then is kept, and the next try goes on from there. A check has three tries that
  get no further, so a very slow answer about the listings made without the Inventory API can
  end one here that the incumbent would finish.
- New listings start until 20 seconds, where the incumbent takes 45. The others are due again
  at once. One whose draft is ready after 45 seconds is not published: the draft stays on eBay,
  the try counts, and a later pass publishes it. On the twelfth try it is refused as
  `unanswered` instead, and the draft waits until the seller asks again.
- How far a check got is kept with another digest for listings made without the Inventory API.
  A check that one runtime began and the other goes on with reads eBay again, and counts as
  started over once.
- A credential that cannot be opened ends a check as `credential-not-current` at once. The
  incumbent tries again. Where the worker cannot open it with the keys it has, new listings
  are due again after two minutes and no try counts. The incumbent counts one, and they wait
  five.
- A request whose stored context cannot be read is reported as failed and not sent.
- What the last setup check recorded cannot be read when only its time is malformed, as when
  anything else in it is. All the seller's new listings then wait two minutes. For the time
  alone the incumbent's pass fails instead.
- What eBay says about the product and condition of an offer it never published is not read, so
  an answer that is malformed there does not end the check as `incomplete`.
- A title eBay cut in the middle of a character ends in a replacement character.
- Offers kept with a check have their members in another order.
- The incumbent logs which part of eBay's answer stopped a check, left a move uncertain or
  made a condition unreadable, and which facts of the listings were missing. Nothing is logged
  here, so only the reasons kept with the check and its listings say it.
- A host with a commit wake context is told of this job's Channels events. The incumbent tells
  nobody.
- Requests to eBay have the incumbent's method, address, credentials and body, without the
  headers Node adds. They use no proxy.

## Evidence and cutover

`../ebay-listing-checks-native-runner-parity.db.test.ts` runs the job against the incumbent,
each over its own copy of the deployed Channels and Inventory schemas, with one stand-in for
eBay on the same machine. After each pass it compares the requests eBay got, the rows and
events written, the schedule and the commit wakes. It covers matches of every kind, moves
with clear and unclear answers, moved listings that lack a quantity or a card's details, what
eBay writes otherwise than it documents, changes made
while a check reads, eBay's failures, new listings, a setup that is broken and
graded cards eBay has already.
For the native job alone it ends the process at each step above, takes its lease away, cuts
its sessions, locks its rows for longer than a statement waits and keeps eBay silent. It also
hands a check from one runtime to the other halfway, also while eBay is asked for a move, and
runs both at once over the same databases.

The Channels role needs:

- SELECT on every table of Channels;
- UPDATE on `platform_policy_documents`, `channel_connections`,
  `channels_ebay_seller_bindings`, `channels_inventory_item_facts` and
  `channels_listing_publication_facts`, which are only locked;
- UPDATE on `channels_ebay_listing_checks` and `channels_ebay_listing_census_reservations`;
- UPDATE and DELETE on `channels_ebay_new_listings`;
- INSERT and UPDATE on `channel_connection_health`, `channel_connection_attention`,
  `channels_ebay_order_reads`, `channels_ebay_sale_links`, `channel_order_attention` and
  `event_store_streams`;
- DELETE on `channels_ebay_order_lines`;
- INSERT on `event_store_events`, and USAGE on `event_store_events_global_position_seq`.

The Inventory role needs SELECT on `inventory_switch_cutover_baselines`. The control plane
role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover, confirm that the worker's pods reach eBay directly, and that the host has
the application, keyring and environment the TypeScript worker has. New listings that are due
for an active Connection of the other eBay environment make the worker start an empty pass every
second, so look for such rows in `channels_ebay_new_listings` first.
