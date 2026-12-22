# Payments payment projection runner

The opt-in `native-postgres` feature runs one leased pass of
`payments-payment-projection` (source and target Payments, subscription
`payments.payments-payment-projection` version 1, revision 1, checkpoint
`payments-payment-projection:payments:v1`), its leased truncating recovery and
the operator's blocked-stream retry. Its settings are checked against
Payments' worker-graph contract and `context.json`, and its statements and
binds against the incumbent's text. The host serves it as the `payment-page`
group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the ten `payments.payment*` facts becomes the
statement of the incumbent `buildPaymentProjectionHandlers`, in the pass's
transaction, over the passthrough payload:

1. `payments.payment-created` and `payments.payment.creation-recorded.v1`
   upsert the payment page and replace its order links in one statement. A
   creation from a source another payment already holds writes neither. One
   recorded before its provider attempt has no processor facts and is
   `provider-pending`.
2. The other eight update the page: a provider refusal, authorization,
   capture, failure, cancellation, cumulative refund, dispute and
   liability-shift outcome. A refund recorded before cumulative tracking has no
   `refundedAmount`; both sides read its `amount`, the cumulative figure then.
3. Each statement carries the incumbent's `last_stream_version` guard, and
   each bind is node-postgres's text: a number through `String`, a boolean as
   `true` or `false`, undefined and null as NULL. PostgreSQL parses each one
   for the placeholder type it infers, as it does for the incumbent.

The incumbent handler never throws over an object payload. Every permanent
PostgreSQL rejection (a missing payment id, order ids that are missing, not an
array or hold a null, an amount that is not numeric or overflows
`numeric(12, 2)`, a missing or unparsable time) quarantines the stream on both
sides and writes nothing; a transient SQLSTATE retries. The plan is `plan` in
`src/lib.rs`; the statement runs in `src/postgres.rs`.

`context.json` resets the group by truncating `payments_payment_orders` and
`payments_payment_pages`. A foreign key onto either from a table outside the
group refuses the native truncate, where the incumbent would reset the
referencing table's group with it. No such table exists today.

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

`payment-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate schemas of one disposable database over the same stored
facts. It compares every column of both tables, the ledger and quarantine
through every statement, source conflicts, order links, binds, the version
guards across streams, the filters, handback in both directions, truncate and
replay, operator rebuild, a foreign-key dependent, PostgreSQL rejections with
their retries, and the stalls. The native checkpoint is pinned through the
receipts; the two sides' checkpoints are not compared.

This is the page buyers, sellers, Checkout and the payment recovery jobs read
(`read-model/queries.ts`), so a native stall or handback lag delays all of
them. Cut it over only after the runbook's readiness fingerprint and handback
rehearsal, and after the smaller Payments groups have run natively for a
release. Both tables are UNLOGGED
(`support/runtime-support/unlogged-projection-migrations.ts`), so a crash or
failover empties them and the group replays from the start: through the native
recovery once an environment lists the group, and through the incumbent's own
recovery until then.
