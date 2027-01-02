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

The replacement is the incumbent's `replaceResolvedProductMeasures`: one
statement that writes the item's one row in `catalog_item_product_measures`
from the whole list of products, sent as `JSON.stringify`. The row holds each
different measure once, without its product's id and selected options, and for
each product id the place of its measure and its selected options; a product
named twice keeps its last entry. The statement writes over the row the item
has, after waiting for one another transaction has not committed, and gives it
the time of the write and not of the transaction. A list without products
empties the item's row and does not remove it; an item without a row gets
none. The plan is `replacement` in `src/lib.rs`.

The incumbent's throws quarantine the stream on both sides: a part or
completion the shared staging refuses (identity, shape, digest or a
conflicting staged part), `products` that `for...of` cannot iterate, and a
product without `selectedOptions`, which a null product and a character of a
string are too. Since the handler rolls back on a throw, those are decided
before the item this port may stall on. So do PostgreSQL's rejections: an item
with no `catalog_items` row (the foreign key), a product with no `productId`
(an object key must not be null), and an empty string as `products`.

Catalog defines this group in code with no owned tables and no reset
strategy. Its reset deletes only this subscription's staged parts, so a
recovery or rebuild replays every fact over the kept rows and settles as
`replay-only` does. Catalog's `resolveCatalogItemMeasures` without an event
context also writes the table directly; this port does not change that path.

## Differences from the incumbent

- A payload that is not an object, or an array or object `catalogItemId`,
  stalls the group without writing rather than being applied. The incumbent's
  page read refuses the first itself. It applies the other (an array as a
  PostgreSQL array literal, an object as its `JSON.stringify` text), so the
  group needs a handback to pass it.
- When a stalling bind and a PostgreSQL rejection meet in one fact, the
  native runner stalls where the incumbent would quarantine.

## Product ids

The row names a product by the text of its `productId` in the payload: a
number is the same product as its text, and an object is its jsonb text. The
row of one item says nothing of another's, so a product id that two items
name is in both rows. Catalog's resolver writes neither: a product id is a
string that starts with its item's id.

## Evidence and cutover

`measures-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares each item's one row, the staged parts, the
checkpoint, ledger and quarantine on both sides, and checks where the native
checkpoint stops. The scenarios cover a resolved publication, a multi-part
publication and its completion, a republication that drops a product, an unfinished staged part,
handback in both directions, replay in place and operator rebuild over
tampered rows and a tampered staged part, the throws and PostgreSQL
rejections with retries, an object product id, a product named twice, and the
stall. After a stalled replay only the quarantine is compared, since the
incumbent's replay re-applies the facts past the stall. Before wiring, census the stored Product Measure facts for
the stalling shapes above: one such fact stalls the group until a handback.

No group gates on this checkpoint. Catalog's product picker and the seed
read `catalog_item_product_measures` directly, as the package plan of an order
and of a label do.
