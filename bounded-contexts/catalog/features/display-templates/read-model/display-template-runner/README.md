# Catalog display template projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-display-template-projection` (source and target Catalog, subscription
`catalog.catalog-display-template-projection` version 1, revision 1,
checkpoint `catalog-display-template-projection:catalog:v1`, streams under
`catalog.`), its leased replay-only recovery and the operator's blocked-stream
retry. Its settings are checked against Catalog's worker-graph contract,
`context.json` and the API's handler set, and its statements against the
incumbent's text. This crate has no worker selection, grant, readiness, wake
or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the write of the incumbent
`buildDisplayTemplateProjectionHandlers`, with the values node-postgres would
bind, sent as text: a string as itself, a number or boolean through `String`,
undefined and null as NULL.

- `catalog.display-template.created` upserts the template as a draft by its
  payload `displayTemplateId`, so a second creation resets a published
  template to draft.
- `catalog.display-template.revised` upserts it by the id in its stream
  (`catalog.display-template-<id>`) and keeps a stored status; a revision of a
  template never created inserts a draft.
- `catalog.display-template.published`, `deprecated` and `archived` set its
  status (`active`, `deprecated`, `archived`) by the id in its stream.

Names and descriptions are written as stored (`JSON.stringify` into jsonb)
with their English text resolved beside them by `resolveLocalizedTextMap`:
`values.en`, then `values[defaultLocale]`, else empty, and a missing or falsy
value is empty. A `global` target drops its id. `requiredFieldKeys` is
written as jsonb and defaults to `[]`. Every write's last value is the fact's
recorded time, `event.timing.recordedAt`. There is no version guard, so the
last applied fact for a template wins on both sides. The plan is `plan` in
`src/lib.rs`.

After each write, in the same transaction, the runner records the
`withCatalogAdminRealtimeInvalidation` patch: a `summary` of
`catalog.adminProjection` keyed `display-templates:<stream id>` on the
`catalog:admin:display-templates` topic, through the shared runner's
`realtime::record_with` under Catalog's topic policy
(`catalogRealtimeTopicPolicyManifest`). A status change for a template never
created writes no row but still records its patch, as the incumbent does.

The incumbent's throws quarantine the stream on both sides: a stream outside
`catalog.display-template-` for every handler but created, a name or
description without `values` (a non-empty string, a number, `true`, or an
object whose `values` is missing or null), and a missing or null `target`.
So do PostgreSQL's rejections (a NULL key, title or target kind, a priority it
cannot read as an integer, another template's key). Each throw is checked
before any bind this port stalls on, as the incumbent throws before
node-postgres binds.

The reset is the group's `replay-only`: a recovery or rebuild re-applies every
fact over the kept rows and rewrites the same outbox rows.

## Differences from the incumbent

- A payload that is not an object, an array or object member bound directly
  as text (for example an array `key` or an object `titleTemplate`), or a
  localized text lookup JavaScript answers from a prototype or a non-object
  `values` stalls the group without writing rather than being applied. The
  incumbent's page read refuses the first itself. It applies the rest (an
  object as `JSON.stringify` in its jsonb key order, which this port does not
  reproduce), so the group needs a handback to pass them.

## Evidence and cutover

`display-template-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the rows, the realtime outbox and topic heads,
the ledger and quarantine on both sides, and checks where the native
checkpoint stops. The scenarios cover a template's whole lifecycle, localized
texts, a revision of an unknown template, a re-creation after publishing,
numbers bound as text, handback in both directions, replay in place, operator
rebuild, the throws and PostgreSQL rejections with retries, and the stalls.
Before wiring, census the stored display template facts for the stalling
shapes above: one such fact stalls the group until a handback.

Catalog's admin projections wait on this group through
`afterCatalogSourceProjections`, which reads its checkpoint, recovery marker,
ledger and blocked streams before building a page. The parity test therefore
compares the checkpoint position and recovery marker on both sides too.