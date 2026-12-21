# Catalog scope registry projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-scope-registry-projection` (source and target Catalog, subscription
`catalog.catalog-scope-registry-projection` version 1, revision 2, checkpoint
`catalog-scope-registry-projection:catalog:v1`, streams under `catalog.`), its
leased truncate-and-replay recovery and the operator's blocked-stream retry.
Its settings are checked against Catalog's worker-graph contract,
`context.json` and the slice's `metadata.json`, its statements against the
incumbent's text, and its domains against the scope contract. This crate has
no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the writes of the incumbent
`buildCatalogScopeRegistryProjectionHandlers`, with the values node-postgres
would bind, sent as text.

- `catalog.reference-record.created` projects its payload as a draft, and
  `revised` projects it under the id in its stream
  (`catalog.reference-record-<id>`), keeping the stored status. The payload's
  record id, type key and key are trimmed strings (otherwise empty), its name
  a string or object (otherwise empty), its attributes an object and its
  relationships the entries with a non-blank type and reference id, trimmed.
- `published`, `deprecated` and `archived` set the status of the scope record
  with the id in the stream to `active`, `deprecated` or `archived`.

Projecting a record upserts its scope record when it is one: its type key,
trimmed and lowercased, is a product line, series, expansion or set; it has a
product domain (a product line's from its key, otherwise its parent's, then
its own `product-domain` attribute, where `mtg` is Magic); and a leaf is the
domain's leaf type (a Pokemon expansion, any other domain's set). The parent
is the first existing scope record among its `part-of` references, a series
before a product line, then by id. The product line and series ids come from
the record itself, its parent, or the parent's own lineage. The release date
(cast to `date`), official set code (falling back to `set-code` and
`abbreviation`) and language editions (trimmed, once each, in `localeCompare`
order) come from its attributes, which are written whole beside its
relationships. Every write's last value is the fact's recorded time; there is
no version guard, so the last applied fact wins on both sides.

Projecting a record then refreshes every reference record whose
relationships name it, read from Catalog's `catalog_reference_records` (which
the reference data projection writes) in type key and key order, depth first,
each record once per fact, so a cycle ends. A refreshed record keeps its
stored name, status and time: node-postgres reads the time into a JavaScript
Date and binds that instant back, so the port reads it truncated to the
millisecond in the same session. The plan is in `src/lib.rs`, the reads and
the walk in `src/postgres.rs`, and the localized text rules in `src/text.rs`
are the Catalog field runner's. The incumbent records no realtime
invalidation for this projection, and neither does the port.

The incumbent's throws quarantine the stream on both sides: a revision or
status change outside the prefix, a localized name key `normalizeLocaleCode`
refuses (checked only once the record is a scope record, as the incumbent
does), and a parent domain outside the contracts (unreachable: this
projection is the table's only writer and its CHECK limits the domain to the
contracts). So do PostgreSQL's
rejections, such as a key another scope record of the same domain and kind
holds, or a release date it cannot read.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing; the
  incumbent's page read refuses it itself.
- A localized name key outside ASCII stalls the group: JavaScript's case
  mapping is not reproduced. If it does not map to a valid tag, the incumbent
  throws instead, so after a handback it quarantines that stream itself.
- Language editions that would be compared with a character other than an
  ASCII letter, digit or hyphen stall the group. For those characters the
  port's order is `localeCompare`'s under the worker's default `en-US` locale,
  measured on Node 22 and 24 with 0 mismatches over 500,000 random pairs.
- A dependents read holding any row whose time is at or past
  `275760-09-12 00:00:00+00` (a day inside JavaScript's Date range, so a
  positive session `TimeZone` cannot push it out), or a session whose
  `DateStyle` is not ISO, stalls the group before handling the first
  sibling. The incumbent binds an invalid Date only when it writes such a row,
  which PostgreSQL refuses, so after a handback it quarantines the stream if
  that record would be written and otherwise applies the fact.
- A dependent whose stored `attributes` or `relationships` jsonb holds a
  number outside the f64 range stalls the group; the incumbent's
  `JSON.parse` reads it as `Infinity` and writes `null`.
- The recovery truncates `catalog_scope_records` as the incumbent's default
  reset does, but Catalog's `catalog_merge_candidates` holds a foreign key to
  it in every deployed database. The incumbent's reset then truncates the
  source observation group's tables too and marks that group for its own
  rebuild; the shared runner refuses a reset with a dependent outside its
  group, so a native recovery or rebuild of this group stalls until a
  handback.

## Evidence and cutover

`scope-registry-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts and the same stored reference records. After each pass it
compares the scope records, the ledger and quarantine on both sides, and
where the native checkpoint stops; a replay that stalls on blocked streams is
compared by generation, checkpoint and the quarantine before the stall. The
scenarios cover lineage from series and product lines, depth-first refreshes
through a record of no scope kind and a cycle, millisecond and infinite
times, domains from keys (including U+212A), explicit domains and leaves
outside their domain, handback in both directions, replay and operator
rebuild over rows changed out of band (with the merge candidates' foreign key
dropped on both sides, since the fixture mounts no source observation group),
the native truncate refusing that key, the throws and PostgreSQL rejections
with retries, and the stalls. It passes on PostgreSQL 18 and 16.

Before wiring, census the stored reference record facts and reference
records for the stalling shapes above: one such fact stalls the group until
a handback. Plan this group's recovery as a handback, or wire it together
with the source observation group. Its dependent refresh reads
`catalog_reference_records`, which only the reference data group writes, and
neither side waits on that group: move `reference-data` to the host no later
than `scope-registry` (or both together), so a child written by reference
data is never refreshed before its parent exists here. For the same reasons a
census cannot rebuild this group alone: its `Request::Rebuild` truncates
`catalog_scope_records` without CASCADE, which a target migrated with the
merge candidates' foreign key refuses, and its dependents read an empty
`catalog_reference_records` unless `reference-data` is rebuilt earlier in
the same census. List `reference-data` first and census against a target
without that key, or census by handback. The shared runner decodes each
payload as jsonb into `f64` numbers, so a stored number outside that range
stalls the group where the incumbent's `JSON.parse` reads `Infinity`;
include it in the census. Catalog's integration seed drains this
projection in process with the other authoring projections
(`support/authoring-support/seed.ts`, and again through the representative
catalog replay in
`features/source-observations/api/seeding/representative-catalog-replay.ts`);
wiring must leave both to the host, as the runbook describes for the
Discovery category group's seed drains. Provider scope discovery, scope sync
planning and the completion report read these rows, so a native stall delays
their view of new scope records until the group moves again.
