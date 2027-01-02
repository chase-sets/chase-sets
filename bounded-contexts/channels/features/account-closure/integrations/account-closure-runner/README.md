# Channel account closure runner

The opt-in `native-postgres` feature runs the Channels reaction to a closed Chase Sets
account, `channel-account-closure`. It refuses the account new channel connections, ends
its eBay and TCGplayer Connections, and deletes what must not outlive the account. It
contacts neither marketplace.

This crate selects nothing. The worker's native host serves the group as
`account-closure` when `WORKER_NATIVE_PROJECTION_GROUPS` lists it, and otherwise the
TypeScript reaction runs it. The host names Marketplace's and Auth's databases with
`contexts::keep` before the first pass.

## How a closure runs

A closure commits in steps and writes to two other databases, so it cannot run in the
transaction that applies the fact. The handler only asks whether anything is left to do.
If there is, the transaction rolls back, the work below runs, and the fact is applied
again in the same pass. A second time that finds work left ends the pass.

1. It records that the account may not connect a channel again. That commits first, so
   whatever starts later is refused and whatever started earlier is found below.
2. For each Connection it ends the access of a paired connector in Auth, has Marketplace
   end what it may still write for the Connection, and then disconnects it in one
   transaction. Which cards were added to stock from eBay listings, and which of those
   were managed here, is noted before that is forgotten. The one that ends the eBay
   Connections also deletes the seller's eBay setup and clears what its checks found,
   which names the seller's policies and locations.
3. It deletes the TCGplayer data in statements of at most 5,000 rows, 200 of them for
   one closure.

Every step can be the last one a process gets to. The next pass goes on from there, and
doing a step again changes nothing. A replay finds every closed account clear.

## What it decides

- A fault in one marketplace's part does not keep the other's data from being deleted. Of
  several faults, one that somebody must repair counts before one that ends by itself.
- When another change holds a Connection, or Marketplace or Auth cannot be reached, the
  pass ends and the fact is tried again. Closures after it wait too, as the incumbent's do.
- A Connection whose credential is missing, or a stored record that is not what the
  incumbent writes, blocks this account's stream. Other accounts' closures go on.
- An account closure that forgets TCGplayer orders nobody read says how many, with the
  Connection's id.

It differs from the incumbent in these ways:

- Auth ends a connector's access before the Channels transaction, not during it. When
  that transaction fails, the connector has lost its access and its pairing is still
  open until the next pass. A pairing that was made or used meanwhile is left for the
  next pass.
- A statement that the database refuses for its data while a Connection is ended blocks
  the account's stream.
- No closure starts later than 30 seconds into a pass, and the deletion of TCGplayer data
  in step 3 stops there. A closure that has started still ends its Connections. What is
  left goes on in the next pass. A statement may run for 15 seconds.
- How many unfinished eBay orders were forgotten is not logged.

## Evidence and cutover

`../account-closure-native-runner-parity.db.test.ts` runs both runtimes on copies of the
deployed Channels and Auth schemas and of Marketplace's configuration journal. It
compares every column of every table, except ids and times that the store decides, and
what each runtime recorded about the facts.

A census rebuilds this group into an empty Channels, where only the history of the
Connections is copied. It shows whether each stored closure can be read, not what a
closure would do. Marketplace and Auth sessions refuse writes in a census.

Before the cutover, count the blocked streams of the group and the closed accounts that
still have an open Connection: each of those is closed in the first pass.

The host binds Identity, Channels, Marketplace, Auth and the control plane. Beside what
every group's target needs, the Channels role needs:

- SELECT and UPDATE on `channels_ebay_seller_bindings`, `channels_ebay_setup_cycles`,
  `channel_connections`, `channel_connector_pairings`, `channel_fulfillment_orders` and
  `channel_outbound_operations`, and UPDATE on `channel_order_history_scans`;
- SELECT and INSERT on `channels_ebay_closed_accounts`, `channels_ebay_disconnect_records`,
  `event_store_events`, `event_configuration_store_identity`,
  `event_configuration_guard_history` and
  `channel_seller_market_evidence_pending_withdrawals`;
- SELECT, INSERT and UPDATE on `event_store_streams`, `event_configuration_journal_heads`,
  `channel_tcgplayer_seller_binding_accounts`, `channel_connector_liveness_authority` and
  `channels_ebay_card_origins`;
- SELECT and DELETE on the eBay, evidence and seller binding tables a disconnect clears,
  and on the tables listed in `src/tcgplayer.rs`. The parity test's `setup` names each;
- SELECT on `channel_connector_inbound_events`, `channel_order_observations` and
  `channels_ebay_listing_stock`;
- USAGE on `event_store_events_global_position_seq`.

The Marketplace role needs SELECT on `event_configuration_store_identity`, SELECT and
INSERT on `event_configuration_guard_history`, and SELECT, INSERT and UPDATE on
`event_configuration_journal_heads`. The Auth role needs SELECT and UPDATE on
`auth_connector_grants`.
