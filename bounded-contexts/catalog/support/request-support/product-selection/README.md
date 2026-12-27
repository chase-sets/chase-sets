# Product selection

Which Product a Catalog Item and a choice of options name, for native code outside the Catalog that
holds a session on the Catalog's database. A port of
[`product-selection.ts`](../product-selection.ts) and of `resolveProduct` in
[`versioning.ts`](../../runtime-support/versioning.ts), over the same rows.

Its reader needs `SELECT` on `catalog_admin_catalog_item_detail_pages`, `catalog_blueprints` and
`catalog_dimension_options`.

An active Catalog Item whose options name no Product is `Refused`, so a caller cannot mistake it for
one that has a Product.

The Catalog's own API reads an item's rules itself and uses `Blueprint` and `applicability`. A choice
that names no Product is then a `Misfit`, in the words of `resolveProduct`.
