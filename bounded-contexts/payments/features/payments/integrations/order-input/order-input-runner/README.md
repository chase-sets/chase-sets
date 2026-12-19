# Payments order input projection runner

The opt-in `native-postgres` feature runs one leased pass of
`payments-order-input-projection` (source Ordering, target Payments,
subscription `payments.order-input-projection` version 3, revision 1,
checkpoint `payments-order-input-projection:ordering:v3`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Payments' worker-graph contract and `context.json`, and its
handlers against the incumbent's text. This crate has no worker selection,
grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Ordering fact becomes the one statement of the incumbent
`buildPaymentsOrderInputProjectionHandlers`:

- `ordering.order.created` upserts the order's payment inputs: its source,
  buyer, trimmed buyer email, seller, amounts, commercial terms, shipping
  destination and listing evidence, at status `pending-reservation`, stamped
  with the fact's recorded time. A re-creation resets the status and clears
  the pending payment, deadline, cancellation and readiness, and keeps the
  creation time.
- `ordering.order.pending-payment-recorded` records the pending payment and
  its deadline.
- `ordering.order.cancelled` and
  `ordering.order.ready-for-fulfillment-recorded` set the status and its time.

The creation's 28 binds are evaluated in the incumbent's order:

- Each `??` fallback treats only null and undefined as missing, so a false,
  zero or empty member is sent as itself.
- The seller payout is `normalizeMoneyAmount` of the snapshot's payout, or of
  `sumMoneyAmounts` of the seller net and the seller shipping payout fallback.
  Both are ported from `contracts/primitives/money.ts`: trimmed, ASCII
  digits with at most two places, at most 9999999999.99, rendered with two
  places. A member that is not a string, an invalid amount or a sum above the
  maximum throws.
- The sales fee lines, the address snapshot and the evidence lines are sent as
  their `JSON.stringify` text for the `jsonb` placeholders. A primitive or
  array destination reads no member and renders `{}`; a falsy one is NULL.
  The address keeps present members, null included, and the second line and
  email only when truthy. Lines without truthy evidence are skipped.

Every throw (a present email that is not a string, a nullish commercial terms
snapshot, an unpayable seller payout, lines that are not an array, a null
line) happens before the statement, quarantines the stream on both sides and
writes nothing, as do PostgreSQL's rejections (a missing id, an amount
`numeric(12,2)` cannot hold, a basis-point value that is not an integer). The
plan is `plan` in `src/lib.rs`; the statement runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A scalar member bound as an array or object stalls the group rather than send
  a different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. Ordering writes none.

## Evidence and cutover

`payments-order-input-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Ordering facts. It compares every column of the table as
the server renders it, the checkpoint, the ledger and quarantine through:

- every optional member, defaults, falsy members, number amounts, a total
  PostgreSQL rounds, a normalized and a summed payout, primitive and object
  destinations, skipped lines
- a re-creation that resets its status, a pending payment before creation,
  pending payment, readiness and cancellation
- a creation on a foreign stream and the type filter
- handback in both directions, replay in place and operator rebuild
- throws (text lines, a non-string email, a null snapshot, a three-place
  payout, a null line after an evidence line) and rejections (a missing buyer,
  a non-numeric and an oversized total, a fractional basis-point value) with
  their retries
- a replay that stops on blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
