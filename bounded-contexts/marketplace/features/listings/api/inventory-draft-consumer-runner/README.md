# Acceptance of an import's draft listings

The opt-in `native-postgres` feature accepts one message of Inventory's: a row
an import committed, which becomes one draft listing and one receipt however
often the message comes. It is `createInventoryDraftListingConsumer`'s `accept`.
The worker's native host hands it what Inventory's `draft-listing-delivery-runner`
claims, when `WORKER_NATIVE_JOBS` lists `job:inventory.import-batch-jobs.lane-1`.

One transaction of Marketplace's database does all of it, in the incumbent's
order:

1. It checks that the receipts' migration ran and that their trigger is on.
2. It takes the message's lock, so two deliveries of one message take turns, and
   returns the receipt that is already there.
3. It locks the listing's repricing predicate, the item's capacity stream and
   the listing's stream. A repricing that still has the predicate reserved is
   settled first, and the message is then accepted from the start.
4. It takes over a draft from before there were messages, if nothing about it
   has changed. Otherwise it writes the item and its location to Marketplace's
   stock and reads the row back, quotes the fees, asks the evidence policy in
   force what the draft needs, registers the listing with the item and appends
   the draft.
5. It stores the receipt.

The item's row is what Inventory recorded of it, at the version of the item's
stream it was read at. Only its options are the message's. A row that has that
version or a later one stays as it is, so no adjustment counts twice. The draft
is made from the row, with the options in the row's order. A row of another
product than the message's, or with other options, is a conflict.

An item its own row made gets no draft once its seller has listed it, because a
draft can come long after the item. That is `listing-rejected` too.

A location that Inventory's own facts have reached keeps its name, code and
address, because the message can be older. The draft ships from the location of
the item's row, as Marketplace has it then.

A graded draft has the card Inventory recorded. It has the card's certification
number only where the message's row made the item, so that the item's id is the
row's with `inv_` for `imr_`, and where the number is in the format that evidence
policy asks of it. A row that adds to an item may have added another card. A
draft without its number waits for its seller to set one.

A message that is not the one the contract describes, or that names another
authority, row or listing than its receipt or draft does, is an
`inventory-draft-conflict` and is not to be delivered again. A product without a
shipping measure is `shipping-measure-pending`. Marketplace's own other refusals are
`listing-rejected`, a missing ledger is `receipt-ledger-not-ready`, and everything else is `unexpected-failure`. All of these may be delivered again.

The draft's id, its events' ids and the attempt in their metadata are the
incumbent's, so either runtime finds what the other wrote.

## Differences from the incumbent

- Three refusals have another code, and are delivered again on both sides. A
  zero fee cap, a shipping allowance above 100 percent and a capacity stream that
  names another item are `listing-rejected` in the incumbent and
  `unexpected-failure` here. This is from reading the incumbent. The parity spec
  has no case for them.
- A stored time with more than nine decimals, before the year 1000, or outside
  the years 0 to 9999 once in UTC, makes the message a conflict. The incumbent
  accepts what V8 reads. Inventory writes `toISOString` times.
- No statement waits longer than the pass allows, the one for the message's lock
  included.
- A commit whose end is not confirmed is refused as `unexpected-failure`, as the
  incumbent's is. The next delivery returns the receipt if there is one.
- The incumbent also keeps aggregate snapshots, a cache this port does not write.

## Evidence and grants

`inventory-draft-listing-delivery-native-runner-parity.db.test.ts`, in the
platform worker's tests, compares both runtimes' receipts, events, stream heads,
predicates, stock and row counts. Inventory's `draft-listing-delivery-runner`
says what it covers.

The role on Marketplace's database needs:

- SELECT on `bounded_context_schema_migrations`, `marketplace_catalog_items`,
  `marketplace_account_pages`, `platform_policy_documents`,
  `platform_policy_document_history` and `event_configuration_store_identity`;
- SELECT and INSERT on `marketplace_inventory_draft_receipts` and
  `event_store_events`, and USAGE on the sequence of the events' position;
- SELECT and UPDATE on `event_owner_stream_reservations` and
  `event_request_terminals`;
- SELECT, INSERT and UPDATE on `marketplace_supply_items`,
  `marketplace_supply_locations`, `event_store_streams` and
  `event_owner_stream_invalidations`.

The role on Commercial Terms' database needs SELECT on
`commercial_terms_account_pages` and `platform_policy_documents`. The role on
Identity's needs SELECT on `event_store_events`.
