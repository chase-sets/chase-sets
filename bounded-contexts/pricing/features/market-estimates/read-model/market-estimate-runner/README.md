# Pricing market price estimate projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-market-price-estimate-projection` (source and target Pricing,
subscription `pricing.pricing-market-price-estimate-projection` version 1,
revision 1, checkpoint `pricing-market-price-estimate-projection:pricing:v1`,
streams under `pricing.`), its leased recovery and the operator's
blocked-stream retry. Its settings are checked against Pricing's worker-graph
contract, `context.json` and the market estimates runtime's handler set, and
its statement against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `pricing.market-price.estimated` fact becomes the one
upsert of the incumbent `buildPricingMarketEstimateProjectionHandlers` with
the values node-postgres would bind, sent as text: a string as itself, a
number or boolean through `String`, undefined and null as NULL. The estimate
version binds `String(Number(data.estimateVersion))`, as JavaScript converts
it (radix prefixes, `Infinity`, `NaN` and arrays included); the band members
bind NULL when the band or member is undefined or null. A null or missing
`window` or `inputs` makes the incumbent's member read throw, which
quarantines the stream, before any bind. PostgreSQL's rejections (a version
it cannot read as bigint, NULL times, an amount past numeric(12,2), an
unknown confidence, a fractional count) quarantine the stream on both sides.
The plan is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`, and
`src/js.rs` holds the JavaScript number conversions.

Pricing declares no projection group for this subscription, so the runtime
builds a local one: no owned tables and no reset strategy. Its reset clears
nothing and its rebuild settles the generation, as a replay-only group's
does, and this port recovers it that way. The upsert only replaces an older
estimate version, so a replay in order converges over the kept rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- An array or object bound directly stalls the group without writing. The
  incumbent sends an array as a PostgreSQL array literal and an object as its
  `JSON.stringify` text, which this port does not build, so the group needs a
  handback to pass it.

## Evidence and cutover

`market-estimate-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the table, the checkpoint, the ledger and
quarantine through estimates and the estimate guard, numeric and radix
members, bands, offsets and fractions in times, handback in both directions,
replay in place, operator rebuild, the handler's throws, PostgreSQL
rejections and retries, the array and object stalls with their handback and a
replay that stops on blocked streams. Before wiring, census the stored
estimates for array or object members, because one such fact stalls the
group until a handback. The cutover needs the runbook's readiness
fingerprint and handback rehearsal like any other group.
