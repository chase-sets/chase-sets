# Catalog source observation runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-source-observation-projection` (source and target Catalog,
subscription `catalog.catalog-source-observation-projection` version 1,
revision 1, checkpoint `catalog-source-observation-projection:catalog:v1`,
streams under `catalog.`), its leased recovery and the operator's
blocked-stream retry. Its settings are checked against Catalog's worker-graph
contract and `context.json`, and its statements against the incumbent's text.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact does what `buildSourceObservationProjectionHandlers`
does:

1. A recorded, changed or refreshed observation writes its row
   (`src/observations.rs`), with the incumbent's repairs of old YGOJSON sets
   and MTGJSON set payloads. The review facts update the row. Every one of these
   but the two promotion plan facts then rewrites the integration scope summary
   the observation was in and the one it is in now. Summing up a scope reads
   every observation in it, so the facts of a page leave their summaries to the
   next one, and a scope's is written once for all of them, with the time of the
   last fact that changed it. Once about eight scopes wait, the next fact writes
   them all, and a new round begins.
   Nobody else sees the page before it commits, and what it stores is what a
   summary after each fact would have left. When a fact of the page is refused,
   its others run again alone, each with its own summaries.
2. An oversized observation arrives as a header and base64 chunks of one or
   both payloads. The header starts an assembly row per chunked payload, each
   chunk appends to it, and the chunk that completes both writes the
   observation and deletes its assemblies.
3. The twelve merge candidate facts (`src/candidates.rs`) write the candidate
   and its member observations.

It then records the `catalog:admin:source-observations` patch keyed by the
fact's stream. A chunked header records none, and of its chunks only the last
one of a payload does.

The group's reset truncates its four owned tables and replays every fact, as
its `truncate-owned-tables` strategy does. The two assembly tables are not
owned tables and stay: a replayed header starts its assembly again.

## Quarantine and stalls

- The incumbent's throws, and PostgreSQL's rejections, quarantine the stream
  on both sides. Examples are a missing or `legacy` profile marker, a chunk
  without its header or out of order, a payload that is not JSON, and
  two observations with one provider, language and external key.
- A shape no Catalog command writes stalls the group without writing: a
  payload that is not an object, an array or object where a scalar is bound,
  base64 without its padding or in another alphabet, and JSON that
  `serde_json` refuses and `JSON.parse` reads (more than 128 levels, a number
  past a double's range, a lone surrogate). The incumbent applies or refuses
  each on handback.
- A fact holding both is quarantined, as the incumbent's throw comes whatever
  it bound before.

## Time limits

One pass has 60 seconds and one statement 30. A scope summary finds its
observations through `catalog_source_observations_integration_scope_idx` and
reads each one's payloads. Without that index each write reads every
observation of its provider and language, so check that the index exists and is
valid (`pg_index.indisvalid`), not only that its migration ran.
A chunk rewrites and returns its whole assembly. Before cutover, measure the
scope with the most observations and the largest chunked payload: a statement
that always passes its limit never lets the group past its fact.

## Roles

The target role needs, in Catalog:

- SELECT, INSERT, UPDATE and TRUNCATE on `catalog_source_observations` and
  `catalog_merge_candidates`;
- SELECT, INSERT, UPDATE, DELETE and TRUNCATE on
  `catalog_source_observation_integration_scope_summaries` and
  `catalog_merge_candidate_observations`;
- SELECT, INSERT, UPDATE and DELETE on
  `catalog_source_observation_payload_assemblies` and
  `catalog_source_observation_normalized_evidence_assemblies`;
- the realtime outbox grants the other Catalog admin runners list, and the
  shared runner's ledger, quarantine and generation grants.

It needs nothing on `catalog_scope_records`: a candidate names its scope record
without a foreign key, so it can be stored before that scope is projected.

## Evidence and cutover

`catalog-source-observation-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored facts. It compares every column of the four owned and
two assembly tables, the outbox and topic heads, the checkpoint, ledger and
quarantine. The scenarios cover every review state, moves between integration
scopes, the repaired provider shapes, chunks of either or both payloads read
part way, headers sent again, a null payload, candidate membership and split,
handback in both directions inside one assembly, truncating replay with an
open assembly, operator rebuild, throws and rejections with retries that fail
and succeed, two stalls applied on handback, and a replay over stalled facts.

Before wiring, census the stored facts for the stalling shapes above, confirm
that the group has no blocked stream and that its generation is `active`, and
measure what the time limits name. The source review
pages, promotion planning and the completion report read these tables, so a
replay leaves them incomplete until it finishes.
