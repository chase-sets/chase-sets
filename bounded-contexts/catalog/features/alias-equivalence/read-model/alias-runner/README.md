# Catalog alias projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-alias-projection` (source and target Catalog, subscription
`catalog.catalog-alias-projection` version 1, revision 1, checkpoint
`catalog-alias-projection:catalog:v1`, streams under `catalog.`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Catalog's worker-graph contract, `context.json` and the API's
handler set, and its statements against the incumbent's text. This crate has
no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the writes of the incumbent
`buildCatalogAliasProjectionHandlers`, with the values node-postgres would
bind, sent as text: a string as itself, a number or boolean through `String`,
undefined and null as NULL.

- `catalog.alias.proposed` upserts the alias by its payload `aliasHash` into
  `catalog_item_aliases` when `target.kind` is `catalog-item`, otherwise into
  `catalog_reference_record_aliases`. Only `auto-accepted` sets its review
  time. A later proposal of the same alias overwrites it, including its
  review status and time.
- `catalog.alias.accepted`, `rejected` and `revoked` update the review status,
  actor, reason and policy version on both tables by the hash in the stream
  (`catalog.alias-<hash>`); at most one row matches.
- Each then enqueues resolved-alias recompute work, as
  `enqueueAliasRecomputeWork` does: a proposal for its own `target.targetId`
  when that is truthy, a review for the Catalog Item its stored row names,
  else the Reference Record, when that id is non-empty. The id is trimmed as
  JavaScript trims it and dropped when blank, and the work row is reset to
  `pending` with the reason, source event type (a proposal's only), stream
  and recorded time. Its other times are the transaction's `now()`, as in the
  incumbent. The id list is sent as node-postgres's array literal text.

Evidence is written as `JSON.stringify` into jsonb. Every alias write's time is
the fact's recorded time, `event.timing.recordedAt`. There is no version
guard, so the last applied fact for an alias wins on both sides. The plan is
`plan` in `src/lib.rs`; the review route is `route` in `src/postgres.rs`.

After the writes, in the same transaction, the runner records the
`withCatalogAdminRealtimeInvalidation` patch: a `summary` of
`catalog.adminProjection` keyed `catalog-aliases:<stream id>` on the
`catalog:admin:catalog-aliases` topic, through the shared runner's
`realtime::record_with` under Catalog's topic policy
(`catalogRealtimeTopicPolicyManifest`). A review of an alias never proposed
writes no row and enqueues nothing but still records its patch, as the
incumbent does.

The incumbent's throws quarantine the stream on both sides: a review stream
outside `catalog.alias-`, a missing or null `target` or `provenance`, a
Catalog Item alias whose `targetId` is falsy (`requireTargetId`), and a truthy
`targetId` that is not a string (its `trim` throws after the upsert, which
the transaction rolls back). So do PostgreSQL's rejections, such as a missing
evidence or a Reference Record alias type or review status the table's checks
refuse. Every throw comes from the payload alone, so it is decided before any
bind this port stalls on.

The reset is the group's `replay-only`: a recovery or rebuild re-applies every
fact over the kept rows, enqueues the same recompute work again and rewrites
the same outbox rows. Re-enqueueing resets recompute work the worker had
already completed to pending, so a replay schedules those recomputes again,
as the incumbent's replay does. The recompute work itself is processed by the
incumbent's worker loop, which this port does not replace.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text (for example an array `aliasText`, an object `actor` or an
  array review `reason`), stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  rest (an array as a PostgreSQL array literal, an object as `JSON.stringify`
  in its jsonb key order, which this port does not reproduce), so the group
  needs a handback to pass them.

## Evidence and cutover

`alias-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate schemas of one disposable database over the same stored
facts. It compares the alias rows, the recompute work (its `now()` times by
their relation within the row), the realtime outbox and topic heads, the
ledger and quarantine on both sides, and checks where the native checkpoint
stops. The scenarios cover proposals to both targets (auto-accepted, without
a record id, with an id the enqueue trims), reviews routed by the stored row,
a review of an unknown alias, a second proposal, numbers and booleans bound as
text, handback in both directions, replay in place, operator rebuild, the
throws and PostgreSQL rejections with retries, and the stalls. After a
stalled replay only the quarantine is compared, since the incumbent's replay
re-applies the facts past the stall. Before wiring, census the stored alias
facts for the stalling shapes above: one such fact stalls the group until a
handback.

No other group gates on this checkpoint: Catalog's
`afterCatalogSourceProjections` waits only on the blueprint, category,
component, dimension and field groups.