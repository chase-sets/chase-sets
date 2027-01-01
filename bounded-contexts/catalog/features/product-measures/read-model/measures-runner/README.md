# Catalog Product Measures projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-product-measures-projection` (source and target Catalog,
subscription `catalog.catalog-product-measures-projection` version 1,
revision 1, checkpoint `catalog-product-measures-projection:catalog:v1`,
streams under `catalog.`), its leased recovery and the operator's
blocked-stream retry. Its settings are checked against Catalog's
worker-graph contract, its code-defined projection group and the API's
handler set, and its statements against the incumbent's text. This crate has
no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact goes through the shared Product Measure Publication
staging (`postgres::measures`, the port of `buildProductMeasurePublicationHandlers`)
under this subscription's checkpoint key:

- `product-measures-publication-part-recorded` checks the part and stages it.
  Nothing else is written. A part whose publication goes on with the page's next
  fact is only checked: the one transaction applies both.
- `product-measures-publication-completed` takes the staged parts, or those its
  page holds, checks and assembles the publication, purges the parts and
  replaces the item's measures from the assembled products.
- `product-measures-resolved` purges the stream's staged parts and replaces
  the item's measures from its own payload's `catalogItemId` and `products`.

The replacement is the incumbent's `replaceResolvedProductMeasures`: delete
`catalog_resolved_product_measures` rows for the item, then upsert each
product in order by `productId`, with `selectedOptions` and the whole product
as `JSON.stringify` into jsonb, no missing reason and the transaction's
`now()`. The upserts of one fact go as one statement for up to 500 products,
unless its list names a product twice: then the later one replaces the earlier
one, row by row, as the incumbent's does. Values are sent as node-postgres would bind them: a string as
itself, a number or boolean through `String`, undefined and null as NULL. The
plan is `replacement` in `src/lib.rs`.

The replacement ends, as the incumbent's does, with the item's one row in
`catalog_item_product_measures`, written from the same products, sent once
more as `JSON.stringify` of the list. The row holds each different measure
once, without its product's id and selected options, and for each product id
the place of its measure and its selected options; a product named twice
keeps its last entry. The statement writes over the row the item has, after
waiting for one another transaction has not committed, and gives it the time
of the write and not of the transaction: the fill of the item rows replaces a
row only from product rows later than the row. For that reason a list
without products empties the item's row and does not remove it; an item
without a row gets none. The statement runs after the product rows, so
whatever those refuse is refused first, and both tables change in the fact's
one transaction. Every reader still uses the product rows.

The incumbent's throws quarantine the stream on both sides: a part or
completion the shared staging refuses (identity, shape, digest or a
conflicting staged part), `products` that `for...of` cannot iterate, and a
null product. Since the handler rolls back on a throw, those are decided
before any bind this port stalls on. So do PostgreSQL's rejections: an item
with no `catalog_items` row (the foreign key), a product with no `productId`
and one with no `selectedOptions` (both NOT NULL). A string `products`
iterates its characters as the incumbent does, so it reaches the NOT NULL
rejection too.

Catalog defines this group in code with no owned tables and no reset
strategy. Its reset deletes only this subscription's staged parts, so a
recovery or rebuild replays every fact over the kept rows and settles as
`replay-only` does. Catalog's `resolveCatalogItemMeasures` without an event
context also writes the table directly; this port does not change that path.

## Differences from the incumbent

- A payload that is not an object, or an array or object `catalogItemId` or
  `productId` bound as text, stalls the group without writing rather than
  being applied. The incumbent's page read refuses the first itself. It
  applies the rest (an array as a PostgreSQL array literal, an object as
  `JSON.stringify` in its jsonb key order, which this port does not
  reproduce), so the group needs a handback to pass them.
- When a stalling bind and a PostgreSQL rejection meet in one fact, the
  native runner stalls where the incumbent would quarantine.

## What the item row does not repeat

The item row names a product by the text of its `productId` in the payload.
For an object `productId`, which only the incumbent applies, that text is
PostgreSQL's and not the `JSON.stringify` text of the product row. A product
id that a later fact moves to another item leaves the first item's row as it
was. Catalog's resolver writes neither: a product id is a string that starts
with its item's id.

## Evidence and cutover

`measures-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares the resolved measures and each item's one row
(their time by its relation to the write, and the item row's to its product
rows'), the staged parts, the checkpoint, ledger and
quarantine on both sides, and checks where the native checkpoint stops. The
scenarios cover a resolved publication, a multi-part publication and its
completion, a republication that drops a product, an unfinished staged part,
handback in both directions, replay in place and operator rebuild over
tampered rows and a tampered staged part, the throws and PostgreSQL
rejections with retries, and the stalls. After a stalled replay only the
quarantine is compared, since the incumbent's replay re-applies the facts
past the stall. Before wiring, census the stored Product Measure facts for
the stalling shapes above: one such fact stalls the group until a handback.

No group gates on this checkpoint. Catalog's product picker and the seed
read `catalog_item_product_measures` directly, as the package plan of an order
and of a label do.
