# Marketplace inventory supply runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`marketplace-inventory-supply-projection`, the host's `inventory-supply`, on
the shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`. It is
revision 1, under the lease
`projection-group:marketplace.marketplace-inventory-supply-projection` and the
checkpoint `marketplace-inventory-supply-projection:inventory:v1`.

It keeps Marketplace's copy of a seller's storage locations, items and holds in
`marketplace_supply_locations`, `marketplace_supply_items` and
`marketplace_supply_holds`. An item or hold fact that can change what is left to
sell then reconciles the item's listings, as `reconcileInventoryCapacity` does:

- The supply is the item's total less its active holds. Its listings are those
  in the item's capacity registry, or those created for it when it has no
  registry yet.
- A listing offers units while it is active, and also while it is paused with the
  reason `photos-missing`: its seller's channels still sell it. Offered listings fit
  when their caps are all in stock, or when only one is offered and some stock is
  left: it sells what there is. While they do not fit, the last one in id order is
  paused with the reason `inventory-capacity`.
- A listing that was paused for that reason is published again once it fits
  beside those offered. It must have a price and a shipping measure, its seller must not be
  away, and its photos and seller must satisfy the Listing Evidence Policy in
  force at that moment. Otherwise the listing records what it waits for, once.
- A rule of that policy can ask for a Blueprint or a Category. While the item's
  Catalog facts have not all arrived, a listing that only they keep such a rule
  from matching waits as `publication-unavailable`. They have not while
  Marketplace's copy of the Catalog is replayed or lost its rows, while the
  item's own stream is blocked, and before its publication is there.
- A location fact applies over a row of an earlier version. A row without a
  version is from a release that wrote none, and takes a fact that is no older
  than the row.
- Units that ship leave the item's total in one fact and their hold in the next,
  which Inventory writes together. Only the second reconciles, because between
  the two the units count twice.
- Each change appends to the listing's stream and to
  `marketplace.inventory-listing-capacity-<item>`, on the group's own target
  transaction. The rows, both appends, the ledger row and the checkpoint commit
  together or not at all.

`src/lib.rs` plans the rows, `src/listing.rs` folds the streams, `src/policy.rs`
and `src/readiness.rs` evaluate the evidence, and `src/postgres.rs` reconciles.
The listing itself is folded by `chase-sets-marketplace-listing-moderation-runner`.
`src/launch.rs` holds the policy that applies where no stored one does;
`inventory-supply-runner-launch-policy.test.ts` compares it with the
incumbent's.

## Differences from the incumbent

- A payload value, stored listing or stored policy that no command writes
  stalls the group until an operator hands it back. The incumbent coerces some
  of these and quarantines others. A listing created before listings recorded
  `selectedOptions` does not stall: it waits as `publication-unavailable` when a
  rule reads its options, as it does on the incumbent.
- The incumbent reads the policy through a cache of its own. This port reads it
  on every recovery, so a policy that was just activated applies at once.
- The listing's stream is appended to before the item's capacity stream. The
  positions of one change therefore differ, and nothing reads them against each
  other. Two writers of the same streams can still deadlock when one fact
  changes several listings. PostgreSQL ends one of them: the page is applied
  again, or the seller's command meets the conflict its store already reports
  for a moved stream.
- A stream that moves between the read and the append is transient: the page
  rolls back and nothing is quarantined.
- A database failure while a listing recovers is transient. The incumbent
  records `publication-unavailable` on the listing and goes on.
- The incumbent stores an aggregate snapshot of a listing when the last one is
  a hundred events old. This port always reads the whole stream and stores none.
  A snapshot is a cache.
- The commit notification for the wake relay is sent only when the worker says
  its own Marketplace event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_INVENTORY_SUPPLY_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.

## Evidence and cutover

`inventory-supply-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own projection and listing services on separate schemas
of one disposable database. It compares every projected column, every column of
the target's events except the ids and times each appender makes for itself, the
stream heads, the reservations with their requests, the row count of every
Marketplace table, the ledger, the checkpoint and the quarantine through:

- a shortage that pauses listings, the last first, and a freed hold or a restock
  that publishes what fits; an item without its location; a registry that names
  a listing nobody created; listings a seller paused, withdrew or sells on a
  channel only; and holds placed before purposes existed
- the commit notifications, and handback in both directions
- each reason a listing waits, and a listing that becomes ready afterwards
- stored policies: the one in force with its version, selection and merged
  rules, beside an ended, a future, an older and a scheduled one
- listings held by an open repricing request, by a committed one, and by one
  whose terminal arrives late
- a lost recovery marker and an operator's rebuild
- a value this port does not evaluate, which stalls until it is corrected
- facts the incumbent quarantines, retries that are still blocked, retries that
  apply once the cause is gone, and a rebuild with blocked streams

A replay over rows that are still there finds each item and hold at its newest
version already, so it reconciles every item to the supply it has now, as the
incumbent's does. It repeats no change, but it can still append: a listing that
has come to fit, or that waits for something else, is written then instead of at
its item's next fact.

The three supply tables are logged, so a database crash or failover leaves their
rows. Only the recovery marker is lost then, and the replay that follows is one
over rows that are still there. Never empty the tables before a rebuild.

An item with no registry makes the group search `event_store_events` for the
listings created for it, by type and payload. The incumbent runs the same
search, and `marketplace_listing_created_item_idx` serves both. Before cutover,
confirm that the index is there and valid: without it the search reads every
`marketplace.listing.created` event inside the group's 5 second statement
limit.

A census copies Marketplace's own listing, capacity and seller availability
streams into its target. Name `policy-market`, `listing-catalog` and
`account-page` before this group, since a recovery reads what they write.
Before cutover, confirm that the incumbent's group has no blocked stream.

The target role needs SELECT, INSERT and UPDATE on the three supply tables;
SELECT on `platform_policy_documents`, `platform_policy_document_history`,
`marketplace_catalog_items` and `marketplace_account_pages`; SELECT and INSERT
on `event_store_events`; SELECT, INSERT and UPDATE on `event_store_streams` and
`event_owner_stream_invalidations`; SELECT and UPDATE on
`event_owner_stream_reservations` and `event_request_terminals`; SELECT on
`event_configuration_store_identity`; and USAGE on the events' position
sequence, beside the grants every group needs.
