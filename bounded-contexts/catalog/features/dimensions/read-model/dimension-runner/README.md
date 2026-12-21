# Catalog dimension projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-dimension-projection` (source and target Catalog, subscription
`catalog.catalog-dimension-projection` version 1, revision 1, checkpoint
`catalog-dimension-projection:catalog:v1`, streams under `catalog.`), its
leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Catalog's worker-graph contract, `context.json`
and the API's handler set, and its statements against the incumbent's text.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the writes of the incumbent
`buildDimensionProjectionHandlers`, with the values node-postgres would bind,
sent as text: a string as itself, a number or boolean through `String`,
undefined and null as NULL.

- `catalog.dimension.created` upserts the dimension by its payload
  `dimensionId`, as a draft when new, with `valueKind ?? "unordered"` and
  `optionMatching ?? "exact"`; a second creation keeps its status.
- `catalog.dimension.revised` updates its key and texts by the id in its
  stream (`catalog.dimension-<id>`), binding an omitted value kind or option
  matching as NULL. The update keeps the stored value kind then, and resets
  the option matching to `exact` unless the revision names one or a value
  kind other than `unordered`.
- `option-added` upserts the option by dimension and option id, and
  `option-revised` updates it, both with `coerceDimensionOptionLabel(label ??
  labels)`, the order (an integer) and the numeric value. Its applicability is
  `JSON.stringify(appliesWhen ?? [])` when added; a revision without one
  keeps the stored value. An option on a dimension never created violates the
  foreign key.
- `options-reordered` writes each listed option's index as its order, one
  update per index, as the incumbent's loop does: a string indexes its UTF-16
  code units, a number, a boolean or an object without `length` writes
  nothing, and a missing or null list throws.
- `option-deprecated` and `option-reactivated` set an option's status.
- `activated`, `deprecated` and `archived` set the dimension's status.

Names, descriptions and labels are `coerceLocalizedTextMap` (a description
defaults to empty): the map is written as jsonb and its English text resolved
beside it. A labels array's `{ locale, value }` entries become the map, as in
the native Catalog mirror. A dimension write's last value is the fact's
recorded time, `event.timing.recordedAt`; option writes carry none. There is
no version guard, so the last applied fact wins on both sides. The plan is
`plan` in `src/lib.rs`; the localized text rules in `src/text.rs` are the
Catalog field runner's, mirrored from the Inventory catalog item runner, with
the mirror's option label rule.

After each handled fact, in the same transaction, the runner records the
`withCatalogAdminRealtimeInvalidation` patch: a `summary` of
`catalog.adminProjection` keyed `dimensions:<stream id>` on the
`catalog:admin:dimensions` topic, through the shared runner's
`realtime::record_with` under Catalog's topic policy
(`catalogRealtimeTopicPolicyManifest`). A change to a dimension never created,
or a reorder that writes nothing, still records its patch, as the incumbent
does.

The incumbent's throws quarantine the stream on both sides: a stream outside
`catalog.dimension-` for every handler but created, a localized text key
`normalizeLocaleCode` refuses, and a reorder without a list. So do
PostgreSQL's rejections (a NULL id, key or order, an order or value that does
not parse, an option's dimension never created). Each throw is checked
before any bind this port stalls on, as the incumbent throws before
node-postgres binds.

Catalog declares no projection group for this projection. The runtime builds
a local group at revision 1 with no owned tables and no reset strategy, so its
rebuild clears nothing. This port uses `replay-only`, which also clears
nothing: a recovery or rebuild re-applies every fact over the kept rows and
rewrites the same outbox rows. For each stream that starts with its creation,
every write is an upsert or an update to the fact's values, so the parity test
shows a replay restoring rows changed out of band and both sides settling the
same generation.

## Differences from the incumbent

- A payload that is not an object, an array or object bound directly as text
  (an id, key, code, kind, order, value, status or reordered id), an
  `optionIds` object with a `length` member, or a localized text key outside
  ASCII stalls the group without writing rather than being applied. The
  incumbent's page read refuses the first itself. It applies the arrays and
  objects (an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce), so the group needs a handback to pass them. A
  non-ASCII localized key that JavaScript does not case-map into a valid tag
  makes `normalizeLocaleCode` throw instead, so after the handback the
  incumbent quarantines that stream itself.

## Evidence and cutover

`dimension-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. After each pass it compares the dimension and option rows, the
realtime outbox and topic heads, the ledger and quarantine on both sides, and
checks where the native checkpoint stops; a replay that stalls on blocked
streams is compared by generation, checkpoint, topic heads and quarantine
only. The scenarios cover a dimension's whole lifecycle, localized texts,
value kind and option matching defaults, options added, revised, reordered
(by list, empty, number and string) and their status changes, changes to an
unknown dimension or option, a second creation, handback in both directions,
replay in place, operator rebuild, the throws and PostgreSQL rejections with
retries, and the stalls. It passes on PostgreSQL 18 and 16. Before wiring,
census the stored dimension facts for the stalling shapes above: one such
fact stalls the group until a handback.

Catalog's admin projections wait on this group through
`afterCatalogSourceProjections`, which reads its checkpoint, recovery marker,
ledger and blocked streams before building a page. The parity test therefore
compares the checkpoint position and recovery marker on both sides too.
