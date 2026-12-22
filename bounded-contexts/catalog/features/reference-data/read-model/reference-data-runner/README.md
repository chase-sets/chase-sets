# Catalog reference data projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-reference-data-projection` (source and target Catalog, subscription
`catalog.catalog-reference-data-projection` version 1, revision 1, checkpoint
`catalog-reference-data-projection:catalog:v1`, streams under `catalog.`), its
leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Catalog's worker-graph contract, `context.json`
and the API's handler set, and its statements against the incumbent's text.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the write of the incumbent
`buildReferenceDataProjectionHandlers`, with the values node-postgres would
bind, sent as text: a string as itself, a number or boolean through `String`,
undefined and null as NULL.

- `catalog.reference-type.created` upserts the type by its payload
  `referenceTypeId`, as a draft when new; a second creation keeps its status.
  `revised` updates it by the id in its stream (`catalog.reference-type-<id>`).
  Both write its key, texts and `JSON.stringify` of its `attributeKeys` when
  that is an array, otherwise `[]`.
- `catalog.reference-record.created` upserts the record by its payload
  `referenceRecordId`, as a draft when new; `revised` updates it by the id in
  its stream (`catalog.reference-record-<id>`). Both write its type key, key,
  texts, `attributes` when that is an object (otherwise `{}`) and
  `relationships` when that is an array (otherwise `[]`).
- `published`, `deprecated` and `archived` set a type's or record's status
  to `active`, `deprecated` or `archived` by the id in its stream.

Names and descriptions are `coerceLocalizedTextMap` (a description defaults
to empty): the map is written as jsonb and its English text resolved beside
it. Every write's last value is the fact's recorded time,
`event.timing.recordedAt`. There is no version guard, so the last applied fact
wins on both sides. The plan is `plan` in `src/lib.rs`; the localized text
rules in `src/text.rs` are the Catalog field runner's, mirrored from the
Inventory catalog item runner.

After each write, in the same transaction, the runner records the patch of
the fact's `withCatalogAdminRealtimeInvalidation` wrapper: a `summary` of
`catalog.adminProjection` keyed `reference-types:<stream id>` on the
`catalog:admin:reference-types` topic for a type's fact, or
`reference-records:<stream id>` on `catalog:admin:reference-records` for a
record's, through the shared runner's `realtime::record_with` under Catalog's
topic policy (`catalogRealtimeTopicPolicyManifest`). The surface follows the
event type, not the stream. A change to a type or record never created writes
no row but still records its patch, as the incumbent does.

The incumbent's throws quarantine the stream on both sides: a stream outside
its family's prefix for every handler but created, and a localized text key
`normalizeLocaleCode` refuses. So do PostgreSQL's rejections (a NULL id, key
or type key, a key another type holds, a type and key another record
holds). Each throw is checked before any bind this port stalls on, as the
incumbent throws before node-postgres binds.

Catalog declares no projection group for this projection. The runtime builds
a local group at revision 1 with no owned tables and no reset strategy, so its
rebuild clears nothing. This port uses `replay-only`, which also clears
nothing: a recovery or rebuild re-applies every fact over the kept rows and
rewrites the same outbox rows. For each stream that starts with its creation,
every write is an upsert or an update to the fact's values, so the parity test
shows a replay restoring rows changed out of band and both sides settling the
same generation. That holds only while no key has moved between rows: if a
type or record gives up a key another later takes, a replay of its creation
hits the unique key and both sides quarantine the stream, so the generation
cannot settle. The census below must check for moved keys too.

## Differences from the incumbent

- A payload that is not an object, an array or object bound directly as text
  (an id, key or type key), or a localized text key outside ASCII stalls the
  group without writing rather than being applied. The incumbent's page read
  refuses the first itself. It applies the arrays and objects (an object as
  `JSON.stringify` in its jsonb key order, which this port does not
  reproduce), so the group needs a handback to pass them. A non-ASCII
  localized key that JavaScript does not case-map into a valid tag makes
  `normalizeLocaleCode` throw instead, so after the handback the incumbent
  quarantines that stream itself.

## Evidence and cutover

`reference-data-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. After each pass it compares the type and record rows, the
realtime outbox and topic heads, the ledger and quarantine on both sides, and
checks where the native checkpoint stops; a replay that stalls on blocked
streams is compared by generation, checkpoint, topic heads and quarantine
only. The scenarios cover both families' lifecycles, localized texts,
attribute keys, attributes and relationships of each shape, changes to
unknown types and records, second creations, a record created under a type
stream, handback in both directions, replay in place and operator rebuild over
rows changed out of band, the throws and PostgreSQL rejections (including a
held key) with retries, and the stalls. It passes on PostgreSQL 18 and 16.
Before wiring, census the stored reference data facts for the stalling shapes
above, and for a type key or record type and key held by two streams in turn:
one such fact stalls the group until a handback.

No admin page projection waits on this group (`afterCatalogSourceProjections`
lists only blueprints, categories, components, dimensions and fields).
Catalog's integration seed drains it in process with the other authoring
projections (`support/authoring-support/seed.ts`, and again through the
representative catalog replay in
`features/source-observations/api/seeding/representative-catalog-replay.ts`),
and the reference type
reconcile retries its blocked streams through the TypeScript runner
(`features/reference-data/api/seed.ts`). Both run under the group lease, so a
host that serves this group accepts them, as the projection operations runbook
describes for the staging handoff of Catalog's groups.
