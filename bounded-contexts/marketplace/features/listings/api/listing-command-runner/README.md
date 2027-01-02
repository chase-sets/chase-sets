# Marketplace listing commands for native jobs

What Pricing's jobs ask of Marketplace's listings, for a job that runs on the shared
runner's `postgres::lane`. Its recommendations send:

- `postgres::Prices::update`: gives one of a seller's listings a price
  (`applyBulkListingPriceUpdates`).
- `postgres::create`: lists an item as a draft, at an id of the job's own
  (`createListing`).

Each first shows the job the seller's own listing as it is, or that there is none,
and the job may answer for itself instead. It is asked in the transaction that would
write the command, so nothing changes in between.

An uploaded price list sends:

- `postgres::Prices::batch`: gives several of a seller's listings their prices in one
  transaction, and records what became of each under the id of their batch
  (`applyBulkListingPriceUpdates` with a `batchId`). `postgres::size` is how many the
  policy lets one transaction take.

Its repricing rounds send:

- `postgres::Prices::reprice`: gives a listing the price a round planned, unless it
  changes too little.
- `postgres::pause`: pauses a listing whose policy waits for input
  (`pauseListing`).
- `postgres::publish`: puts such a listing back on sale (`publishListing`).

A round says how it found the listing when it planned: its status, the reason of its
pause and, for a price, what it costs. A listing that is so no longer is left alone and
the answer is `Conflict`. Its photos and its offers may have changed. A price that would
change too little is not held against that, as with the incumbent: it is `Succeeded`, and
the publish after it finds the change. A publish has to find the version its price left
the listing at.

Marketplace's own job for unlisted stock sends, in transactions of its own:

- `postgres::stock::create`: lists an item that no listing offers, as a draft that
  follows the item's stock (`createListingForUnlistedStock`). The listing's id is a hash
  of its key.
- `postgres::stock::publish`: puts that draft on sale (`publishListing`), unless its
  seller did so already. It first asks Channels whether the item was added from an eBay
  listing that may still sell it (`src/outside.rs`), and refuses such an item.

Their answer is `Done`, `Refused` with the code of Marketplace's reason, or `Failed`,
which says nothing about the item.

The native API asks for the same decisions of a price, a pause and a certificate's number, for
whether a listing follows its stock, and for the names and hashes of attempts. It reads and
appends by itself.

This is a library. It has no lease, schedule or checkpoint. The lane that uses it
names `postgres::TARGET` as its `Lane::TERMINALS`. Each command is one
transaction of Marketplace's database under the claim of the job that sends it,
and is done once for its key however often it is sent: its events carry the
incumbent's attempt ids and metadata, so either runtime finds what the other did. A
caller learns the version the listing had, and one of four things:

- `Succeeded`: it is done, by this send or an earlier one.
- `Conflict`: its key already stands for something else, or the listing is not as
  the round planned on.
- `Refused`: Marketplace refuses it, in the words the incumbent uses.
- `Unknown`: what Marketplace has does not say, or not yet, whether it can be
  done. Nothing was written, and a later send may be decided.

`src/attempt.rs` names a command, `src/price.rs`, `src/create.rs` and `src/engine.rs`
decide, `src/batch.rs` is what a batch records, and `src/postgres.rs` with
`src/postgres/engine.rs` and `src/postgres/batch.rs` reads and appends. The
listing, its item's registry and the evidence
policy come from
`chase-sets-marketplace-inventory-supply-runner`, the item's description from
`chase-sets-marketplace-inventory-draft-consumer-runner` and the fee terms from
`chase-sets-marketplace-listing-stock-runner`.

## How it behaves

What is decided and refused, and in which words, comes from Marketplace's own
runtime and domain, whose text the unit tests pin.

- A listing that changes between a command's read and its append is decided again,
  the job's own answer included, up to three times in all. After that the job is tried
  again later. The incumbent leaves such a price as a conflict.
