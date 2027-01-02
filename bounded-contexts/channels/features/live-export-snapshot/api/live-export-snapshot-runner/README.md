# Channels live export snapshot runner

The opt-in `native-postgres` feature runs one pass of
`channels-live-export-snapshots`, the worker job that works on the TCGplayer Live
exports a seller's connector sent. It runs on the shared runner's `run_steps_fenced`
under the job's own lease and schedule row, so it and the TypeScript worker never run
the job at the same time. The native host runs it when `WORKER_NATIVE_JOBS` names it;
the cutover runbook says which workers do. It reads what the connector already stored and
contacts no provider.

## A pass

A pass has four steps, in this order. One that fails keeps no other from its turn, and
neither does one connection, listing or run that fails.

1. **Exports.** For twenty connections whose connector may read SKUs, Inventory is given
   what the newest export lists (`chase-sets-inventory-channel-sku-read-port`). Then
   twenty connections have the next hundred exports they sent stored as snapshots, and
   Inventory queues its own check of the newest
   (`chase-sets-inventory-live-export-checker`). One that cannot be read is passed over.
   Both begin with the connections that waited longest. A connection's turn is kept before
   it begins, so one that fails, or that has more exports than its turn has time for,
   comes after the others in a later pass.
   A connection's exports are one pass's at a time: its claim lasts two minutes, and its
   cursor moves last. One that ended keeps no export, also when it ends while one is
   stored.
   An export may name the seller's listings with photos beside its rows. They count toward
   the size it may have and are kept with its snapshot, in `custom_listings`, and nothing
   else is made of them. An export that does not name any leaves that null, which is not
   the same as an empty list.
2. **Links.** Every five minutes, twenty stores have each listing manage the TCGplayer
   listing the seller already had, where one SKU of the newest snapshot and one listing
   are the same product. A listing also lets go of a row that is another product after
   all, and a row changes hands once the listing that held it is gone. At most two
   hundred listings of a store change in a pass, and TCGplayer is sent nothing for it.
3. **Stopped listings.** Up to two hundred listings whose last change nobody could
   confirm go on. A change the newest export shows is recorded as applied, and any other
   is queued again: three times, and then once a day.
4. **Ended syncs.** Twenty manual syncs that ended and still hold listings paused put
   them back on sale (`chase-sets-marketplace-inbound-clamp-releaser`), once the
   seller's connector checks in on time.

The result counts what the steps listed (`due`), what was done of it without a failure
(`ran`), and the exports stored, listings changed and syncs released (`acted`).

## Grants

The host names three databases beside the control plane: Channels', Inventory's and
Marketplace's. The parity spec grants exactly these:

- Channels: SELECT on `channel_connections`, `channel_connector_pairings`,
  `channel_connector_inbound_events`, `channel_connector_inbound_payloads`,
  `channel_connector_liveness_authority`, `platform_policy_documents`,
  `channel_sync_runs`, `channel_sync_run_rows`, `channels_connection_facts`,
  `channels_connection_publication_settings`, `channels_listing_publication_facts`,
  `channels_seller_availability_facts`, `channels_inventory_item_facts`,
  `channels_inventory_hold_facts`, `channels_catalog_item_category_facts`,
  `channels_external_catalog_item_reference_facts`,
  `channels_external_product_reference_facts`, `channels_channel_listing_links`,
  `event_subscription_applications`, `event_subscription_checkpoints` and
  `event_projection_blocked_streams`;
  SELECT, INSERT and UPDATE on `channel_live_export_consumer`, `channel_outbound_lanes`,
  `channel_outbound_operations`, `channels_inventory_allocation_facts` and
  `event_store_streams`; SELECT and INSERT on `channel_inventory_snapshots`,
  `channel_inventory_snapshot_rows`, `channels_channel_publication_operations` and
  `event_store_events`; SELECT and UPDATE on `channels_manual_sync_clamp_status`; INSERT
  on `channel_tcgplayer_row_handovers`; and USAGE on
  `event_store_events_global_position_seq`.
- Inventory: those of the SKU read port and of the live export checker, in their READMEs.
- Marketplace: those of the inbound clamp releaser, in its README.
- Control plane: SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
  `platform_control_lease_fencing_tokens`; SELECT, INSERT and UPDATE on
  `platform_scheduled_runners`.

## Differences from the incumbent

