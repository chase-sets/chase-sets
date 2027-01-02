# Channel SKU rematch

The opt-in `native-postgres` feature runs the worker's
`inventory.channel-sku-rematch` job. When a seller's answer or a Catalog change
reopens a TCGplayer SKU whose facts are already known, it works out again which
Product the SKU is, without another TCGplayer read. It writes a match, a question
for the seller or the reason the SKU is held out. Facts it cannot read are
forgotten, so that the connector reads the SKU again.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

`links.rs` and `resolution.rs` are also what the
[native API](../../../inventory-items/api/inventory-api/README.md) works out a seller's
answer with, so there is one copy of the rules and of the statements. `postgres/record.rs` is how the same API keeps
what a seller's extension read of a SKU: the job does not use it, and works with what it stored.

## What the seller answered before

A SKU that is matched again keeps what its seller answered about it, where its link still holds that, and
the link is written with the answers the SKU was resolved with. A printing they confirmed is checked like
one that only the card settles: where the card holds another printing of theirs by now, the SKU is asked
about its printing again and that one answer is dropped.

A SKU may be a slab when the seller marked it as one, or when they have a graded copy of its card in
stock. A statement that all their listings are raw outweighs the graded copy, but not the mark.

## Cards printed in one edition

A Yu-Gi-Oh! card whose whole printed number is on the list of single editions settles its own
printing (`editions.rs`): a SKU of that edition is matched without asking the seller. The item has to be
the game's card in English, and the seller's listing has to carry the same number to the letter. A SKU
of another edition, and a number that is not on the list, are asked about as before.

A card stands for one printing only. Where the seller has another printing of it already, such a SKU is
asked about too, as if the card were not on the list. Another printing counts once its SKU is matched, is
ready to be matched when the seller says that their listings are raw, or was confirmed by the seller. The
names TCGplayer has for one edition, such as `1st Edition` and `First Edition`, are one printing.

`src/yugioh-single-editions.json` is a copy of
`contracts/tcgplayer-market-observations/yugioh-single-editions.json`, because the hosts are built
without that folder. `scripts/generate-yugioh-single-editions.mjs` writes both, and a test compares
them.

## Differences from the incumbent

- A pass holds the seller's form statement, then the card's printing where the list may
  settle it or the seller confirmed it, and then the Catalog Item, before it reads the stock and works out the
  Product. A seller who changes that statement waits until the SKU is written, which
  takes several statements of 5 seconds each at most. The incumbent reads first, and
  works it out again, up to three times, when it finds under the same locks that
  something changed. Both write only what follows from the values they hold.
- Whether the list may settle a SKU is known from the number on its listing and its printing, so
  only such a SKU, or one whose printing was confirmed, takes the lock of the card's printing, and its item is not read before that. The
  incumbent reads the item first. It takes no lock for a card that turns out to be another game's or
  in another language.
- A pass takes one batch of 50, as the incumbent does, and starts no SKU after 10
  seconds. It gives the rest of its claims back, as it does when it loses its lease.
  When the database does not confirm that a transaction ended, it gives nothing back,
  and those SKUs are due again once their claims run out. The worker asks the host for
  the next batch about a second later; the incumbent's lane goes on at once.
- A SKU that fails is named in the pass's outcome, with `match-refused` when
  something stored cannot be read and `match-unavailable` otherwise. The incumbent
  fails the whole run with the first error, after it has tried every SKU. Under
  both the SKU is due again 10 minutes after it was claimed.
- A statement waits at most 5 seconds, so a Catalog Item another session holds for
  longer makes the SKU fail. The incumbent waits as long as its pool lets it.
- Three malformed stored shapes make a SKU `match-refused` here, while the incumbent
  carries on with them: an exact reference whose option ids are not strings, a
  dimension's option without an `optionId`, and a `required` that is not a boolean.
- Claims and writes are dated by the database's clock, not the worker's.

## Evidence and cutover

`../channel-sku-rematch-native-runner-parity.db.test.ts` runs the job against the
incumbent on two copies of the deployed Inventory schema. It compares every link and
form statement over two sets of 1,600 generated SKUs, one of them mostly matching, and
then changes that arrive after a claim, locked rows, unreadable items and both workers
running at once.

The target role needs these grants:

- SELECT and UPDATE on `inventory_channel_sku_links`;
- SELECT, INSERT and UPDATE on `inventory_channel_sku_form_assertions`;
- SELECT and UPDATE on `inventory_catalog_items`, which it locks and never changes;
- SELECT on `inventory_catalog_external_product_references`,
  `inventory_catalog_external_catalog_item_references` and `inventory_items`.

The two runtimes hold different leases for this job, because the incumbent's is named
after its lane. They may overlap during a handover: each claim moves the SKU's claim
generation, and only the newest claim's result is written.
