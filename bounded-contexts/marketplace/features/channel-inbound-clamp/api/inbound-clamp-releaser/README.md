# Marketplace inbound clamp releaser

Puts back on sale the listings that an ended manual channel sync still holds paused,
as `recover` of `createMarketplaceChannelInboundClampRuntime` does. While a sync runs,
Chase Sets cannot see what the channel sells, so the clamp pauses the listings the sync
is over. This is the half that ends it. It is a library: Channels' native live export
job calls `postgres::recover` in a pass of its own, on the shared runner's `Steps`. It
has no lease, checkpoint, schedule or entry point. Pausing listings stays with the
incumbent, whose seller commands do it.

A run names its account, connection and id with the listings it was over. Each listing
it still holds is settled in one Marketplace transaction, whose append is refused when the
listing moved meanwhile:

1. A sold-out or withdrawn listing has nothing to put back on sale, so the run lets it go.
   The last run that holds a sold-out one also ends its pause, so the listing can go on sale
   when it has units again unless something else keeps it off.
2. A pause whose end was never recorded counts only when it still stands and the event
   that made it is the run's own, by its id and its receipt. Otherwise the run holds
   nothing.
3. A listing that another run holds too stays paused. This run gives up its share.
4. A publication this run already made is recognized by its receipt, and is not made
   again.
5. A listing goes back on sale at the version its pause stands at, when it has a price, a
   certified Item and a shipping measure, its photos and seller satisfy the Listing
   Evidence Policy, and its item's stock has room for it beside the others on sale. Its
   requirements are recorded first unless it has the same ones on record, then the item's
   capacity and the publication. One that is refused stays held and is asked again. While
   a rule of the policy waits for the item's Catalog facts nothing is written, and the
   listing is looked at again with the run.
6. A listing whose pause no longer stands is left as it is. The clamp's state becomes
   `recovery`.

A pause stands from the version that made it for as long as only orders, returned units,
refreshed requirements and changes to a sold-out listing follow it. They move the listing's version, and every
run that holds the pause then holds it at the new one.

The ids and the metadata of a publication come from the run, the listing and the version,
so a repeated release finds its own events. `Recovered` says how many listings the run
held, how many it holds now, and the code of the first one that could not be decided on.

Folding a listing, its evidence and its stock are those of
`chase-sets-marketplace-inventory-supply-runner`.

## Grants

The parity spec of the job that calls it grants exactly these, on Marketplace:

- SELECT and UPDATE on `marketplace_channel_inbound_clamps`.
- SELECT on `marketplace_listing_pages`, `marketplace_supply_items`,
  `marketplace_supply_locations`, `marketplace_supply_holds`,
  `platform_policy_documents`, `platform_policy_document_history`,
  `marketplace_catalog_items` and `marketplace_account_pages`.
- SELECT on `event_projection_group_generations`, `event_subscription_checkpoints`,
  `event_projection_recovery_markers`, `event_subscription_applications` and
  `event_projection_blocked_streams`, which say whether the item's Catalog
  facts have arrived.
- SELECT and INSERT on `event_store_events`; SELECT, INSERT and UPDATE on
  `event_store_streams` and `event_owner_stream_invalidations`; SELECT and UPDATE on
  `event_owner_stream_reservations` and `event_request_terminals`; SELECT on
  `event_configuration_store_identity`; and USAGE on the events' position sequence.

## Differences from the incumbent

- The requirements, the capacity, the publication and the clamp's state commit together.
  The incumbent commits each by itself.
- The capacity is appended before the requirements and the publication, which one commit
  notification covers. The incumbent appends the requirements first and by themselves, so
  it sends one more.
- A listing whose stream another writer moves meanwhile is tried again in the next pass.
- A history that cannot be read and a failed statement are reported.
- A run begins no listing but its first once its caller's time is over. The rest stays
  held, and is due again.
- A listing at the version its pause was recorded at that is not paused for a sync is refused.
- A listing without a currency is refused before its requirements are recorded.
- The incumbent stores an aggregate snapshot of a listing when the last one is a hundred
  events old. This port always reads the whole stream and stores none. A snapshot is a
  cache.

A listing that may not go on sale yet is held or let go as the incumbent does, so both
leave the same rows and events. It is not reported.

## Evidence

The unit tests compare an attempt's ids, metadata and receipt with the incumbent's, check
who may be put back, and pin the incumbent's statements and the functions that are
translated here. Against a database it is proven through its caller, by
`live-export-snapshots-native-runner-parity.db.test.ts` in Channels.
