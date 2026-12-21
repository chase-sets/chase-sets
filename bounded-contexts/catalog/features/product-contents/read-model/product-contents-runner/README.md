# Catalog Product Contents projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-product-contents-projection` (source and target Catalog,
subscription `catalog.catalog-product-contents-projection` version 1,
revision 1, checkpoint `catalog-product-contents-projection:catalog:v1`,
streams under `catalog.`), its leased truncating reset-and-replay recovery and
the operator's blocked-stream retry. Its settings are checked against
Catalog's worker-graph contract and `context.json`, and its handler, guard and
statements against the incumbent's text. This crate has no worker selection,
grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `catalog.product-contents.resolved` fact goes through the
incumbent `replaceResolvedProductContents` in its ambient mode, inside the
projection's transaction:

1. It takes `pg_advisory_xact_lock(hashtextextended(...))` over
   `catalog.product-contents:` and the untrimmed container id, as the API's
   own writes do.
2. It reads the container's stream, `catalog.product-contents-` and the
   trimmed id, from the target's event store in that transaction, in pages of
   500 from version 1, as `readCompleteStream` does.
3. From the newest stored resolved fact back, the first whose normalized
   selection equals the fact's decides: the fact writes unless that one is
   newer. With no match it writes.
4. A write deletes the container's rows for its product, over the untrimmed
   id, then upserts each line with the values node-postgres would bind, sent
   as text: a string as itself, a number or boolean through `String`,
   undefined and null as NULL, jsonb members as their `JSON.stringify` text.

The incumbent's throws quarantine the stream on both sides: a container id
that is not a string or is blank, selected options that are not an array of
objects with string ids or that repeat a dimension (the fact's own or those of
a newer stored resolved fact visited before the match), lines that are not an
array or empty string, and a line that is not an object or has no display name
and a non-string content type id. PostgreSQL's rejections (a foreign key, an
integer or time it cannot parse) quarantine on both sides too. The port plans
the delete and every upsert before running any, and decides the container id
before a selection stall, so a throw anywhere in a fact outranks a stall and
the stream quarantines as the incumbent's does. One exception: a fact whose own
selection has a dimension outside printable ASCII stalls before its history
and lines are read, since the port cannot decide its guard; the incumbent may
instead write and then throw on its lines. A PostgreSQL rejection of a
statement before a stalled bind is not seen either, since it needs the
statement to run. The plan is in
`src/lib.rs`; the statements run in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over its one table, through
the shared runner's `truncate_owned_tables`; a foreign key into it from
outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.
- A selected dimension id outside printable ASCII stalls the group. The
  incumbent sorts selections by dimension with `localeCompare`; within
  printable ASCII that collation tells every two distinct ids apart, so this
  port compares the trimmed pairs as sets, and beyond it does not reproduce
  the collation. Option ids are only compared for equality, since a dimension
  appears once, so they never stall. A newer stored fact whose dimension is
  outside printable ASCII cannot match the fact's own selection, so the guard
  goes on to older facts without stalling.
- A container stream the incumbent's complete read refuses (a payload that is
  not an object, metadata that is neither an object nor null, or versions
  that are not contiguous) stalls the group. The incumbent throws an event
  store error there, which quarantines the stream.
- A fact whose own throw would quarantine it skips the advisory lock, which
  the incumbent takes and releases on rollback.

## Evidence and cutover

`product-contents-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. In production the handler reads the container's stream
from Catalog's own database; the fixture copies each stored fact into both
targets' event stores so the native source role stays read-only. It compares
the rows, the checkpoint, the ledger and quarantine through the version guard
(older facts with a newer same-selection fact, reordered selections, a fact
for another container's stream), fallbacks and falsy names, padded ids,
handback in both directions, truncate and replay, operator rebuild, the
throws, PostgreSQL rejections and retries, and the stalls. Before wiring,
census the stored resolved facts for the stalling shapes above: one such fact
stalls the group until a handback.
A census proves less here than for most groups. Its disposable target's event
store holds none of the source's streams, so the version guard never finds an
older fact and every fact writes, in stored order. The content types and
inclusion policies the lines reference are written by the seed and the API
directly, and no group owns them, so the census copies both tables from the
deployed Catalog database (over its read-only source session) into the target
before it rebuilds this group, and reports their row counts. Name
`catalog-item` before this group in the same census, or every line fails the
Catalog item foreign key and quarantines its container's stream. With both, a
census checks every stored resolved fact's shape and its lines' references
against the deployed rows; a stall or quarantine it reports is real, apart
from a line whose content type or policy was deleted after its fact, which the
deployed table no longer holds. Once the host serves the
group, the stream read runs on Catalog's own database through the host's one
Catalog binding, the same role that already reads Catalog's facts as this
group's source.
