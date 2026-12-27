# Payments refund projection runner

The opt-in `native-postgres` feature runs one leased pass of
`payments-refund-projection` (source and target Payments, subscription
`payments.payments-refund-projection` version 1, revision 1, checkpoint
`payments-refund-projection:payments:v1`), its leased replay-only recovery and
the operator's blocked-stream retry. Its settings are checked against
Payments' worker-graph contract and `context.json`, and its statements and
binds against the incumbent's text. This crate has no worker selection,
grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the three `payments.refund-*` facts becomes the
statement of the incumbent `buildRefundProjectionHandlers`, in the pass's
transaction, over the passthrough payload:

1. `payments.refund-requested` upserts the refund page with its causation
   flattened as `causationColumns` does (`causation?.member ?? null`, so a
   missing, null or primitive causation or allocation reads nothing, and
   `false`, `0` and `""` are kept) and the order ids as
   `JSON.stringify(data.orderIds)`.
2. `payments.refund-issued` and `payments.refund-failed` update the page. An
   issued refund records the part that went back to the buyer's wallet balance,
   or NULL without one.
3. Each statement carries the incumbent's `last_stream_version` guard, and
   each bind is node-postgres's text: a number through `String`, a boolean as
   `true` or `false`, undefined and null as NULL. PostgreSQL parses each one
   for the placeholder type it infers, as it does for the incumbent; the
   runner refuses a statement whose inferred types differ from the table's.

The incumbent handler never throws over an object payload. Every permanent
PostgreSQL rejection (a missing refund id, order ids or timestamp, an amount
that is not numeric or overflows `numeric(12, 2)`) quarantines the stream on
both sides and writes nothing; a transient SQLSTATE retries. The plan is
`plan` in `src/lib.rs`; the statement runs in `src/postgres.rs`.

Payments declares no group for this projection, so the runtime gives it an
implicit one (revision 1, no owned table) and its reset is replay alone: a
rebuild clears the subscription's ledger, checkpoint and marker and replays
over the kept rows, whose version guards keep a page from moving backwards.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object (node-postgres sends a PostgreSQL array
  literal or `JSON.stringify` text in JavaScript's member order);
- a number beyond the double range (`1e400`) in a fact payload, which does
  not parse.

Payments writes none of these. The census before wiring should look for them.

A timestamp without a zone, or a bare date, is parsed under the session's
`TimeZone` and `DateStyle`. Neither driver sets them, so both sides use the
server and role defaults. The parity test proves equality only under shared
defaults, so the worker's native role and its TypeScript role must not differ in
`ALTER ROLE ... SET timezone` or `datestyle`.

## Evidence and cutover

`refund-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate schemas of one disposable database over the same stored
facts. It compares every column as text, the ledger and quarantine through
every statement, the causation and bind shapes, order ids, the version guards
across streams, the filters, handback in both directions, replay from the
start, operator rebuild, PostgreSQL rejections with their retries, and the
stalls. The native checkpoint is pinned through the receipts; the two sides'
checkpoints are not compared.

The issued statement names `balance_credit_refund_amount`, which the Payments
schema adds when a release's bootstrap or a TypeScript worker first applies it.
Until then PostgreSQL cannot prepare the statement: the pass fails and is retried,
and no stream is blocked.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. `read-model/queries.ts` reads `payments_refund_pages`
for a refund, an order's refunds and the stuck-refund list; none of them has a
non-test caller today, so a native stall or handback lag delays only those
reads once they are used. The table is UNLOGGED
(`support/runtime-support/unlogged-projection-migrations.ts`), so a crash or
failover empties it and the group replays from the start: through the native
recovery once an environment lists `refunds`, and through the incumbent's
own recovery until then.
