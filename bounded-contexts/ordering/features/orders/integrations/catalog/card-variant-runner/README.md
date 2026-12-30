# Ordering card variant projection runner

The opt-in `native-postgres` feature runs one leased pass of
`ordering-catalog-card-variant-projection` (source Catalog, target Ordering,
subscription `ordering.catalog-card-variant-projection` version 1, revision 1,
checkpoint `ordering-catalog-card-variant-projection:catalog:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Ordering's worker-graph contract and the group in
`context.json`, and its statements against the text of `card-variant.ts`. The
native host registers the group as `card-variant`, off unless a worker selects
it.

The group keeps one row for each catalog item in
`ordering_catalog_card_variants`: its Blueprint and its Card Variant. An order
copies the printing of each line from there when it is placed. The shared runner
owns the sessions, lease, transaction, application ledger and quarantine. Each
subscribed fact becomes the one upsert of
`buildOrderingCatalogCardVariantProjectionHandlers` that writes that fact's own
column:

- `blueprint-assigned`: the Blueprint's id
- `field-value-set`: the value, when the field is Card Variant
- `field-value-cleared`: nothing, when the field is Card Variant

A text is kept as it is stored, and one that is blank, or a value that is no
text, is kept as nothing. A fact of another field writes nothing.

`src/lib.rs` plans the statement, and `src/postgres.rs` binds it. A fact that
would write a row for a stream that does not begin with `catalog.item-`
quarantines that stream. The reset is replay-only, as `context.json` declares: a
replay writes every item's columns again over the kept rows.

A thrown or rejected fact fails with the shared runner's fixed message; the
incumbent records its own. The ledger and checkpoint are otherwise the same. A
payload that is not an object stalls both.

## Evidence

[`card-variant-native-runner-parity.db.test.ts`](../card-variant-native-runner-parity.db.test.ts)
runs the example binary against the subscription Ordering's worker builds from
its manifest, on separate schemas over the same stored facts. After each phase
it compares the rows, the application ledger and the quarantine, and where they
matter the checkpoint, the lease token and the group's generation. It covers each
fact's own column in either order; blank texts, other values and other fields;
more facts than one page holds; handback in both directions and a held lease; a
replay after the table and its marker are lost; an operator's rebuild; a refusal
that holds the group until it passes and one that quarantines its item, with an
operator's retry; a rebuild held open by a blocked stream; a payload that is no
object; and a stream that is not an item's.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`ORDERING_CARD_VARIANT_RUNNER_PG_MAJOR=16`. Set
`ORDERING_CARD_VARIANT_RUNNER_URL` to a literal 127.0.0.1 nondefault port, with
database and disposable superuser owner both `ordering_variant_runner_parity`
and an independent 64-hex password. Set the database comment externally to
`ordering-variant-runner-parity:` followed by the fresh 64-hex
`ORDERING_CARD_VARIANT_RUNNER_MARKER`. Set `ORDERING_CARD_VARIANT_RUNNER_BINARY`
to the absolute path of the `card_variant_runner_parity` example built with
`native-postgres`. Destroy the cluster afterward. This does not prove managed
authority or live cutover.

## Before selecting it

- Grant the native target role `SELECT`, `INSERT` and `UPDATE` on
  `ordering_catalog_card_variants`. It never deletes a row.
- Bind the Ordering database's URL. Catalog's is always bound.
- It reads none of the other groups' tables. Placing an order and
  `offer-accept` read this one's: while the group is behind, a line of a card
  that has just been published is stored without its printing.
- Census the stored facts of its three types for a payload that is not an
  object, which stalls the group, and for a stream that does not begin with
  `catalog.item-`, which is quarantined.
- Read the live group's blocked streams and any unfinished rebuild, which a
  census of facts does not show.
