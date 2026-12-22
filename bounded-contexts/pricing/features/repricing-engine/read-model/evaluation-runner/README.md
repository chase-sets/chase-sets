# Pricing repricing evaluation projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-repricing-evaluation-projection` (source and target Pricing,
subscription `pricing.pricing-repricing-evaluation-projection` version 1,
revision 2, checkpoint `pricing-repricing-evaluation-projection:pricing:v1`,
streams under `pricing.`), its leased replay-only recovery and the operator's
blocked-stream retry. Its settings are checked against Pricing's worker-graph
contract, `context.json` and the repricing engine's handler set, and its
statements against the incumbent's text. This crate has no worker selection,
grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `pricing.repricing-policy.evaluated` fact runs the
incumbent's three statements in its order, inside the pass's own transaction:

1. The evaluation row, once per evaluation ID.
2. The listing facts. A no-op upsert first locks each listing's outcome row,
   first arrivals included, in listing order.
3. Each listing's current outcome, recomputed from the facts after its
   compaction boundary: the latest evaluation, the start of the run held at
   the floor, and the last applied shipping comparison.

The binds are the text node-postgres sends:

- Undefined and null bind NULL; numbers and booleans bind JavaScript's
  `String`. PostgreSQL parses each for its column, so a missing value, a
  fractional count or an unparseable time is refused on both sides and
  quarantines the stream.
- `listings` binds as its `JSON.stringify` text. PostgreSQL refuses anything
  but an array of objects that each have a listing ID and a floor clamp, and an
  evaluation that names one listing twice.
- An absent or null `trigger` makes the handler throw, which quarantines the
  stream before any write. Another value without the members binds NULL.
- The listing IDs of the third statement are read only after the second has
  run, as in the incumbent.

The plan is `plan` in `src/lib.rs`; the writes run in `src/postgres.rs`,
checked for their placeholder counts and types. A statement may take the
incumbent's 30 seconds, not the 5 the other runners allow: the recompute reads
every retained fact of each listing, and it can wait behind the compaction's
row locks.

The group's reset is replay-only, as `context.json` declares. The daily
repricing digest compacts old facts into the outcome row and stays in
TypeScript: it takes the same row locks, and it reads this group's checkpoint
before it closes a day. A replayed evaluation at or before a listing's
compaction boundary adds its fact again and leaves the outcome alone, which the
next compaction clears, on both sides.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies the fact, or quarantines it when PostgreSQL refuses
the statement.

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object or array bound as a scalar or as a listing ID. node-postgres sends
  an object's `JSON.stringify` text in JavaScript's member order and an array
  as an array literal.
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

The repricing engine writes none of these. The census before wiring should
look for them.

## Evidence and cutover

`repricing-evaluation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column of the three tables (times as
stored text), the ledger and quarantine through floor runs, freezes, applied
shipping comparisons, out-of-order and repeated evaluations, handback in both
directions, compaction followed by late and new evaluations, replay-only
recovery and an operator rebuild over compacted rows, the handler's throw,
PostgreSQL rejections with their retries, and the stalls with their handback.
The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. The group is required during bootstrap.

An `evaluatedAt` or `frozenUntil` without a time zone is read in the writing
session's `TimeZone`, on both sides. Before handoff, confirm the native target
role and the incumbent's pool resolve the same `TimeZone` default.
