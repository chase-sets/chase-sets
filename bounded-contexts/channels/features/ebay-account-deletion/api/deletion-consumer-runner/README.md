# eBay account deletion consumer

The opt-in `native-postgres` feature runs the worker's
`channels.ebay-account-deletion-consumer` job. For each notice that an eBay account is
deleted, it asks eBay to revoke the seller's grant, disconnects the seller's
Connections, forgets who the seller was and records that the notice was acted on.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default. The host names the eBay
application and the credential keyring with `chase_sets_channels_ebay::keep`, and
Marketplace's and Auth's databases with `contexts::keep`, before the first pass. A
deployment without an application or a keyring still removes Connections, and asks eBay
nothing.

## When a pass ends early

A notice is settled in steps, and any of them can be the last one a process gets to:

1. It takes the notice for 60 seconds, with the row lease the incumbent takes. A
   process that dies later leaves the notice taken for the rest of that minute.
2. It checks that every Connection the notice matches can be removed.
3. It asks eBay to revoke each grant, at most three times within 10 seconds. The next
   pass asks again. No answer of eBay's proves that a grant is gone, so none is relied
   on, and asking twice for the same grant does no harm.
4. If a connector is paired with the Connection, it ends the connector's access in Auth.
   The pairing is closed in the last step; until then it stays, and gives no access.
5. It has Marketplace end what it may still write for the Connection. From here the
   Connection is closing, and the next change of it goes on from there.
6. It removes everything and records it in one transaction, which is kept whole or not
   at all. Neither the notice nor the job may have been taken over by then.

## What it decides

- Nothing is revoked at eBay for a notice until all its Connections are known to be
  removable.
- A notice that cannot be settled does not hold up the others, but for the time it takes.
- A Connection that its history says is disconnected but that still has a credential is
  refused.
- Only notices about someone who sold here are listed.
- A notice that another consumer has, or whose seller connected again or paired a
  connector meanwhile, is tried again within a minute. Otherwise a pass runs once an
  hour, and not whenever a worker starts.
- The pairing's own closing is recorded as the seller's who made it, at the time it is
  closed.
- A pass starts no notice after 10 seconds. What is left is due within a minute.
- The lease on a notice is extended before each grant is revoked and in the last
  transaction, and lasts longer than a revocation can take.
- A disconnect first notes which cards were added to stock from the seller's listings and
  which of those were managed here. That stays with the account.
- A disconnect forgets the unfinished orders and unrecorded sales that the incumbent's
  does. How many is not logged.
- Requests to eBay have the incumbent's method, address, credentials and body, without
  the headers Node adds. They use no proxy.

A pass names a Connection of each notice it could not settle, with a short code, and
never the notice or the seller. `closure-pending` and `record-unavailable` are tried
again within a minute. The others wait for the hourly run and need someone to look:

- `credential-mismatch`: the Connection and its credential disagree on whether it is
  still connected.
- `history-refused`: its history is not one the incumbent reads.
- `record-refused`: the database refused a row, or a stored record is not what the
  incumbent writes.

## Evidence and cutover

`../ebay-deletion-consumer-native-runner-parity.db.test.ts` runs the job against the
incumbent on two copies of the deployed Channels and Auth schemas and of Marketplace's
configuration journal, with one stand-in for eBay on the same machine. It compares the
requests eBay gets, every column of every table except ids and times the store decides,
and the schedule.

The host binds Channels, Marketplace, Auth and the control plane. The Channels role needs:

- SELECT and UPDATE on `channels_ebay_account_deletion_receipts`,
  `channels_ebay_seller_bindings`, `channel_connections`, `channel_connector_pairings`,
  `channel_fulfillment_orders`, `channel_outbound_operations` and
  `channel_order_history_scans`. The receipts and connections are only locked;
- SELECT and INSERT on `channels_ebay_account_deletion_completions`,
  `channels_ebay_disconnect_records`, `event_store_events`,
  `event_configuration_store_identity`, `event_configuration_guard_history` and
  `channel_seller_market_evidence_pending_withdrawals`;
- SELECT, INSERT and UPDATE on `event_store_streams`,
  `event_configuration_journal_heads`, `channel_tcgplayer_seller_binding_accounts`,
  `channel_connector_liveness_authority` and `channels_ebay_card_origins`;
- SELECT on `channels_ebay_listing_stock`;
- SELECT, INSERT, UPDATE and DELETE on `channels_ebay_account_deletion_leases`;
- SELECT and DELETE on `channels_connection_credentials`, `channels_ebay_oauth_attempts`,
  `channels_ebay_credential_refresh`, `channels_ebay_order_reads`,
  `channels_ebay_order_lines`, `channels_ebay_sale_links`, `channel_order_attention`,
  `channels_ebay_new_listings`, `channels_ebay_listing_checks`,
  `channel_seller_market_evidence_requests`, `channel_seller_market_evidence_subjects`
  and `channel_tcgplayer_seller_bindings`;
- USAGE on `event_store_events_global_position_seq`.

The Marketplace role needs SELECT on `event_configuration_store_identity`, SELECT and
INSERT on `event_configuration_guard_history`, and SELECT, INSERT and UPDATE on
`event_configuration_journal_heads`. The Auth role needs SELECT and UPDATE on
`auth_connector_grants`.

Before the cutover, confirm that the worker's pods reach eBay directly, and that the
host has the application, keyring and environment the TypeScript worker has. With
another environment, a grant is deleted here and stays good at eBay. Count the notices
that match a seller and are not settled: each is acted on in the first pass.
