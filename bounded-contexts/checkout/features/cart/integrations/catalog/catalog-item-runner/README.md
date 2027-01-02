# Checkout catalog mirror projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout-catalog-item-projection` (source Catalog, target Checkout,
subscription `checkout.catalog-item-projection` version 1, revision 1,
checkpoint `checkout-catalog-item-projection:catalog:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Checkout's worker-graph contract and the group in
`context.json`. This crate has no worker selection, grant, readiness, wake or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the 15 subscribed Catalog facts becomes the steps of
the incumbent `buildCheckoutCatalogProjectionHandlers`: the shared
`buildCatalogMirrorProjectionHandlers` with Checkout's options
(`tablePrefix: "checkout_catalog"`, the `metadataRevised` handler, and the
defaults for everything else: `active` on publication, `archived` on
retirement and archive, no schema refresh on publication, and a draft status
for new blueprints). The plan, statements, localized text and schema building
come from the shared
[`chase-sets-catalog-mirror`](../../../../../../../infrastructure/event-core-postgres/native-catalog-mirror)
crate; `src/postgres.rs` executes them, reading the mirror back to rebuild
product schemas in the target transaction.

The incumbent's plain Errors (a stream without the mirror's prefix, a locale
`normalizeLocaleCode` rejects) quarantine the stream with the shared runner's
fixed rejection message.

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

Unit tests check the settings against the contract and group, Checkout's
options and statements against the TypeScript, the planned steps, and that the
shared crate's JavaScript helpers agree with the shared runner's. They do not
establish database parity. The opt-in
[`catalog-item-native-runner-parity.db.test.ts`](../catalog-item-native-runner-parity.db.test.ts)
runs the native runner against the subscription Checkout's worker builds from
its manifest, and compares every mirror table, the application ledger,
quarantine, generations and receipts. It covers localized names in `jsonb` key
order, option labels as text, entry lists and regional maps, `label ??
labels`, rules with required flags, applicability clauses, a missing option
and unknown members, an order with a number and an unnamed dimension, rules
that are not an array, items with localized, numeric and blank values,
metadata revisions (including one for an item the mirror lacks), draft
blueprint status kept on revision and set to active on publication, schema
refreshes from assignment, dimension renames, option revisions and blueprint
revisions, an unsubscribed type, handback in both directions, a lost recovery
marker, an operator rebuild, thrown errors and PostgreSQL rejections that
quarantine and defer on both sides with operator retries, an array bind and an
unsupported rule shape that stall the native group until a handback, and a
replay with blocked streams that completes no rebuild on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`CHECKOUT_CATALOG_ITEM_RUNNER_PG_MAJOR=16`. Set
`CHECKOUT_CATALOG_ITEM_RUNNER_URL` to a literal 127.0.0.1 nondefault port,
with database and disposable superuser owner both
`checkout_catalog_runner_parity` and an independent 64-hex password. Set the
database comment externally to `checkout-catalog-runner-parity:` followed by
the fresh 64-hex `CHECKOUT_CATALOG_ITEM_RUNNER_MARKER`. Set
`CHECKOUT_CATALOG_ITEM_RUNNER_BINARY` to the absolute path of the
`catalog_item_runner_parity` example built with `native-postgres`. Destroy the
cluster afterward. This does not prove managed authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
  the four owned mirror tables.
- Census stored Catalog facts for non-object payloads, array or object
  members, non-ASCII localized text keys and blueprint rules outside the
  shapes above, each of which would stall the native group.
- The group is required during bootstrap. Host the runner, then enable it in
  staging and production through the same census, canary and handback steps
  as the Discovery groups.