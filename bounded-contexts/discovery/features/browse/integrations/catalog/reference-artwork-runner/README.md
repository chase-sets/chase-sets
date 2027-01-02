# Discovery reference artwork projection runner

The opt-in `native-postgres` feature runs one leased pass of
`discovery-reference-artwork-projection` (source Catalog, target Discovery,
subscription `discovery.catalog-reference-artwork` version 1, revision 1,
checkpoint `discovery-reference-artwork-projection:catalog:v1`), its leased
truncating reset-and-replay recovery and the operator's blocked-stream retry.
Its settings are checked against Discovery's worker-graph contract and the group
in `context.json`, and its statement against the text of
`reference-artwork.ts`. The native host registers the group as
`set-artwork`, off unless a worker selects it.

The group keeps one row for each Reference Record with artwork in
`discovery_reference_artwork`: the logo and the symbol of a set or a game, which
the set list and a set's page read. The shared runner owns the sessions, lease,
transaction, application ledger and quarantine. Its one fact,
`catalog.reference-artwork.set`, always carries both pictures and becomes the one
upsert of `buildDiscoveryReferenceArtworkProjectionHandlers`. Of each picture the
row keeps the url, width and height. A picture that is null, or left out, clears
its column.

`src/lib.rs` plans the values, and `src/postgres.rs` binds them as the text
node-postgres sends. The row's id is the payload's `referenceRecordId`, whatever
the stream is called. A fact without one is refused by the table, which
quarantines its stream. Values Catalog does not write are kept as the incumbent
keeps them: nothing for one JavaScript counts as false, and an object without the
members it lacks for any other. The reset truncates the group's one table; a
foreign key into it from outside the group refuses it.

## Differences from the incumbent

- A number too large for a double, anywhere in the fact's payload, stalls the
  group before the fact, without writing or quarantining. The incumbent reads it
  as infinite, stores null and moves on, so the group needs a handback to pass it.
- A rejected fact fails with the shared runner's fixed message; the incumbent
  records its own. The ledger and checkpoint are otherwise the same.

A payload that is not an object stalls both.

## Evidence

[`reference-artwork-native-runner-parity.db.test.ts`](../reference-artwork-native-runner-parity.db.test.ts)
runs the example binary against the subscription Discovery's worker builds from
its manifest, on separate schemas over the same stored facts. After each phase it
compares the rows, the application ledger and the quarantine, and where they
matter the checkpoint, the lease token and the group's generation. It covers both
pictures of a record and their clearing; odd pictures and ids; handback in both
directions and a held lease; a truncating replay after the table and its marker
are lost; an operator's rebuild; a foreign key that refuses the truncate; a
refusal that holds the group until it passes and one that quarantines its record,
with an operator's retry; a rebuild held open by a blocked stream; the stalls
above; and a fact without an id.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`DISCOVERY_REFERENCE_ARTWORK_RUNNER_PG_MAJOR=16`. Set
`DISCOVERY_REFERENCE_ARTWORK_RUNNER_URL` to a literal 127.0.0.1 nondefault port,
with database and disposable superuser owner both
`discovery_artwork_runner_parity` and an independent 64-hex password. Set the
database comment externally to `discovery-artwork-runner-parity:` followed by the
fresh 64-hex `DISCOVERY_REFERENCE_ARTWORK_RUNNER_MARKER`. Set
`DISCOVERY_REFERENCE_ARTWORK_RUNNER_BINARY` to the absolute path of the
`reference_artwork_runner_parity` example built with `native-postgres`. Destroy
the cluster afterward. This does not prove managed authority or live cutover.

## Before selecting it

- Grant the native target role `SELECT`, `INSERT`, `UPDATE` and `TRUNCATE` on
  `discovery_reference_artwork`. It never deletes a row.
- Catalog's and Discovery's databases are always bound, so it needs no other URL.
- No other group reads the table and this one reads none of theirs, so it needs
  no order against them. While the group is behind, a set shows the artwork this
  table last had, or none.
- Census the stored artwork facts for a payload that is not an object and for a
  number too large for a double, which stall the group, and for one without a
  `referenceRecordId`, which is quarantined.
- Read the live group's blocked streams and any unfinished rebuild, which a
  census of facts does not show.
