# Catalog admin category pages runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-admin-category-projection` (source and target Catalog, subscription
`catalog.catalog-admin-category-projection` version 1, revision 1, checkpoint
`catalog-admin-category-projection:catalog:v1`, streams under `catalog.`), its
leased recovery and the operator's blocked-stream retry. Its settings are
checked against Catalog's worker-graph contract, `context.json`, `index.ts`
and the API's handler set, its gate against `afterCatalogSourceProjections`,
and its statements against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each category fact goes through the incumbent's three layers
in order:

1. `afterCatalogSourceProjections`: on the target transaction, ask whether
   `catalog-category-projection` has applied this fact (its checkpoint and
   recovery marker cover it, its ledger has no unapplied row for it and its
   stream is not blocked at or before it). Until it has, the fact is a
   dependency wait: transient on both sides, so the group retries it. The
   shared runner's `Handler::target_projection_applied` asks this on the
   target transaction, as the incumbent does when the source shares the
   target's database.
2. `buildCatalogAdminCategoryProjectionHandlers`: `created` refreshes the
   category named by its payload `categoryId`; `revised`, `published`,
   `deprecated` and `archived` refresh the category in their stream
   (`catalog.category-<id>`) and then each category whose parent it is. A
   refresh reads `catalog_categories`: with no row it deletes both page rows,
   otherwise it upserts the list page row and the detail page row.
3. `withCatalogAdminRealtimeInvalidation`: the `catalog:admin:categories`
   patch keyed by the fact's stream, whatever the refresh found.

The page upserts keep the incumbent's column list and conflict clause and
run as one statement that reads the category once, as the incumbent binds one
set of values into both tables. It reads the values in the statement rather
than binding them back from JavaScript: the texts and status as stored, the
jsonb name and description maps as stored (the category group writes only
string texts, which `JSON.parse` and `JSON.stringify` keep), the parent as
`{categoryId, name}` only when the parent id and the parent's name are both
non-empty (`a && b`), the marketplace facts as stored with a JSON null read as
`{}`, and `updated_at` truncated to whole milliseconds, as node-postgres reads
it into a JavaScript `Date`. The plan is `refresh` in
`src/lib.rs`, the statement is `refresh!` there.

The incumbent's throws quarantine the stream on both sides: a stream outside
`catalog.category-` for every handler but created. The gate runs first,
though, and the category projection throws on the same streams, so in
practice such a fact is never applied by that projection and both admin
groups hold on it as a dependency wait. The throw is deterministic, so a
retry of the category stream never marks the fact applied, and the hold
stops the whole group, not one stream, on both sides. The page tables
reference `catalog_categories`, which the refresh has just read, so
PostgreSQL's rejections are not expected.

Catalog declares no group for this projection, so the runtime gives it a
local one: revision 1, no owned tables and no reset of its own. A recovery or
rebuild therefore re-applies every fact over the kept rows, which the runner
does as `replay-only`; each refresh reads the current category, so a replay
restores page rows changed out of band.

## Differences from the incumbent

- A payload that is not an object, or an array or object `categoryId` on a
  created fact, stalls the group without writing rather than being applied.
  The incumbent's page read refuses the first itself. It binds the rest (an
  array as a PostgreSQL array literal, an object as `JSON.stringify` in its
  jsonb key order, which this port does not reproduce), so the group needs a
  handback to pass them.
- A jsonb name or description map holding a number that `JSON.parse` rounds
  would differ. The category projection writes none.

## Evidence and cutover

`admin-category-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts, with the category projection's incumbent on each target.
It compares both page tables, the outbox and topic heads, the checkpoint,
ledger and quarantine on both sides, and checks where the native checkpoint
stops. The scenarios cover parents and children, a revision that renames a
parent, lifecycle changes, unknown categories, a created fact on another
Catalog stream family, a sub-millisecond category time, the dependency wait
and its resume, handback in both directions, replay in place restoring a
changed page row, operator rebuild, the stalls applied on handback, a replay
over stalled facts, and a fact the category projection quarantined holding
both groups.

Before wiring, census the stored category facts for the stalling shapes
above, and for non-created category facts outside `catalog.category-`, which
hold both groups indefinitely. Wire `category` no later than this group:
until the category projection moves natively, this group waits on whichever
host applies it.
