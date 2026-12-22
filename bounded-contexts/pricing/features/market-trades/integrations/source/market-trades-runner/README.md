# Pricing market trades projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`pricing-market-trades-projection` group (target Pricing, revision 2), which
builds the Trades Tape. Its six subscriptions run in manifest order under the
group lease `projection-group:pricing.pricing-market-trades-projection`:

| Source | Checkpoint suffix | Order | Facts |
| --- | --- | --- | --- |
| Ordering | `:ordering:v3` | 60 | an order created, cancelled or ready |
| Fulfillment | `:fulfillment:v1` | 70 | a shipment created, delivered or returned |
| Identity | `:identity:v1` | 80 | an account badge assigned |
| Payments | `:payments:v1` | 90 | a capture or a fraud warning |
| Authenticity | `:authenticity:v1` | 100 | a case opened or its verdict |
| Settlement | `:settlement:v2` | 110 | a linkage flagged or cleared, a hold placed |

Its settings are checked against Pricing's worker-graph contract and
`context.json`. This crate has no worker selection, grant, readiness, wake,
session or serving change.

Each fact becomes the incumbent's statements in the incumbent's order, with the
values node-postgres binds. The statements, the handlers around them and
Settlement's two payload normalizers are checked against the TypeScript text.
`plan` in `src/lib.rs` builds them and `src/postgres.rs` runs them, one
transaction per page as the shared runner does.

A handler that throws quarantines its stream on both sides: order lines that
are not an array, a null line, missing payment order ids, a badge on a stream
that is not an account's, or a linkage or hold payload its normalizer refuses.
`plan` finds the throw before it runs anything, where the incumbent rolls the
earlier statements back. PostgreSQL's own refusals quarantine on both sides.

## Differences from the incumbent

- A payload that is not an object stalls the member without writing, as the
  incumbent's page read refuses it itself.
- An array or object where the incumbent binds one value stalls the member. The
  incumbent binds its array literal or JSON text, or, for an order's
  `sourceType`, finds no sale channel and quarantines on the missing column.
  None of the sources writes one.
- Each statement is given five seconds. One that waits longer for an account's
  lock is rolled back and retried, where the incumbent waits up to its
  transaction budget.
- Authenticity is optional to the incumbent, which leaves its subscription out
  where that context is not mounted. This runner always reads it, as the worker
  always mounts it.

## Evidence and cutover

`pricing-market-trades-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's group runner on separate schemas of one disposable
database, with each source's facts in its own schema and role. It compares
every column of the six tables, the checkpoints, the ledger and the quarantine
through:

- the life of an order on the tape: a line dropped by a repeated creation, each
  sale channel, sale, delivery, cancellation, return, a changed currency, a
  fraud warning, a frozen badge, both verdicts and a hold
- a linkage flagged, flagged again over other accounts and cleared, beside
  another cluster over the same pair, and an order created under one
- a linkage the stopped `settlement:v1` subscription had already applied
- an order created at or before its account's latest hold
- handback in both directions
- refusals and throws on every member, deferred facts and halted later members
- an Authenticity stall after the earlier members committed their pages
- recovery: a lost marker, an operator rebuild, a retry on each member and a
  reset with blocked streams that leaves both rebuilds unfinished

Recovery replays without clearing the tables, as the incumbent's does. The
rollup closer drains the re-derive queue concurrently and acknowledges by
`generation`, which this runner advances as the incumbent does.

The group is required during bootstrap, and rollups, net shipping and seller
economics read the tape. Its cutover needs the runbook's readiness fingerprint,
a handback rehearsal and a census of stored facts for the stalling shapes above.
