# Catalog category projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-category-projection` (source and target Catalog, subscription
`catalog.catalog-category-projection` version 1, revision 1, checkpoint
`catalog-category-projection:catalog:v1`, streams under `catalog.`), its
leased recovery and the operator's blocked-stream retry. Its settings are
checked against Catalog's worker-graph contract, `context.json` and the API's
handler set, and its statements against the incumbent's text. This crate has
no worker selection, grant, readiness, wake or serving change. The admin
category pages (`catalog-admin-category-projection`) are a separate group and
are not ported here.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the write of the incumbent
`buildCategoryProjectionHandlers`, with the values node-postgres would bind,
sent as text: a string as itself, a number or boolean through `String`,
undefined and null as NULL.

- `catalog.category.created` upserts the category as a draft by its payload
  `categoryId`.
- `catalog.category.revised` updates its key, texts, parent, display order and
  marketplace facts by the id in its stream (`catalog.category-<id>`).
- `catalog.category.published`, `deprecated` and `archived` set its status by
  the id in its stream.

Names and descriptions are `coerceLocalizedTextMap` (a description defaults
to empty): the map is written as jsonb and its English text resolved beside
it. Every write's last value is the fact's recorded time,
`event.timing.recordedAt`. There is no version guard, so the last applied fact
for a category wins on both sides. The plan is `plan` in `src/lib.rs`; the
localized text rules are mirrored from the Inventory catalog item runner in
`src/text.rs`. The category's marketplace facts (such as eBay's name for its
game) are stored as they were written: a created category without any gets
`{}`, and a revision without the member keeps what the category has. The
incumbent records no realtime invalidation for this group, and neither does
the runner.

The incumbent's throws quarantine the stream on both sides: a stream outside
`catalog.category-` for every handler but created, and a localized text key
`normalizeLocaleCode` refuses, in either map. So do PostgreSQL's rejections (a
NULL key or display order, a display order it cannot read as an integer). Each
throw is checked before any bind this port stalls on, as the incumbent throws
before node-postgres binds.

Catalog's `context.json` declares no group for this projection, so the
runtime gives it a local one: revision 1, no owned tables and no reset of its
own. A recovery or rebuild therefore re-applies every fact over the kept rows,
which the runner does as `replay-only`.

## Differences from the incumbent

- A payload that is not an object, an array or object member bound directly
  as text, or a localized text key outside ASCII stalls the group without
  writing rather than being applied. The incumbent's page read refuses the
  first itself. It applies the arrays and objects (an object as
  `JSON.stringify` in its jsonb key order, which this port does not
  reproduce), so the group needs a handback to pass them.

## Evidence and cutover

`category-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares the rows, the ledger and quarantine on both sides,
and checks where the native checkpoint stops. The scenarios cover a
category's whole lifecycle, localized texts, a revision of an unknown
category, numbers bound as text, handback in both directions, replay in
place, operator rebuild, the throws and PostgreSQL rejections with retries,
and the stalls. Before wiring, census the stored category facts for the
stalling shapes above: one such fact stalls the group until a handback.

Catalog's admin projections wait on this group through
`afterCatalogSourceProjections`, which reads its checkpoint, recovery marker,
ledger and blocked streams before building a page. The parity test therefore
compares the checkpoint position and recovery marker on both sides too.
