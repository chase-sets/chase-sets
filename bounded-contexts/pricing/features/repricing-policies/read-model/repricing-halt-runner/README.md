# Pricing repricing halt projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-repricing-halt-projection` (source and target Pricing, subscription
`pricing.pricing-repricing-halt-projection` version 1, revision 1, checkpoint
`pricing-repricing-halt-projection:pricing:v1`, streams under `pricing.`),
its leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Pricing's worker-graph contract, `context.json`
and the API's handler set, and its statement against the incumbent's text.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `pricing.repricing-halt.engaged` and
`pricing.repricing-halt.released` fact becomes the version-guarded upsert of
the incumbent `buildRepricingHaltProjectionHandlers`, with the values
node-postgres would bind, sent as text: the seller from
`extractIdFromStreamId(event.streamId, "pricing.repricing-halt-")`, whether
the type is the engagement, `changedAt` (a string as itself, a number or
boolean through `String`, undefined and null as NULL) and the stream version.

The handler builds its bind array before the query, so a stream outside
`pricing.repricing-halt-` throws before anything is bound. That throw
quarantines the stream on both sides, as do PostgreSQL's rejections (a
missing or unparseable `changedAt`). The plan is `plan` in `src/lib.rs`.

The group's reset is replay-only: recovery replays over the kept rows, which
the version guard makes converge, and clears no table.

## Differences from the incumbent

- A payload that is not an object, or an array or object `changedAt` bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. The second it
  sends as text to a `timestamptz` placeholder, where PostgreSQL's lenient
  datetime parser can accept an array literal or `JSON.stringify` text that
  holds a time. This port does not build that text, so the group needs a
  handback to pass it.

## Evidence and cutover

`repricing-halt-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the rows, the checkpoint, the ledger and
quarantine through engagement and release in either order, a numeric
`changedAt` (refused as a timestamp), a stream outside the halt prefix, handback in both directions,
replay-only recovery and operator rebuild over kept rows, PostgreSQL
rejections and retries, and the stalls. Before wiring, census the stored halt
facts for the stalling shapes above: one such fact stalls the group until a
handback.
