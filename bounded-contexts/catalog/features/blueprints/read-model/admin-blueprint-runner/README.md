# Catalog admin blueprint detail page runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-admin-blueprint-detail-projection` (source and target Catalog,
subscription `catalog.catalog-admin-blueprint-detail-projection` version 1,
revision 1, checkpoint `catalog-admin-blueprint-detail-projection:catalog:v1`,
streams under `catalog.`), its leased recovery and the operator's
blocked-stream retry. Its settings are checked against Catalog's worker-graph
contract, `context.json`, `index.ts` and the blueprint API's handler set, its
gate against `afterCatalogSourceProjections`, and its statements and handlers
against the incumbent's text. This crate has no worker selection, grant,
readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each blueprint, component, field or dimension fact goes
through the incumbent's two layers in order:

1. `afterCatalogSourceProjections`: on the target transaction, ask whether
   the projection that writes the fact's kind's table
   (`catalog-blueprint-projection`, `catalog-component-projection`,
   `catalog-field-projection` or `catalog-dimension-projection`) has applied
   this fact. Until it has, the fact is a dependency wait: transient on both
   sides, so the group retries it.
2. `buildCatalogAdminBlueprintProjectionHandlers`:
   1. a blueprint fact refreshes its blueprint: `created` by its payload
      `blueprintId`, the others by their stream (`catalog.blueprint-<id>`);
   2. a component fact refreshes each blueprint whose `component_ids`
      contain `[componentId]` (`created` by its payload `componentId`, the
      others by their stream);
   3. a field fact refreshes each blueprint whose `field_rules` contain
      `[{fieldId}]`;
   4. `option-added`, `option-revised`, `option-deprecated` and
      `option-reactivated` refresh each blueprint whose allowed or clause
      options hold the payload `optionId`;
   5. every other dimension fact refreshes each blueprint whose dimension
      rules contain `[{dimensionId}]`, whose canonical order contains
      `[dimensionId]` or whose clauses name it.

A refresh reads the blueprint. With no row it deletes the page row.
Otherwise it reads the names its lists use in the incumbent's one dependency
statement and upserts the page row with the incumbent's statement, binding
back the blueprint's values as node-postgres would: its texts, its jsonb
name and description maps as stored (the blueprint group writes only string
texts, which `JSON.parse` and `JSON.stringify` keep), `updated_at` truncated
to whole milliseconds as a JavaScript `Date` holds it, and the named lists
as `JSON.stringify` writes them. The component and canonical dimension lists
are `asStringArray` of the stored list, each with its name or else the id.
The named field and dimension rules are the admin component detail page's
assembly, which the incumbent repeats character for character, so this
crate reuses `Rules` from `chase-sets-catalog-admin-component-runner` and
its dependency statement (`DEPENDENCIES_SQL`, which the component crate's
writer pin covers, so a change there re-pins only that writer). The plan is
`refresh` and the lists `Blueprint` in `src/lib.rs`; the statements are in
`src/postgres.rs`. An option id held by two dimensions takes the last row
the dependency statement returns, on both sides; its `UNION ALL` has no
order, so which row that is depends on PostgreSQL's plan.

The incumbent's throws quarantine the stream on both sides: a stream outside
its kind's prefix for every handler that reads the id from the stream. The
gate runs first, though, and the source projections throw on the same
streams, so in practice such a fact is never applied by its source and the
detail page groups hold on it as a dependency wait. The throw is
deterministic, so the hold is indefinite and stops the whole group, not one
stream, on both sides. The page table references `catalog_blueprints`, which
the refresh has just read, so PostgreSQL's rejections are not expected.

Catalog declares no group for this projection, so the runtime gives it a
local one: revision 1, no owned tables and no reset of its own. A recovery or
rebuild therefore re-applies every fact over the kept rows, which the runner
does as `replay-only`; each refresh reads the current blueprint and names, so
a replay restores page rows changed out of band.

## Differences from the incumbent

- A payload that is not an object, or an array or object `blueprintId`,
  `dimensionId` or `optionId` bound as text, stalls the group without writing
  rather than being applied. The incumbent's page read refuses the first
  itself. It binds the rest (an array as a PostgreSQL array literal, an object
  as `JSON.stringify` in its jsonb key order, which this port does not
  reproduce), so the group needs a handback to pass them.
- Stored rules the incumbent's refresh throws on (a null rule or clause, or an
  allowed or clause option list that is not an array) stall the group, where
  the incumbent quarantines the stream of the fact that refreshed the page.
  So do rule ids the incumbent would bind as a nested array or JSON text, and
  stored list text this port cannot parse (a number beyond a double's range,
  even in a component or canonical list, where the incumbent would drop it).
  A handback passes them as the incumbent does.
- A blueprint time beyond a JavaScript `Date`'s range, or a session
  `DateStyle` other than ISO, stalls the group, as the scope registry runner
  does; the incumbent would bind a time it could not represent or parse.
- A jsonb name or description map holding a number that `JSON.parse` rounds
  would differ. The blueprint projection writes none.

## Evidence and cutover

`admin-blueprint-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts, with the four source projections' incumbents on each
target. It compares the page table, the checkpoint, ledger and quarantine on
both sides, and checks where the native checkpoint stops. The scenarios cover
component, field, dimension, canonical dimension and option names, missing
names and options, a non-string canonical member, an attached then detached
component, clause dimensions, renames that refresh dependents by component,
field, clause and canonical dimension and option (each lookup also alone,
restoring a blanked page list once the pages exist), option reordering, odd
stored field rules, a status change of a blueprint never created, a created
fact on another stream family, a sub-millisecond blueprint time, the
dependency wait and its resume, handback in both directions, replay in place
restoring a changed page row, operator rebuild, the stalls (including a null
rule) applied on handback, a replay over stalled facts, and a fact the field
projection quarantined holding both groups.

Before wiring, census the stored blueprint, component, field and dimension
facts and the stored `catalog_blueprints` lists for the stalling shapes
above, and for non-created facts outside their kind's prefix, which hold the
admin groups indefinitely. Census the stored blueprints too: the blueprint
projection stores `dimensionRules` as given, so one whose `dimension_rules`
is not an array, or holds a rule whose `appliesWhen` is present but not an
array (JSON `null` included, which `COALESCE` does not replace), makes every
dimension and option dependents lookup fail in PostgreSQL
(`jsonb_array_elements`) on both sides, which quarantines those facts'
streams. Wire `blueprint`, `component`, `field` and `dimension` no later
than this group: until those projections move natively, this group waits on
whichever host applies them.