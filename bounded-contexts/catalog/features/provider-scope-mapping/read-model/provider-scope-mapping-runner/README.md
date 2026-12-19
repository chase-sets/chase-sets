# Catalog provider scope mapping projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-provider-scope-mapping-projection` (source and target Catalog,
subscription `catalog.catalog-provider-scope-mapping-projection` version 1,
revision 1, checkpoint `catalog-provider-scope-mapping-projection:catalog:v1`,
streams under `catalog.`), its leased truncating reset-and-replay recovery and
the operator's blocked-stream retry. Its settings are checked against
Catalog's worker-graph contract, `context.json` and the API's handler set,
and its statements against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the one statement of the incumbent
`buildProviderScopeMappingProjectionHandlers` with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL.

- `catalog.provider-scope-mapping.proposed` upserts the mapping with its
  coordinates, confidence, review status, provenance and evidence, clearing
  the last reason. Its proposed, reviewed and updated times are the fact's
  recorded time, except that the reviewed time is NULL unless the review
  status is exactly `auto-accepted`.
- `accepted`, `rejected` and `revoked` set the review status, actor, reason
  and policy version, and the reviewed and updated times.

The language coordinates, provenance and evidence are bound as
`JSON.stringify` of the member into jsonb placeholders: an absent member binds
NULL, a null one JSON null, and member order and number spelling do not reach
the row. Reading the members of missing or null `coordinates` throws in the
incumbent, as does `extractIdFromStreamId` on a review outside
`catalog.provider-scope-mapping-`; either quarantines the stream on both
sides, as do PostgreSQL's rejections (a NOT NULL or check failure). The plan
is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over
`catalog_provider_scope_mappings`, through the shared runner's
`truncate_owned_tables`; a foreign key into it from outside the group refuses
it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.

## Evidence and cutover

`provider-scope-mapping-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored facts. It compares the table, the checkpoint, the ledger
and quarantine through proposals reviewed each way, auto-acceptance, a
re-proposal after review, scalars bound as text, coordinates without their
text members, a review of an unknown mapping, handback in both directions,
truncate and replay, operator rebuild, both throws, PostgreSQL rejections and
retries, and the stalls. Before wiring, census the stored mapping facts for
the stalling shapes above: one such fact stalls the group until a handback.
The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group.
