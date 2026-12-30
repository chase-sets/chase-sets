# Product selections in the native API

Which product a choice of options names, and what is wrong with a choice that names none:
[`contracts/product-selection`](../../../contracts/product-selection/index.ts) in Rust, for the contexts of the
[native platform API](../../../deployables/platform-api/native/README.md) that keep an item's product schema.

It reads a schema that a context has already loaded, and opens no session. `product` answers in the words of
`resolveProductSelection`. The parts it is made of are open to a context that asks the same schema something else, as
Inventory does for a graded card.

A schema is read part by part. One that lacks a part the question needs is `Misshapen`.

Catalog has a resolver of its own,
[`product-selection`](../../../bounded-contexts/catalog/support/request-support/product-selection/README.md). It reads
the blueprint's rules from Catalog's tables, and refuses a choice in Catalog's words.
