# Outbound listing changes

The opt-in `native-postgres` feature runs one pass of
`job:channels.outbound-operations.lane-1`, the worker lane that keeps sellers' listings on
eBay as Chase Sets wants them. It sends each change of price or quantity and takes listings
off sale that were withdrawn. It also asks sellers' extensions for the TCGplayer Live
exports that are due, and settles what a stopped worker or extension left open.

The smaller `runs` feature has only how the changes for a sync run are taken and how the run
and its operations end, without eBay's client. Channels' API composes and ends a seller's own
run with it, and settles what a seller's extension reports of its work and, where it uploaded
some, of the run of that (`postgres/reports.rs`). That happens on the API's transaction, which
holds the connection, and a report that is not taken whole is rolled back there. A change the
extension found already made is done without an upload once the newest Live export shows it
(`postgres/in_place.rs`).

This crate selects nothing. The worker's native host runs the lane when `WORKER_NATIVE_JOBS`
lists it, which is empty by default. The host calls `chase_sets_channels_ebay::keep` with the
eBay application and the credential keyring before the first pass, and names Inventory's
database (`FURTHER`). It and the TypeScript worker hold the same lane lease, so they never
run it at the same time.

The worker asks `outboundWorkWaitingSql` (`../../read-model/waiting-work.ts`) every second,
and takes the host only when that finds a row. The question knows nothing of holds, of a
provider's limits or of how often an export is asked for, so a pass may find nothing to do.

## A pass

1. Claims that lapsed are cleared up: order pulls and Live exports wait again, a shipment a
   seller's extension had begun to report ends as `outcome-unknown`, and what waited for a
   connection that ended is ended too. An update that a stopped worker had begun is
   `outcome-unknown`, which stops that listing until somebody looks at it. These end one by
   one, up to 10 seconds into the pass and at most 64 of them, and one that fails is left to
   the next pass. A clear-up that fails does not hold up the listings.
2. The Live exports that are due are asked for, up to 15 seconds into the pass.
   One is due ahead of its time while a change waits for what TCGplayer shows: one that nobody
   could confirm, or one held since the listing's last change was moved to Live. At most one is
   asked for in 30 minutes that way.
3. Up to 20 seconds into the pass, one claim takes the operations that are due, one for each
   listing and no more than the provider's budget allows. Those held back by the kill switch,
   by an operator or by a seller who is switching over stay as they are.
4. The operations of a claim are attempted side by side. eBay is asked what the listing says
   now, and changed only where that differs. No transaction is open while eBay is asked. Each
   attempt settles in a transaction of its own as soon as it has an answer. One that eBay
   refused for now ends as `superseded-by-newer-desired-state` where a newer change to the
   same listing waits, which is then sent with attempts of its own.

A listing is taken off sale by setting its quantity to 0. Where eBay refuses that with
`validation`, the stock behind the listing decides: what the item has in all, less its active
holds.

- Nothing left: the listing is ended. One that eBay no longer has counts as ended.
- Something left: the listing stays up and the refusal stands, so the listing waits for
  somebody, or for the worker to send it again after 6 hours.
- Not known, because the item's or the listing's facts are missing or could not be read: the
  listing stays up, and the change is `provider-unavailable` and tried again soon.

The result counts the claims cleared up, the exports asked for and the operations taken up
(`due`), and those that did not fail (`ran`). A pass in which one failed is not recorded as
completed. The others still have their turn.

## When a pass ends early

- What eBay is asked ends 40 seconds into the pass. A change that was cut off then, by a
  database error or by a lost lease is `provider-unavailable` and is tried again after the
  budget's wait. The next attempt reads the listing first, so a change eBay had already made
  is not sent twice.
- An attempt that takes longer than the budget's `maxBackoffMs` is cancelled and recorded as
  `outcome-unknown`.
- What eBay answered is recorded while the claim stands, even where the worker lost the lane's
  lease meanwhile. Nothing else is written without the lease.
- An attempt whose claim was given to somebody else meanwhile fails alone (`stale-fence`).

## Where it differs from the incumbent

- It has one lane. A deployment that sets `CHANNELS_OUTBOUND_OPERATION_LANE_COUNT` higher keeps
  the others on TypeScript.
- Attempts are settled one by one, not first together at the end of a claim, so
  `channel_provider_rate_state.revision` counts differently. The numbers it guards are the same.
- A host with a commit wake context is told of this lane's Channels events. The incumbent
  tells nobody.
- Read-backs of a TCGplayer sync that are already stored are not checked for their shape again.
- Of the settlement of a sync run's members, it has only what an expired claim, a seller's word on
  a run of their own and an extension's word on what it uploaded can end as.
- Scheduling order pulls is left out, because no deployment has the authority it needs.
- What eBay refused is logged in the incumbent's words (`src/refusal.rs`), and so is a change
  for which no answer came at all, which the incumbent does not log. The lines are in the
  worker's log as `native-host.noted`, cut at 2,000 characters.
- Requests to eBay have the incumbent's method, address, credentials and body, without the
  headers Node adds. They use no proxy.

New listings are not made here. A `publish` operation is refused with `validation`, as in the
incumbent.

A budget policy that cannot be read ends the pass before anything is claimed.

## Evidence and cutover

`../outbound-operations-pass-native-runner-parity.db.test.ts` runs the lane against the
incumbent, each over its own copy of the deployed Channels and Inventory schemas, with one
stand-in for eBay on the same machine. After each pass it compares the requests eBay got
and every column of every table except ids a store decides and the revision named above. It
covers price and quantity changes, newer ones that replace a refused one, withdrawn
listings, the stock behind one eBay does not let go to zero, sales read and unread, eBay's
refusals and limits, holds, budgets, connections that ended, exports, sync runs, claims
that lapsed and a database that refuses to clear one up. It also asks the worker's question
before each native pass, and fails if a pass does work that question did not find.
`../outbound-operations-native-runner-parity.db.test.ts` compares the statements
themselves.

The Channels role needs:

- SELECT on every Channels table, on `platform_policy_documents`, and on
  `event_subscription_applications`, `event_subscription_checkpoints` and
  `event_projection_blocked_streams`;
- UPDATE on `platform_policy_documents`, `channel_connections`,
  `channel_connector_pairings` and `channels_ebay_seller_bindings`, which are only locked,
  and on `channels_ebay_sale_links`, `channel_outbound_lanes`,
  `channel_order_pull_operations`, `channel_tracking_writeback_operations`,
  `channel_ready_to_ship_canaries`, `channel_sync_runs` and `channel_sync_run_rows`;
- UPDATE and DELETE on `channel_outbound_operations`;
- INSERT and UPDATE on `channel_provider_rate_state`, `channel_connection_health`,
  `channel_connection_attention`, `channel_live_export_schedules`,
  `channel_live_export_operations` and `event_store_streams`;
- INSERT on `channels_channel_publication_operations`,
  `channel_outbound_reservation_settlements` and `event_store_events`, and USAGE on
  `event_store_events_global_position_seq`.

The Inventory role needs SELECT on `inventory_switch_cutover_baselines`. The control plane role
needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover, confirm that the worker's pods reach eBay directly, that the host has the
application, keyring and environment the TypeScript worker has, and that
`CHANNELS_OUTBOUND_OPERATION_LANE_COUNT` is 1. Look for listings that already wait for
somebody (`channel_outbound_lanes.blocked_operation_id`), so that new ones stand out. A lane
can be handed back at any time: a claim that is left behind lapses, and the other runtime
clears it up.
