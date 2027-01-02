# Marketplace catalog mirror projection runner

The opt-in `native-postgres` feature runs one leased pass of
`marketplace-catalog-item-projection` (source Catalog, target Marketplace,
subscription `marketplace.catalog-item-projection` version 4, revision 1,
checkpoint `marketplace-catalog-item-projection:catalog:v4`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Marketplace's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the 25 subscribed Catalog facts becomes the steps of
the incumbent `buildMarketplaceCatalogProjectionHandlers`:

- The shared `buildCatalogMirrorProjectionHandlers` with Marketplace's options
  (`tablePrefix: "marketplace_catalog"`, `retired` on retirement, the
  `displayIdentityResolved` handler, and the defaults for everything else:
  `active` on publication, `archived` on archive, no schema refresh on
  publication, and a draft status for new blueprints). The plan, statements,
  localized text and schema building come from the shared
  [`chase-sets-catalog-mirror`](../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror)
  crate.
- `buildProductMeasurePublicationHandlers` around Marketplace's replacement
  handler. A publication part is checked and staged under the subscription's
  checkpoint key; its completion reads the staged parts, assembles them as
  `@chase-sets/product-measures` does (digest included, from the shared
  crate's `measures` module), purges them and replaces the item's
  `product_measure_snapshots`. A direct resolution purges the stream's staged
  parts and replaces the snapshots with its `products`, or `[]` when they are
  not a list.
- The category handlers: an item's category list (assigned and removed, with
  the item from its `catalog.item-` stream), and categories created, revised,
  published, deprecated and archived with `categoryName`'s name. Revisions and
  status changes take the category from the stream by cutting
  `"catalog.category-".length` UTF-16 code units, without checking them, as
  the incumbent's `slice` does.

`src/sql.rs` holds Marketplace's own statements and the staging statements;
`tests.rs` re-derives each one from the TypeScript. `src/postgres.rs` executes
the steps, reading the mirror back to rebuild product schemas in the target
transaction. The group's own reset deletes the parts staged under its
checkpoint key, as the incumbent's `resetProductMeasurePublicationParts` does.

The incumbent's throws quarantine the stream with the shared runner's fixed
rejection message: a stream without the mirror's prefix, a locale
`normalizeLocaleCode` rejects, a display identity subtitle that is not a
string, a publication part or completion that fails the contract's checks,
digest or stream identity, and a conflicting staged part.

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
- A localized text key with a character outside ASCII stalls the group, as do
  stored blueprint rules outside the shapes the shared crate's README lists.
- A category name whose `values` is an array stalls the group: `categoryName`
  reads it through the array's own and inherited members, which this port
  does not reproduce. A plain object's inherited members (`constructor` and
  the rest of `Object.prototype`) are reproduced.
- A category stream whose cut falls inside a UTF-16 surrogate pair stalls the
  group.
- A thrown or rejected fact fails with the shared runner's fixed message; the
  incumbent records its own. The ledger and checkpoint are otherwise the same.

## Evidence boundary

Unit tests check the settings against the contract and group, Marketplace's
options and statements against the TypeScript, `categoryName`, the stream cut
and the planned steps, and that the shared crate's JavaScript helpers agree
with the shared runner's. They do not establish database parity. The opt-in
[`catalog-item-native-runner-parity.db.test.ts`](../catalog-item-native-runner-parity.db.test.ts)
runs the native runner against the subscription Marketplace's worker builds
from its manifest, with the group's own reset, and compares every mirror table
including categories and measure snapshots, the staged parts, the application
ledger, quarantine, generations and receipts. Besides the shared mirror's
cases, it covers display identities, categories with every status and name
shape above, an unchecked category stream, category lists with duplicates,
numbers and removals, direct resolutions (including products that are not a
list and an item the mirror lacks), a publication in two parts, a part left
staged, another key's staged part that no reset touches, a stray part the
group's reset clears, a publication with a wrong digest, a part whose identity
does not match its stream and a category assignment on another stream prefix.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`MARKETPLACE_CATALOG_ITEM_RUNNER_PG_MAJOR=16`. Set
`MARKETPLACE_CATALOG_ITEM_RUNNER_URL` to a literal 127.0.0.1 nondefault port,
with database and disposable superuser owner both
`marketplace_catalog_runner_parity` and an independent 64-hex password. Set
the database comment externally to `marketplace-catalog-runner-parity:`
followed by the fresh 64-hex `MARKETPLACE_CATALOG_ITEM_RUNNER_MARKER`. Set
`MARKETPLACE_CATALOG_ITEM_RUNNER_BINARY` to the absolute path of the
`catalog_item_runner_parity` example built with `native-postgres`. Destroy the
cluster afterward. This does not prove managed authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
  the five owned tables and `event_projection_measure_publication_parts`.
- Census stored Catalog facts for non-object payloads, array or object
  members in bound positions, non-ASCII localized text keys, blueprint rules
  outside the supported shapes, category names with array `values` and
  category streams cut inside a surrogate pair, each of which would stall the
  native group.
- The group is required during bootstrap. Host the runner, then enable it in
  staging and production through the same census, canary and handback steps
  as the Discovery groups.