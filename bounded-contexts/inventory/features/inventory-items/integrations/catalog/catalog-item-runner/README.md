# Inventory catalog mirror projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-catalog-item-projection` (source Catalog, target Inventory,
subscription `inventory.catalog-item-projection` version 5, revision 1,
checkpoint `inventory-catalog-item-projection:catalog:v5`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Inventory's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the 23 subscribed Catalog facts becomes the steps of
the incumbent `buildInventoryCatalogItemProjectionHandlers`: the shared
`buildCatalogMirrorProjectionHandlers` with Inventory's options (no draft
blueprint status, a schema refresh on publication, the display identity
handler, the default `active` and `archived` statuses), then Inventory's own
reference, GTIN and card evidence handlers. Values are bound as node-postgres
would bind them, sent as text. The pure plan is `plan` in `src/lib.rs`; the
statements in `src/sql.rs` are the incumbent's text with Inventory's table
names, and `tests.rs` re-derives each one from the TypeScript sources.

- Localized names and labels follow `@chase-sets/localization/core`
  (`src/text.rs`): JavaScript's `trim`, `normalizeLocaleCode`, and a later
  entry for a locale replacing an earlier one in the order JavaScript reads
  the parsed `jsonb` (shorter keys first, then by bytes).
- A product schema is rebuilt as `buildVersionSchema` builds it
  (`src/schema.rs`), from the blueprint, dimension and option rows read in the
  target transaction, and written through `JSON.stringify`'s number rendering.
  An item's refresh writes its stored time back at millisecond precision, as
  node-postgres sends the `Date` it read.
- A card evidence change reopens the item's decided channel SKU links with
  `reopenChannelSkuLinksForCatalogItem`'s statement, which locks their fences
  first; an unchanged value reopens nothing.
- The incumbent's plain Errors (a stream without the mirror's prefix, a locale
  `normalizeLocaleCode` rejects, a display identity subtitle without `trim`)
  quarantine the stream with the shared runner's fixed rejection message.

A fact about a dimension, an option or a blueprint writes the new schema to every
card of each blueprint it touches, 500 cards a statement. A transaction begins no
further statement after 10 s. It then keeps the last card's id in
`event_projection_cascade_progress`, and the next pass goes on behind it. The
checkpoint stays before the fact until every card is done, so no later fact is applied
meanwhile, and until then some cards show the old schema and some the new one. If the
group goes to the incumbent in between, that applies the whole fact again and ends with
the same rows; the kept id then stays until the group's next reset, and no other fact reads
it. Cards whose stored schema stays the same are left alone. An operator's retry of such a
fact also stops after 10 s, with `cascade`, and the operation goes on in further steps.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound directly
  (which node-postgres sends as a PostgreSQL array literal or its
  `JSON.stringify` text), stalls the group without writing rather than
  quarantining its stream. The incumbent's page read refuses the first itself;
  it applies the others, so the group needs a handback to pass them.
- A localized text key with a character outside ASCII stalls the group. The
  incumbent's Unicode case mapping can accept a few such keys; this port does
  not reproduce it. A key `normalizeLocaleCode` rejects outright still
  quarantines.
- A stored blueprint whose rules are not objects with a string `dimensionId`,
  nullish or array `appliesWhen` of such objects with nullish or string-array
  `optionIds`, and nullish or string-array `allowedOptionIds`, or a stored
  option whose `applies_when` is not such an `appliesWhen`, stalls the group
  when a schema is rebuilt from it. The incumbent throws on some of these
  (quarantining the fact's stream) and builds odd schemas from the rest.
- A thrown or rejected fact fails with the shared runner's fixed message; the
  incumbent records its own. The ledger and checkpoint are otherwise the same.

## Evidence boundary

Unit tests check the settings against the contract and group, the statement
text, the planned steps and binds, localized text and schema building. They do
not establish database parity. The opt-in
[`catalog-item-native-runner-parity.db.test.ts`](../catalog-item-native-runner-parity.db.test.ts)
runs the native runner against the subscription Inventory's worker builds from
its manifest, and compares every mirror table, the channel SKU links, the
application ledger, quarantine, generations and receipts. It covers localized
names in `jsonb` key order, option labels as text, entry lists with repeated
locales and regional maps, `label ?? labels`, rules with required flags,
applicability clauses, a missing option and unknown members, an order with a
number and an unnamed dimension, rules that are not an array, items with
localized, numeric and blank values, schema refreshes from assignment,
publication, dimension renames, option revisions and blueprint revisions,
references and GTINs linked and unlinked, card evidence that reopens decided
links once and leaves unchanged, blank and other-field values alone, an
unsubscribed type, handback in both directions, a lost recovery marker, an
operator rebuild, thrown errors and PostgreSQL rejections that quarantine and
defer on both sides with operator retries, an array bind and an unsupported
rule shape that stall the native group until a handback, and a replay with
blocked streams that completes no rebuild on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_CATALOG_ITEM_RUNNER_PG_MAJOR=16`. Set
`INVENTORY_CATALOG_ITEM_RUNNER_URL` to a literal 127.0.0.1 nondefault port,
with database and disposable superuser owner both `catalog_item_runner_parity`
and an independent 64-hex password. Set the database comment externally to
`catalog-item-runner-parity:` followed by the fresh 64-hex
`INVENTORY_CATALOG_ITEM_RUNNER_MARKER`. Set
`INVENTORY_CATALOG_ITEM_RUNNER_BINARY` to the absolute path of the
`catalog_item_runner_parity` example built with `native-postgres`. Destroy the
cluster afterward. This does not prove managed authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
  the six owned mirror tables and `inventory_catalog_gtins`, and `SELECT` and
  `UPDATE` on `inventory_channel_sku_links` and `inventory_channel_sku_fences`
  (the reopen locks fences `FOR UPDATE`).
- Census stored Catalog facts for non-object payloads, array or object
  members, non-ASCII localized text keys and blueprint rules outside the
  shapes above, each of which would stall the native group.
- The group is required during bootstrap. Host the runner, then enable it in
  staging and production through the same census, canary and handback steps
  as the Discovery groups. Checkout's and Marketplace's mirrors use the same
  shared handlers with their own options and are not covered here.