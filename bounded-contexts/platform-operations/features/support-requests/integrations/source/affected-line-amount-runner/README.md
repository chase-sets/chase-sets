# Support affected-line-amount projection runner

The opt-in `native-postgres` feature runs one leased pass of the
`support-affected-line-amount-projection` group (target Platform Operations,
revision 1): its Ordering subscription (`ordering.order.line-item-amounts-published`,
checkpoint `support-affected-line-amount-projection:ordering:v1`, manifest order 71)
and then its Payments subscription (`payments.payment-created`, checkpoint
`support-affected-line-amount-projection:payments:v1`, order 72), both under the
group lease `projection-group:platform-operations.support-affected-line-amount-projection`.
It is the first group of several subscriptions on the shared runner's
`run_group_fenced`. This crate has no worker selection, grant, readiness, wake
or serving change.

Each fact runs the incumbent's statements verbatim and in their order, bound
as node-postgres binds the payload's values (text format; null and missing
values as NULL; numbers as their JavaScript text), and each statement is
refused unless PostgreSQL infers the placeholder types the incumbent binds.

## Differences from the incumbent

- There is no native recovery. The incumbent's replay-only reset stays the
  reset path.
- A payload value node-postgres would bind as JSON text or an array literal
  (an object or array where a string is read), or line items given as a
  string, stalls the group without writing; the incumbent applies it on
  handback. Reads that throw in the incumbent (line items or order ids that
  are not iterable, a currency code that is not a string, a property of null)
  poison the stream on both sides.
- `updated_at` is each transaction's `now()` on both sides.
- The 5-second statement and 40-second pass limits match the other native
  runners; the pass limit covers both subscriptions.

## Evidence boundary

The unit test checks both subscriptions' settings and manifest orders against
the worker-graph contract and the manifest group. It does not establish
database parity. The opt-in
[`affected-line-amount-native-runner-parity.db.test.ts`](../affected-line-amount-native-runner-parity.db.test.ts)
runs the native group pass against the incumbent's group runner and compares
rows, both checkpoints, the ledger and quarantine across pricing, removal and
rounding, handback in both directions, a refused amount that quarantines the
Ordering stream and halts the later Payments order on both sides, and loosely
typed payloads.

Use only a fresh disposable PG18 cluster. Set `SUPPORT_AFFECTED_RUNNER_URL`
to a literal 127.0.0.1 nondefault port, with database and disposable superuser
owner both `affected_runner_parity` and an independent 64-hex password. Set
the database comment externally to `affected-runner-parity:` followed by the
fresh 64-hex `SUPPORT_AFFECTED_RUNNER_MARKER`. Set
`SUPPORT_AFFECTED_RUNNER_BINARY` to the absolute path of the
`affected_line_amount_runner_parity` example built with `native-postgres`.
Destroy the cluster afterward. This does not prove managed authority or live
cutover.

## Before cutover

- Census stored line-amount and payment facts for object or array values
  where the incumbent reads strings; each one would stall the native group.
