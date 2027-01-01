# Marketplace unlisted stock work

The opt-in `native-postgres` feature runs one leased pass of Marketplace's job
`marketplace.unlisted-stock-work`, on the shared runner's steps. A seller asks what the
stock they have not listed would be listed at, checks the prices, and confirms them. The
job works out the prices, and after the confirmation puts the stock on sale.

The worker's native host runs it once `WORKER_NATIVE_JOBS` names
`job:marketplace.unlisted-stock-work`, as staging's and production's
workers do. It takes the incumbent's lease and schedule, so the two take turns while both know the job.

A pass takes the review that has waited longest and does one page of it:

- **Prices**: the next 500 items that have units left and no listing but a withdrawn one.
  Pricing's opening prices (`opening_prices` of `round-inputs-native`) come from the
  seller's rules, or else from the market. The page and the item it reached are stored
  together. After the last page the review is ready for the seller.
- **Listings**: the next 40 items that have a price and nothing against them. Each is
  listed as a draft that follows its stock, and then published
  (`postgres::stock` of `listing-command-runner`). After the last page the review is
  completed.

`src/lib.rs` says what is stored of an item, and `src/postgres.rs` reads and writes.

## No item is listed twice

The key of an item's commands is a hash of the pricing and the item, and the id of its
listing is a hash of that key. A pass that goes on after a worker died, or beside another
one, finds the draft or the sale by it and only does what is left. What the review records
of an item is stored in the transaction that decides it.

Before a draft is made, the item's registry and every listing on it are read in the same
transaction, and the append holds only at the version that was read. An item that anything
else has listed is recorded as `already-listed`.

## How it behaves

The statements, refusals and limits come from `unlisted-stock/api/runtime.ts`, whose text
the unit tests pin.

- What Marketplace says against an item is recorded as the reason, and the item is not
  tried again under this review.
- A failure that says nothing about the item is counted. The review waits for 30 seconds,
  and after five tries the item is recorded as `unexpected-error`.
- Items go one after another, in groups of four. A failure ends the page after its group.
  The incumbent tries the four of a group at once.
- No group begins after 30 seconds. The next pass goes on with the page.
- A draft or a sale whose stream moved since it was read is decided again, up to three
  times in all. The incumbent tries five times.
- Before a draft goes on sale, Channels is asked whether its item was added from an eBay
  listing that may still sell it. Such an item is recorded as `listed-elsewhere` and its
  draft stays. While Channels does not answer, the item is tried again as above.
- A draft and its sale are two transactions. What a listing has to show is stored with the
  sale, so a sale the database refuses leaves no
  `marketplace.listing.evidence-requirements-refreshed`. The incumbent stores that first.
- A seller whose rules need the Economics of a listing waits until Commercial Terms has
  their account and can read what they are charged. The review asks again every 30
  seconds, and the job's run counts as completed. Each time the worker logs an error with
  the seller as its `item` and `prices-wait-account-terms` or `prices-wait-fee-document`
  as its `errorCode`, as the incumbent does. Its message is "Native scheduled job item
  failed". The record normally follows the account within seconds, so a wait that goes on
  needs somebody to look at Commercial Terms.
- A review that does not say who confirmed it waits, and none of its tries is counted.
- No aggregate snapshot is read or stored. A snapshot is a cache.

## Evidence and cutover

`marketplace-unlisted-stock-native-runner-parity.db.test.ts`, among the worker's tests,
runs the example binary and the incumbent's own services on two sets of schemas of one
disposable server, for PostgreSQL 18 and 16. It compares every column of the reviews and
their items, the facts and the heads of their streams, the open requests they settle, the
schedule, the row count of every table, and the notices that wake those who follow.

Its cases include prices by rules and by the market, prices the seller typed or left out,
501 items, two sellers, each refusal the job can come to, items added from an eBay listing, a seller Commercial Terms does
not have, one whose fees it cannot read, what the database refuses for now and for good,
drafts that are changed before they go on sale, a page that takes several passes, a
worker that dies while it makes a draft and while it publishes one, a lease taken over, a
second worker of either runtime, both runtimes at the same items at once, and a review
handed back in the middle.

The TypeScript worker can take the job back at any time.

The target role needs, in Marketplace, SELECT, INSERT, UPDATE and DELETE on
`marketplace_unlisted_stock_review_items`, SELECT and UPDATE on
`marketplace_unlisted_stock_reviews`, SELECT on `marketplace_listing_pages`, and what the
README of `listing-command-runner` lists. In Pricing it needs what the README of
`round-inputs-native` lists, in Commercial Terms SELECT on
`commercial_terms_account_pages` and `platform_policy_documents`, in Inventory on
`inventory_channel_sku_links`, in Identity on `event_store_events`, and in Channels on
`channels_ebay_card_origins` and `channels_ebay_sale_links`. The control role
needs SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the lease grants
every group needs. The parity spec runs with exactly these.
