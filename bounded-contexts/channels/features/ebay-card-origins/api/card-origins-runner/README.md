# Cards added from eBay

The opt-in `native-postgres` feature runs one pass of `channels.ebay-card-origins`, the scheduled
worker job behind a card that a seller added from an eBay listing. Once that listing sold or ended
without a sale being counted here, the job takes the card off sale, and it puts the card back once
the seller says that it is still there. A listing check and the orders job record what they learned
on the card's row. For sellers who do not check their listings, the job looks itself once a day.

This crate selects nothing. The worker's native host runs the job when `WORKER_NATIVE_JOBS` lists
it, which is empty by default. It asks `ebayCardOriginsWaitingSql` first and runs no pass before there
is a card that was added from eBay. Before the first pass the host calls
`chase_sets_channels_ebay::keep` with the eBay application, without which there is nothing to do,
and names Marketplace's database (`FURTHER`). The host and the TypeScript worker hold the same job
lease and schedule row, so they never run it at the same time.

## A pass

1. Once in ten minutes of a process, and in its first pass: the cards of closed accounts are
   forgotten, and which eBay listing a card had once the seller's eBay account is. Cards that were
   added and have no row yet get one, and so does the order read of a seller who has such a card.
2. The pass takes up to 50 due cards, those that have waited longest first. Taking one up commits
   by itself and moves it a minute back, then two, and so on up to an hour, until it is settled.
3. A card that may not be sold here has its item's listings paused under a name of the card's own, which
   is kept before the pause is asked for. So a pass that ends anywhere goes on with the same pause, and
   nothing is paused twice. Only every fourth try of a pause that did not finish takes another name, for
   the case that an older release still ran and put a listing back. A listing that is on sale again five
   minutes after its pause is paused under another name, because Marketplace never pauses a listing
   again for a pause that something else ended.
4. A card that may be sold again has each of its pauses let go. From the moment the pass takes it up for
   that until the release has finished, `held_at` is the epoch. If the card goes missing again
   meanwhile, its listings are paused at once and under another name. Marketplace puts a listing back on
   sale only when nothing else keeps it off: a seller's own pause, a manual sync, a sold-out or
   withdrawn listing stay as they are.
5. Last, so that no pause waits for eBay, the pass looks for one seller: the one who waits longest of
   those with a card in stock that was added more than a day ago, is not managed here, and of whose
   listing nothing is known to have changed. Taking the seller up moves the next look three hours on.

While Channels knows no listing of a card, its facts may be being rebuilt, so the card waits.

`due` counts the cards the pass took up and the seller it looked for, `ran` those that no failure
stopped, and `acted` the cards whose listings are as they should be now and a look that read
everything.

## The daily look

A look reads eBay's listing search for the seller, from the first page to the last, and nothing else.
It uses the read of `job:channels.ebay-listing-stock.lane-1` and keeps nothing of how far it got. Its
calls are reserved under a name of its own, two looks a day (up to eight while they stay short), so it
never uses up the checks a seller asks for. None begins that could bring the calls of all sellers
together above half of what one application may use in a day.

Only a look that read every listing records anything, in one transaction: a card whose listing is for
sale was seen, one whose listing is nowhere is missing from then on, and the next look is a day away.
A listing whose quantity eBay does not say stays as it was, and so does one that eBay was asked to
move within the last day. Nothing is recorded once a reading that began later is.

Otherwise the log names the connection and a fixed reason, and the next try is in three hours:
`access` (by what is kept here, the seller has to connect or set up eBay again), `seller-daily`,
`app-daily`, `unreadable` or `incomplete`, which also stands for an access that eBay itself refuses.
Such a look counts as run.

## What differs from the incumbent

- A pass begins no card after 10 seconds, and no further listing of one after 20. The rest is done
  in the next passes. The incumbent goes on until it has gone through 50 cards.
- eBay is read until the pass is 60 seconds old, so a look that follows many cards has less time than
  the incumbent's 60 seconds of its own. With less than 20 left it waits for a later pass. A statement
  ends after five seconds and the pass after 70.
- The pass holds the host's admission for long jobs, one at a time with every other job that waits on
  another server. While those are busy, a card can stay on sale minutes longer than with the incumbent.
- The log gives the reasons above. The incumbent's has the code of its setup error.
- The pause, what is kept of it and the listing's event commit together, and so do the events that
  put a listing back. See `chase-sets-marketplace-inbound-clamp-releaser`.
- What the job logs are lines that name the item and a fixed code.
- Without an application the job is not due. The incumbent's worker has no such job then.

## Evidence and cutover

`../ebay-card-origins-native-runner-parity.db.test.ts` runs the job against the incumbent, each over
its own copy of the deployed Channels and Marketplace schemas. After each pass it compares every row
and event of both and the schedule. It covers the sweep, whose listings leave sale and come back,
listings somebody else pauses, puts on sale, sells or withdraws meanwhile, the waits, more cards than
a pass takes up, and a write that is refused. For the daily look both ask a stand-in for eBay, and
their requests are compared too: what each kind of card becomes, several pages, who is not due and
whose turn it is, both limits, answers that say nothing, and a check or a disconnect in between. For
the native job alone it ends the process around its writes and while eBay is asked, and takes its
lease and its sessions away. It also hands paused cards and looks from one runtime to the other, and
runs both at once over the same databases. No pass has asked eBay itself.

The Channels role needs:

- SELECT on every Channels table;
- INSERT, UPDATE and DELETE on `channels_ebay_card_origins`;
- UPDATE on `channel_connections`, whose rows are only locked, and on `channels_ebay_seller_bindings`;
- INSERT and UPDATE on `channels_ebay_listing_census_reservations`, `channel_connection_health`,
  `channel_connection_attention` and `event_store_streams`;
- INSERT on `channels_ebay_order_reads` and `event_store_events`, with USAGE on the latter's sequence.

The Marketplace role needs what the releaser's README lists for a caller that pauses listings. The
control plane role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

List it in one environment together with the native listing check and orders jobs, or after them:
they write the rows it works from, and either runtime may write them.
