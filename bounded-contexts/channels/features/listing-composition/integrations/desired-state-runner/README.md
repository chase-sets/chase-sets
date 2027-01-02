# Channels listing desired-state runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`channel-listing-desired-state-reaction` group (target Channels, revision 1). It
has four subscriptions, in manifest order: Marketplace (60), Catalog (61),
Inventory (62, version 2) and Channels (63), all under the group lease
`projection-group:channels.channel-listing-desired-state-reaction` on the shared
runner's `run_group_fenced`, `recover_group_fenced` and `retry_group_fenced`. Its
settings are checked against the worker graph and `context.json`, and the
incumbent's statements and decisions are pinned. The native host registers the
group as `desired-state`, off unless a worker selects it, and serves it only with
the commit wake decision for Channels. This crate has no grant, readiness,
session or serving change.

A fact that can change what a seller's channel should show either composes the
listing on each of the seller's connections, or enqueues a reconciliation run of
every listing it touches. A run composes a hundred listings for each of its own
events, starts over when another fact arrives meanwhile, and ends complete or
failed. A composition appends `channels.channel-listing.desired-state-changed` or
`...publication-blocked` to the listing's link when it says something new, and a
changed desired state becomes the next operation of the listing's outbound lane.
Everything commits with the fact's checkpoint and ledger row. Nothing here
contacts a channel: the outbound worker claims the operations.

A change of a listing, a seller's availability, a Catalog Item, an Inventory Item, a
hold, an allocation, a connection or its publication settings is acted on only after
the group that writes it down has applied it, as the incumbent's `facts-gate.ts` has
it: `channel-marketplace-publication-facts`, `channel-catalog-publication-facts`,
`channel-inventory-publication-facts` or `channel-owned-publication-state`. While that
group is behind, the change and those after it from the same source wait, and the other
sources go on, one after the other (`Projection::INDEPENDENT`). When that group has
stopped on the change's stream, the stream is quarantined here too and the others go on:
retry it there first, then here. This group's own events and the two eBay listing facts
wait for nothing.

A change of a Catalog Item no listing sells is done at once, because nothing is composed
from it. A listing created meanwhile waits for it instead: before
`marketplace.listing.created` composes, the group's own ledger is asked for the last
change of the listing's item, and the facts must have it. Where the ledger no longer
reaches back to what the facts have written down, a listing of an item without any
category or reference waits too. This holds because the four subscriptions run one after
the other, never at once.

Until a listing's creation is applied here, whatever else composes the listing (a run,
`link_existing` or `record_outcome`) only takes it down. No channel gets it for the first
time. A channel that has it still gets an end that does not follow from the card's
category, and a quantity lower than what it was last sent or, for a TCGplayer row the
seller already had, than the newest Live export shows. The rest of what it is sent then
stays as it was. A higher quantity or another price waits for the creation, which composes
the listing with everything.

A paused connection composes as an active one, so a pause takes nothing down, and what
changes meanwhile waits for the connection to be resumed. Only one that is not set up yet
or was disconnected gives `connection-not-active`.

A listing that names a price for the connection's channel is published at that price,
without the connection's price increase. One that names prices but none for this channel
has no price there (`missing-price`), whatever it costs on Chase Sets.

Both registered composition profiles (eBay and TCGplayer) keep the channel's own
title, description, category, condition and attributes, so no mapping is read.

Six functions work on a calling job's own transaction. The first two append with the
event context it gives them:

- `postgres::link_existing` is `linkExistingChannelListing`: a listing here
  starts or stops managing the one the seller already had, and its link says what
  that one should show from then on.
- `postgres::record_outcome` is `recordChannelListingPublicationOutcome`: what
  came of an outbound operation, once for each operation. False means that the
  link now wants something else.
- `postgres::wanted` is `readExpectedReconciliationListings` for one listing: the
  change its channel should still get, with the event that asked for it.
- `postgres::enqueue_repair` is `enqueueReconciliationRepair`: that change joins the
  listing's outbound lane once more, under an id made from the reason it is given, so
  one reason sends it once.
- `postgres::wanted_after` is `readExpectedReconciliationListings` for a page of a
  connection's listings.
- `postgres::enqueue_repush` is `enqueueRepush`: the same change once more because
  the seller chose so, under the id of that choice.

## Grants

- Marketplace, Catalog, Inventory and Channels sources: SELECT on the event store
  and its position sequence.
