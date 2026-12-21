# Pricing catalog input projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-catalog-input-projection` (source Catalog, target Pricing,
subscription `pricing.catalog-input-projection` version 8, revision 1,
checkpoint `pricing-catalog-input-projection:catalog:v8`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Pricing's worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statements against the
incumbent's handler text. This crate has no worker selection, grant,
readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Pricing composes two handler sets on this subscription
(`buildPricingCatalogInputProjectionHandlers` and
`buildPricingPriceSignalCatalogProjectionHandlers`), and each Catalog fact
becomes their statements in the incumbent's order:

- Category facts insert, rename and set the status of the category input row.
- A created item upserts its input row with its English title and subtitle
  and Pricing's own copy of the marketplace slug (`slug.rs`); a display
  identity updates them. Published, retired and archived set its status, and
  category assignment and removal edit its category set.
- A field value set or cleared records the item's reference input (a value's
  `referenceId` or `reference_record_id`), then refreshes the item's product
  line from the `part-of` reference graph.
- Reference record facts upsert the record or set its status, then refresh the
  product line of every item that reaches it.
- External catalog item and product references are upserted or deleted. A
  product reference's key is the item id and its trimmed, sorted
  `dimension:option` pairs (`key.rs`); the stored options keep their text.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, a number or boolean as its `JSON.stringify` text, and the
two jsonb values as `JSON.stringify` text, whose member order jsonb discards.

The incumbent throws, which quarantines the stream, on a stream without its
prefix, a localized text key `normalizeLocaleCode` refuses, a display
subtitle that is not text, and an item id that is not text (the slug reads
its `normalize`). None of its handlers throws after a statement, so this port
finds every throw before anything it does not render. PostgreSQL's rejections
(a missing category id or reference type) quarantine on both sides. The plan
is `plan` in `src/lib.rs`; the statements run in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows. Versioned rows keep their values;
an item's `updated_at` can move back to its last write other than a product
line refresh that the replay finds already applied, on both sides alike.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. Catalog writes none.
- A localized text key outside ASCII stalls: JavaScript's case mapping may
  turn it into a valid locale or refuse it, and this port does not guess.
- A display identity title that is not text stalls; the incumbent would join
  its `String` form into the slug. Catalog writes text.
- Two or more product options with a character outside `[_0-9A-Za-z-]` stall:
  their order is ICU's root collation through `localeCompare`, which this port
  reproduces only over identifiers. A single option needs no comparison.

## Evidence and cutover

`pricing-catalog-input-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Catalog facts. It compares all six tables (times and
jsonb as the server renders them), the checkpoint, the ledger and quarantine
through:

- a localized category name, a revision, every status and a status for a
  category Pricing never saw
- a product line and a set that is part of it, a record that names its own
  id, a renamed line refreshing its items and a set reference by either key
  that resolves and then clears
- localized and plain item titles, a display identity, every item status,
  duplicate and removed categories
- external item references linked and unlinked, and product references with
  untrimmed, unsorted, partly invalid options
- handback in both directions, replay in place and operator rebuild
- the incumbent's throws (a stream without its prefix, a refused locale, a
  numeric subtitle, a numeric item id) and PostgreSQL's rejections (a missing
  category id and reference type), with a deferred fact and retries
- a replay that stops on blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.