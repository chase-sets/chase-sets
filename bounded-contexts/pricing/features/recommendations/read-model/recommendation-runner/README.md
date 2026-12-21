# Pricing recommendation projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-recommendation-projection` (source and target Pricing,
subscription `pricing.pricing-recommendation-projection` version 1, revision 1,
checkpoint `pricing-recommendation-projection:pricing:v1`), its
leased replay-only recovery and the operator's blocked-stream retry. Its settings
are checked against Pricing's worker-graph contract and `context.json`,
and its statements and binds against the incumbent's text. This crate has no
worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the six facts becomes the statement of the
incumbent `buildPricingRecommendationProjectionHandlers`, in the pass's transaction, over
the passthrough payload:

1. `pricing.market-price-snapshot.recorded` and
   `pricing.recommendation.proposed` upsert the recommendation page. A market
   price keeps an existing proposal; a proposal replaces the page and clears an
   earlier outcome.
2. `pricing.recommendation.published`, `.applied`, `.failed` and `.dismissed`
   update the page. A failure leaves an applied or dismissed recommendation
   alone.
3. No statement has a version guard, as in the incumbent, so the last fact
   applied wins. Each bind is node-postgres's text: a number through
   `String`, a boolean as `true` or `false`, undefined and null as NULL.
   PostgreSQL parses each one for the placeholder type it infers, as it does
   for the incumbent.

The incumbent handler never throws over an object payload. Every permanent
PostgreSQL rejection (a missing id, item, seller, price or time, an amount that
is not numeric or overflows `numeric(12, 2)`, a quantity cap that is not an
`integer`, an unparsable time) quarantines the stream on both sides and writes nothing; a
transient SQLSTATE retries. The plan is `plan` in `src/lib.rs`; the statement
runs in `src/postgres.rs`.

Pricing declares no group for this projection, so the runtime gives it an
implicit one (revision 1, no owned table) and its reset is replay alone: a
rebuild clears the subscription's ledger, checkpoint and marker and replays
over the kept rows. Without version guards the pages pass back through their
earlier states while the replay catches up, on either runner.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object (node-postgres sends a
  PostgreSQL array literal or `JSON.stringify` text in JavaScript's member
  order);
- a number beyond the double range (`1e400`) in a fact payload, which does
  not parse.

Pricing writes none of these. The census before wiring should look for them.

A timestamp without a zone, or a bare date, is parsed under the session's
`TimeZone` and `DateStyle`. Neither driver sets them, so both sides use the
server and role defaults. The parity test proves equality only under shared
defaults, so the worker's native role and its TypeScript role must not differ in
`ALTER ROLE ... SET timezone` or `datestyle`.

## Evidence and cutover

`recommendation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column, the ledger and quarantine through
every statement, the column defaults, the binds, the outcome guard, the
filters, handback in both directions, replay from the start, operator rebuild,
PostgreSQL rejections with their retries, and the stalls. The native checkpoint is pinned through the receipts; the two
sides' checkpoints are not compared.

Sellers' recommendation lists, a single recommendation and the price
explanation read this page through `pricing_recommendation_feed`
(`read-model/queries.ts`), and the recommendation runtime reads it before it
acts on one, so a native stall or handback lag delays all of them. Cut it over
with the runbook's readiness fingerprint and handback rehearsal. The table is
UNLOGGED (`support/runtime-support/unlogged-projection-migrations.ts`), so a
crash or failover empties it and the group replays from the start: through the
native recovery once an environment lists the group, and through the
incumbent's own recovery until then.