- Channels target:
  - SELECT on `channels_connection_facts`,
    `channels_connection_publication_settings`,
    `channels_listing_publication_facts`, `channels_seller_availability_facts`,
    `channels_inventory_item_facts`, `channels_inventory_hold_facts`,
    `channels_catalog_item_category_facts`,
    `channels_external_catalog_item_reference_facts`,
    `channels_external_product_reference_facts`,
    `channels_channel_listing_links`, `channel_inventory_snapshots`,
    `channel_inventory_snapshot_rows` and `platform_policy_documents`.
  - SELECT on the four facts groups' rows of the checkpoint, marker, ledger and
    blocked stream tables, where a role is limited to rows.
  - SELECT on three columns of `channels_ebay_seller_bindings` (`binding_id`,
    `account_id`, `current_connection_id`), of `channels_ebay_seller_setup`
    (`connection_id`, `account_id`, `setup_generation`) and four of
    `channels_ebay_listing_checks` (`binding_id`, `connection_id`, `account_id`,
    `state`). The rest of a binding holds the seller's encrypted identity, which
    this group does not read.
  - SELECT, INSERT and UPDATE on `channels_inventory_allocation_facts`,
    `channel_outbound_lanes` and `channel_outbound_operations`.
  - For `record_outcome` alone, SELECT and INSERT on
    `channels_channel_publication_operations`.
  - A job that calls `record_outcome` or `link_existing` needs SELECT on
    `event_subscription_applications`, `event_subscription_checkpoints` and
    `event_projection_blocked_streams` too.
  - For `wanted` alone, SELECT on `channel_connections`.
  - The event store's append grants, and the group's lease, checkpoint, ledger,
    quarantine, generation and marker tables.

When a stream this group appends to moves between its read and the append,
nothing of the fact is kept and no stream is quarantined. The incumbent fails the
pass and applies the fact again in a later one. The runner applies it again alone in
the same pass, from a fresh read, and fails the pass only if that is overtaken too.

## Differences from the incumbent

- A fact's work commits whole or not at all. The incumbent commits each append of
  a run's page by itself, so an unfinished page keeps the listings it reached.
  Here the page holds the link streams it wrote until it commits, a writer of one
  of them waits for it, and a page that cannot finish within the pass deadline
  is applied again from its start.
- An eBay listing that is not linked yet stops before its other facts are read, so
  a stored value the incumbent would refuse there does not quarantine the stream.
- The channel's product reference, the mappings and the stored link row are not
  read, because neither registered profile uses them.
- The stock buffer policy is read in each fact's transaction. The incumbent may
  use a value it cached earlier.
- An id that is an array or an object, and a stored value of a type its column's
  writer never writes, stall the member instead of being read as text.
- A payload that is not an object stalls the member without writing, as the
  incumbent's page read refuses it itself.
- Recovery is the incumbent's `replay-only` rebuild over all four subscriptions.
- `link_existing` holds the link's stream while it decides, so another writer of
  it waits. A stream created meanwhile fails the caller's transaction, which is to
  be tried again.
- `record_outcome` compares outcomes as JSON values, whatever the order of their
  members.
- `wanted` reads the desired state as this group's codec does, so one with a member
  the codec does not know is refused. The incumbent reads only the members it uses.

## Replay

A replay enqueues a run again for each past fact, as the incumbent's does, and
composes every listing those runs reach with today's facts. A listing whose
desired state is unchanged appends nothing, and one that changed is offered to its
channel. Confirm that the group's generation is `active` before cutover, because a
missing row starts a replay.

## Evidence and cutover

`channel-desired-state-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's group runner on separate schemas of one disposable
database. It compares every appended event with its stream, the outbound lanes
and operations, the allocation facts, the four checkpoints, the ledger, the
quarantine and the counts of every other table through:

- a listing published, repriced, held, raised, sold out, taken off and put back
- each setting and stored fact a composition reads, the stock buffer, and
  partitions
- a connection paused and resumed, with nothing changed meanwhile, with another price and
  stock, and sold out and back; and one disconnected and connected again
- an eBay listing before and after it is linked, and each reason its last scan
  does not cover it
- a TCGplayer row the seller already had, linked without an offer, which stops
  once sold out unless the seller left it out. No listing the channel already
  names needs a Catalog reference
- a lane with operations that give way, one in flight and a newer one
- runs of more than two pages, restarted runs and a run whose count is off
- a facts group of each source that is behind, one that has stopped on the stream, one
  that stopped only after the change, and this group's own events meanwhile
- the other sources' changes applied while one source waits or has a blocked stream, with
  a handback and a takeover in between
- a listing created after its item's changes were passed over: waiting, stopped with the
  facts, of an item whose facts are still there, and where the ledger was trimmed; and
  what a channel that has it is sent meanwhile, by what it was last sent or shown
- handback in both directions, the stalling payload, a replay, a refused fact of
  each source with its retry, a reset with a blocked stream that leaves both rebuilds
  unfinished, and a reset with a source that waits, which completes once it no longer does

The functions a calling job uses are proven by that job's own parity spec:
`live-export-snapshots-native-runner-parity.db.test.ts` for all four. Commit wakes are
proven by the shared runner's own tests, not by this spec.
Cutover still needs the runbook's readiness fingerprint, a census of stored facts
and a handback rehearsal, the four facts groups running on the same target (a census
has to run them first, since every change waits for them), a check that no stream is blocked, and a timed pass over
the largest seller's hundred listings while the outbound worker records outcomes
on them. The census cannot judge an eBay listing: it stores no eBay binding or
listing scan, so every linked one reports `provider-scope-not-current`.
