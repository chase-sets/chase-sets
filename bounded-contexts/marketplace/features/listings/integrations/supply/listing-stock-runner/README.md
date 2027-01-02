# Marketplace listing stock runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`marketplace-listing-stock-reaction`, the host's `listing-stock`, on the shared
runner's group entry points. It is revision 1, under the lease
`projection-group:marketplace.marketplace-listing-stock-reaction`, with one
checkpoint for each source:
`marketplace-listing-stock-reaction:inventory:v1` and
`marketplace-listing-stock-reaction:marketplace:v1`.

A listing can offer everything in stock (`followsStock`). This reaction raises
such a listing when there is more to offer, as `raiseListingsFollowingStock`,
`raiseListingFollowingStock` and `raiseListingsBesideListing` do:

- when stock is added to its item, or a hold on the item is released or expires;
- when the listing goes on sale;
- when another listing of the item is withdrawn or its cap changes.

The listing is raised while it is on sale, and while it waits for photos, because its
seller's channels still sell it then. It takes what the item's other listings of
either kind leave. Of several that follow stock, the first in id order takes it all. The added units are locked at
the fee terms in force at that moment, and the units already listed keep theirs.
One raise appends to `marketplace.inventory-listing-capacity-<item>` and to the
listing's stream. Both appends, the ledger row and the checkpoint commit
together or not at all. The group owns no table.

`src/lib.rs` decides what a fact can raise, `src/follower.rs` folds the parts of
a listing a raise reads, `src/terms.rs` resolves and quotes the fee terms, and
`src/postgres.rs` reads and appends. The rest of a listing, its item's registry
and the stock come from `chase-sets-marketplace-inventory-supply-runner`.

The stock is `marketplace-inventory-supply-projection`'s. A stock fact that
projection has not applied yet waits, and nothing is quarantined.

## Differences from the incumbent

- The incumbent asks Identity for a seller Commercial Terms does not have yet.
  This port waits for Commercial Terms to have the account. The wait stops that
  subscription for every seller, not only this one, and lasts as long as the
  account is missing: while `commercial-terms-account-projection` is behind or
  rebuilding, after a crash or failover empties its unlogged table, or until an
  operator clears the account's blocked stream there.
- Any failed read of Commercial Terms is retried. Terms that are read and refused
  quarantine the fact's stream, as they do on the incumbent.
- The incumbent runs its two subscriptions at once. This port runs Inventory,
  then Marketplace, so raises of different items can be stored in another order.
- A payload value or stored listing of a shape no command writes stalls the group
  until it is corrected or an operator hands the group back. The incumbent
  coerces some of these and quarantines others.
- A stream that moves between the read and the append is transient: the page
  rolls back and nothing is quarantined.
- The incumbent stores an aggregate snapshot of a listing when the last one is
  a hundred events old. This port always reads the whole stream and stores none.
  A snapshot is a cache.

## Evidence and cutover

`listing-stock-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's own reaction, listing services and fee terms on separate schemas
of one disposable database, with the incumbent's supply projection on both. It
compares every column of the target's events except the ids and times each
appender makes for itself, the stream heads, the reservations, the row count of
every Marketplace table, the ledger, the checkpoints and the quarantine through:

- stock that is added, removed or recounted, and holds that end either way
- listings beside each other, one that was never registered, one with purchase
  limits, one off sale, one that sells a set number, and ones that change
- the schedule's terms and its cap, an agreement's and a founder's
- a fact the supply projection has not applied, and a seller Commercial Terms
  does not have
- handback in both directions, a lost recovery marker and an operator's rebuild,
  neither of which raises anything again
- a value this port does not evaluate, which stalls until it is corrected
- facts the incumbent quarantines, retries, and a rebuild with blocked streams

Before cutover:

- Move `marketplace-inventory-supply-projection` first, or leave it on the
  incumbent. This group follows its checkpoint either way.
- Bind Commercial Terms' database to the worker. The host refuses the group
  without it.
- Confirm that the incumbent's group has no blocked stream.
- Confirm that `commercial-terms-account-projection` is caught up, is not
  rebuilding and has no blocked stream. Check it again whenever this group stops
  moving.
- A census must name `inventory-supply` before this group, since every stock fact
  waits for that projection's progress. It binds no further context, so it fails
  on any listing that stock would raise at that moment.

An item with no registry makes the group search `event_store_events` for the
listings created for it, by type and payload, as the incumbent does.
`marketplace_listing_created_item_idx` serves both. Before cutover, confirm that
the index is there and valid: without it the search reads every
`marketplace.listing.created` event inside the group's 5 second statement limit.

The Marketplace target role needs SELECT on `marketplace_supply_items`,
`marketplace_supply_holds` and `marketplace_supply_locations`; SELECT and INSERT
on `event_store_events`; SELECT, INSERT and UPDATE on `event_store_streams` and
`event_owner_stream_invalidations`; SELECT and UPDATE on
`event_owner_stream_reservations` and `event_request_terminals`; SELECT on
`event_configuration_store_identity`; and USAGE on the events' position
sequence, beside the grants every group needs. The Commercial Terms role needs
SELECT on `commercial_terms_account_pages` and `platform_policy_documents`.