- A step begins nothing more after its first five seconds, nothing begins after a pass's
  first 30, and a pass is stopped at 60. An item that was begun goes on until 40 seconds
  into the pass, but Inventory is told of an export for the first 25 only, so that the
  later steps have their turns. An export that Inventory was not told of by then, or whose
  check is not queued, is offered again, and the rows of a large one that Inventory has by
  then stay. A statement ends after 15 seconds, and one that records a listing after
  five, as the incumbent's does. What a step had no time for is due again in
  the next pass. A connection in the middle of its exports keeps its cursor. The incumbent
  has no such limits.
- Exports that an earlier pass stored before it stopped are not loaded again, except the
  one Inventory checks. The incumbent loads all of them.
- When another writer changes a listing while the pass waits for it, native decides on
  what that writer left. The incumbent refuses, and plans the listing again five minutes
  later.
- A pass in which something failed is recorded as completed, and names each failure. The
  incumbent throws the first one, and its pass is not.
- An error is a fixed code.
- An export that Inventory refuses to check is named with `check-refused`. Its marker keeps
  the reason, as it does with the incumbent. A large one whose rows are not all staged yet is
  named with `check-unfinished`, and the next pass goes on with it.
- A change that is sent again is refused when the listing's last event has a member its
  contract does not name.
- A host with a commit wake context is told of the listing events of the second and third
  step too. The incumbent wakes nobody for them, so their readers find them at their next
  poll.
- Putting a listing back on sale is one transaction. The releaser's README says what else
  follows from that. The listings of a large sync go back on sale over several passes, as
  many in each as its step has time for.

Which exports, listings and runs a step takes, and what one that failed waits for, is as
the incumbent has it, so both leave the same rows.

## Seller data

An export holds what a seller has for sale, with prices and quantities. No error or log
line of this crate carries a value from one.

## Evidence and cutover

`live-export-snapshots-native-runner-parity.db.test.ts` runs the example binary beside the
worker's own scheduled runner, each over its own copy of Channels', Inventory's,
Marketplace's and the control plane's deployed schemas in one disposable database. After
every turn it compares every table of the three contexts, the stored events with their
contexts, and the schedule rows, and the receipts at its end name what each turn did. Only
`event_store_aggregate_snapshots` is left out, a cache the native pass does not use. It
covers:

- connections that may and may not read SKUs, first, later, repeated and older exports,
  SKUs in stock that go ahead of sold-out ones, and those that stay where they are,
  expired and unreadable ones, foils that wait for their Item, checks that ended, and the
  operator's limits
- linking, following a row to another condition, letting go of one, handing one over, and
  a listing another writer linked first
- stopped changes that an export shows, does not show or shows too early, that were tried
  three times, that a newer change replaced, and that cannot be read
- syncs that hold listings alone, together, unconfirmed or without stock, whose seller
  changed them, or whose connector is silent
- a connection that ended before a pass, and one that ends while a pass stores its export
- a claim held by another pass, a claim, lease and session lost while a step waits, a
  rival that moves a listing first, and a write refused in each step
- connections that fail in every pass, in both parts of the first step, beside ones that wait
  behind them
- more than a hundred exports, twenty connections, two hundred listings and twenty syncs,
  a slow database, an export that Inventory cannot check in time, a large one that a later
  pass of either runtime goes on with, that a newer one replaces, whose location changes
  and one of whose parts fails, the first three steps
  failing in the pass whose fourth does its work, and the first three steps run by both
  runtimes at once over the same databases

The release step is not run by both at once. The incumbent commits its clamp and its
publication apart, so what a rival sees between them is not one state to compare.

The unit tests pin the incumbent's statements, schedule and decisions, and compare the
pure rules with answers taken from the incumbent.

Cutover needs the three databases' bindings and the grants above. A pass holds one export
at a time as the text the database sends, and reads each row from it when the row is
needed; it stores them 1,000 to a statement, in one transaction. Its process held at most
47 MiB for an export of 28,060 rows, and 115 MiB for 65,000 (a release build on PostgreSQL
16, 2027-01-01). A slower database
needs more passes for it: Inventory keeps the rows a pass staged, and its check begins once
all are there. The statement that queues its check is a single one and has 15 seconds. A store that is
named with `snapshots.<connection>:record-unavailable` in pass after pass needs the job
handed back.
