# Identity founder claim projection runner

The opt-in `native-postgres` feature runs one leased pass of
`identity-founders-cohort-projection` (source and target Identity,
subscription `identity.identity-founders-cohort-projection` version 1,
revision 1, checkpoint `identity-founders-cohort-projection:identity:v1`,
streams under `identity.`), its leased truncating reset-and-replay recovery
and the operator's blocked-stream retry. Its settings are checked against
Identity's worker-graph contract, `context.json` and the founders cohort
runtime's handler set, and its statement and bind order against the
incumbent's text. The host serves it as the `founder-claim` group, off unless
the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `identity.founders-cohort.founder-number-claimed` fact
becomes the upsert of the incumbent `buildFoundersCohortProjectionHandlers`,
which an older stream version cannot overwrite. Each member is sent as the
text node-postgres would send: a string as itself, a number or boolean
through `String`, null and undefined as NULL, an array as its PostgreSQL
literal and an object as `JSON.stringify` in JavaScript's own-key order. The
last value is the fact's stream version.

The plan is `plan` in `src/lib.rs`. The incumbent's handler throws nothing of
its own; PostgreSQL's rejections (a missing account, a number another account
holds or outside the table's range, an unknown qualifying act, a time that is
not one) quarantine the stream on both sides.

The reset is the group's `truncate-owned-tables` over its one table, through
the shared runner's `truncate_owned_tables`; a foreign key into it from
outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing. The
  incumbent's page read refuses such a row itself, so its group stalls too.
- A number beyond the double range (`1e400`) does not parse here and stalls
  the group; `JSON.parse` reads it as `Infinity`. The claim command writes
  whole founder numbers, so no stored claim should hold one.

## Evidence and cutover

`founder-claim-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the rows, the ledger and the quarantine through
claims, bound scalars, arrays and objects, the version guard and the stream
prefix, handback in both directions, truncate and replay, operator rebuild, a
foreign-key dependent, PostgreSQL's rejections and retries, and a rebuild
refused for blocked streams. The two stalls above are covered by unit tests or
not at all: the non-object payload by a unit test, the out-of-range number by
none. Before wiring, census the stored claims for both.

The founder number is assigned by the claim command from the cohort's own
stream, not from this table. `getFoundersCohortCount` (`queries.ts`) counts a
claim only after this group applies it, so a stall or handback lag delays the
count.

The older `founders-cohort-worker` crate beside this one covers the same
projection through the first unwired worker prototype. It is not the runner
the native host registers.