- A listing that an open request has reserved is settled first. One that stays
  reserved is tried again later with its job, and in a batch so are the prices of its
  transaction. The incumbent gives the others their price at once, and leaves that one unknown.
- Each price is a transaction of its own, but in a batch. One the database refuses for
  good is unknown, and the others get their price. A refusal that passes, as over a
  lock, is tried again instead.
- A batch records its outcomes in the transaction that decides them, so there is a fact
  for each transaction. The incumbent records them once all its prices are sent, up to
  200 in a fact. What a batch recorded of a listing answers for it whichever runtime
  asks, but an outcome that is unknown is decided again. A record that a batch of prices
  does not leave makes all it is asked for unknown.
- For a seller Commercial Terms does not have yet, only the draft of unlisted stock asks
  Identity. Any other command is then unknown until Commercial Terms has the account,
  but in a batch, where it is refused in the sentence for terms that give no fee.
- A listing or an item of a shape no command writes is unknown. So is one whose id no
  attempt can name, but in a batch, where it is refused and not recorded.
- A price that is less than its own fee is refused in a sentence of its own. Terms that
  give the price no fee refuse the command in another, whatever is wrong with them: a
  closed account, or none or several in force.
- Channels is asked in a session of its own while the command's transaction is open, for at
  most four seconds. Where it does not answer, the command fails and nothing is written.
- No aggregate snapshot is read or stored. A snapshot is a cache.
- The incumbent compares a round's listing before it sends the command and then
  sends the version it read. Here both are one transaction. A listing that changes
  between the two is compared again.
- The events of the repricing engine keep their ids. A price's are its key and an
  index, and one from before events recorded what was asked is known by its amount and
  its currency.
- A publish that is refused leaves the listing with what the evidence policy asks of
  it now, as the incumbent does. A round's publish is asked again after a refusal, so it
  records nothing where the listing has the same on record. One for unlisted stock records
  it each time. A round never plans for a draft, so its publish of one is unknown. So is a
  publish that has to wait for the item's Catalog facts, because a
  rule of the evidence policy asks about its Blueprint or Categories. It stores nothing.

## Evidence

The unit tests cover each refusal, the hashes of attempts, and what a job sees of a
listing. `pricing-recommendation-apply-native-runner-parity.db.test.ts`,
among the worker's tests, runs Pricing's recommendations on these commands against the
incumbent's own services, and `pricing-repricing-evaluation-native-runner-parity.db.test.ts`
there does so with its repricing rounds, both on PostgreSQL 18 and 16.
`marketplace-unlisted-stock-native-runner-parity.db.test.ts` does so with unlisted stock.

The login needs, in Marketplace, SELECT on `marketplace_supply_items`,
`marketplace_supply_locations`, `marketplace_supply_holds` (to put a listing on sale
again), `marketplace_catalog_items`, `marketplace_account_pages`,
`platform_policy_documents`, `platform_policy_document_history` and
`event_configuration_store_identity`. To put a listing on sale it also reads
whether the item's Catalog facts have arrived, with SELECT on
`event_projection_group_generations`, `event_subscription_checkpoints`,
`event_projection_recovery_markers`, `event_subscription_applications` and
`event_projection_blocked_streams`. It needs
SELECT and UPDATE on `event_owner_stream_reservations` and
`event_request_terminals`, SELECT and INSERT on `event_store_events`, SELECT,
INSERT and UPDATE on `event_store_streams` and `event_owner_stream_invalidations`,
and USAGE on the sequence of the events' position. In Commercial Terms it needs
SELECT on `commercial_terms_account_pages` and `platform_policy_documents`, and for the
draft of unlisted stock in Identity on `event_store_events`. To put that draft on sale it
needs SELECT in Channels on `channels_ebay_card_origins` and
`channels_ebay_sale_links`. The host names these
contexts with `contexts::keep` before its first pass.
