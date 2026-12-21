# Catalog component projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-component-projection` (source and target Catalog, subscription
`catalog.catalog-component-projection` version 1, revision 1, checkpoint
`catalog-component-projection:catalog:v1`, streams under `catalog.`), its
leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Catalog's worker-graph contract, `context.json`
and the API's handler set, and its statements against the incumbent's text.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the write of the incumbent
`buildComponentProjectionHandlers`, with the values node-postgres would bind,
sent as text: a string as itself, a number or boolean through `String`,
undefined and null as NULL.

- `catalog.component.created` upserts the component by its payload
  `componentId`, as a draft when new; a second creation keeps its status.
- `catalog.component.revised` updates its key and texts by the id in its
  stream (`catalog.component-<id>`).
- `field-rule-added` appends `JSON.stringify([{ fieldId, required }])` to
  `field_rules`, leaving out an undefined member; `dimension-rule-added`
  appends `JSON.stringify([payload])` to `dimension_rules`, so the whole
  payload is the rule.
- `field-rule-removed` and `dimension-rule-removed` keep the rules whose
  `fieldId` or `dimensionId` text differs from the bound id, so they drop
  every copy, a number matches its text, and an undefined or null id drops
  every rule.
- `rules-configured` updates the key, texts and both rule lists, each as
  `JSON.stringify` (a null list is the jsonb `null`, which a later addition
  extends into an array starting with `null`; an undefined list binds NULL,
  which the column refuses).
- `activated`, `deprecated` and `archived` set its status by the id in its
  stream.

Names and descriptions are `coerceLocalizedTextMap` (a description defaults
to empty): the map is written as jsonb and its English text resolved beside
it. Every write's last value is the fact's recorded time,
`event.timing.recordedAt`. There is no version guard, so the last applied fact
for a component wins on both sides. The plan is `plan` in `src/lib.rs`; the
localized text rules in `src/text.rs` are the Catalog field runner's,
mirrored from the Inventory catalog item runner.

After each write, in the same transaction, the runner records the
`withCatalogAdminRealtimeInvalidation` patch: a `summary` of
`catalog.adminProjection` keyed `components:<stream id>` on the
`catalog:admin:components` topic, through the shared runner's
`realtime::record_with` under Catalog's topic policy
(`catalogRealtimeTopicPolicyManifest`). A change to a component never created
writes no row but still records its patch, as the incumbent does.

The incumbent's throws quarantine the stream on both sides: a stream outside
`catalog.component-` for every handler but created, and a localized text key
`normalizeLocaleCode` refuses. So do PostgreSQL's rejections (a NULL id, key
or rule list). Each throw is checked before any bind this port stalls on, as
the incumbent throws before node-postgres binds.

Catalog declares no projection group for this projection. The runtime builds
a local group at revision 1 with no owned tables and no reset strategy, so its
rebuild clears nothing. This port uses `replay-only`, which also clears
nothing: a recovery or rebuild re-applies every fact over the kept rows and
rewrites the same outbox rows, and the parity test shows both sides settle the
same generation. As in the incumbent, a replayed rule addition appends again.

## Differences from the incumbent

- A payload that is not an object, an array or object bound directly as text
  (a component id, key or removed rule id), or a localized text key outside
  ASCII stalls the group without writing rather than being applied. The
  incumbent's page read refuses the first itself. It applies the arrays and
  objects (an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce), so the group needs a handback to pass them. A
  non-ASCII localized key that JavaScript does not case-map into a valid tag
  makes `normalizeLocaleCode` throw instead, so after the handback the
  incumbent quarantines that stream itself.

## Evidence and cutover

`component-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. After each pass it compares the rows, the realtime outbox and
topic heads, the ledger and quarantine on both sides, and checks where the
native checkpoint stops; a replay that stalls on blocked streams is compared
by generation, checkpoint, topic heads and quarantine only. The scenarios cover a component's whole lifecycle, localized texts,
field and dimension rule additions and removals (repeated, numeric, empty and
undefined ids), configured rule lists including a null list, changes to an
unknown component, a second creation, handback in both directions, replay in
place, operator rebuild, the throws and PostgreSQL rejections with retries,
and the stalls. It passes on PostgreSQL 18 and 16. Before wiring, census the
stored component facts for the stalling shapes above: one such fact stalls
the group until a handback.

Catalog's admin projections wait on this group through
`afterCatalogSourceProjections`, which reads its checkpoint, recovery marker,
ledger and blocked streams before building a page. The parity test therefore
compares the checkpoint position and recovery marker on both sides too.
