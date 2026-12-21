# Catalog field projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-field-projection` (source and target Catalog, subscription
`catalog.catalog-field-projection` version 1, revision 1, checkpoint
`catalog-field-projection:catalog:v1`, streams under `catalog.`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Catalog's worker-graph contract, `context.json` and the API's
handler set, and its statements against the incumbent's text. This crate has
no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the write of the incumbent
`buildFieldProjectionHandlers`, with the values node-postgres would bind, sent
as text: a string as itself, a number or boolean through `String`, undefined
and null as NULL.

- `catalog.field.created` upserts the field as a draft by its payload
  `fieldId`.
- `catalog.field.configured` updates its key, texts, value type and flags by
  the id in its stream (`catalog.field-<id>`).
- `catalog.field.activated`, `deprecated` and `archived` set its status by the
  id in its stream.

Names and descriptions are `coerceLocalizedTextMap` (a description defaults
to empty): the map is written as jsonb and its English text resolved beside
it. Every write's last value is the fact's recorded time,
`event.timing.recordedAt`. There is no version guard, so the last applied fact
for a field wins on both sides. The plan is `plan` in `src/lib.rs`; the
localized text rules are mirrored from the Inventory catalog item runner in
`src/text.rs`.

After each write, in the same transaction, the runner records the
`withCatalogAdminRealtimeInvalidation` patch: a `summary` of
`catalog.adminProjection` keyed `fields:<stream id>` on the
`catalog:admin:fields` topic, through the shared runner's
`realtime::record_with` under Catalog's topic policy
(`catalogRealtimeTopicPolicyManifest`). A configuration or status change for a
field never created writes no row but still records its patch, as the
incumbent does.

The incumbent's throws quarantine the stream on both sides: a stream outside
`catalog.field-` for every handler but created, a missing or null `behavior`,
and a localized text key `normalizeLocaleCode` refuses. So do PostgreSQL's
rejections (a NULL key or flag, a flag it cannot read as a boolean). Each
throw is checked before any bind this port stalls on, as the incumbent throws
before node-postgres binds.

The reset is the group's `replay-only`: a recovery or rebuild re-applies every
fact over the kept rows and rewrites the same outbox rows.

## Differences from the incumbent

- A payload that is not an object, an array or object member bound directly
  as text, or a localized text key outside ASCII stalls the group without
  writing rather than being applied. The incumbent's page read refuses the
  first itself. It applies the arrays and objects (an object as
  `JSON.stringify` in its jsonb key order, which this port does not
  reproduce), so the group needs a handback to pass them.

## Evidence and cutover

`field-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate schemas of one disposable database over the same stored
facts. It compares the rows, the realtime outbox and topic heads, the
ledger and quarantine on both sides, and checks where the native checkpoint
stops. The scenarios cover a field's whole lifecycle, localized texts, a
configuration of an unknown field, numbers and booleans bound as text,
handback in both directions, replay in place, operator rebuild, the throws
and PostgreSQL rejections with retries, and the stalls. Before
wiring, census the stored field facts for the stalling shapes above: one such
fact stalls the group until a handback.

Catalog's admin projections wait on this group through
`afterCatalogSourceProjections`, which reads its checkpoint, recovery marker,
ledger and blocked streams before building a page. The parity test therefore
compares the checkpoint position and recovery marker on both sides too.
