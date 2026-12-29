# Payments fraud alert projection runner

> **Retired, waiting to be removed.** Nothing sends the `ops-alert` channel, so
> the deliveries below never reached staff. Fraud signals are now read live by
> Operations Attention (`listPaymentFraudSignals`), and the TypeScript group
> writes nothing. This runner still writes the old delivery, which the
> dispatcher marks failed, so `fraud-alert-native-runner-parity.db.test.ts` no
> longer passes. Remove both, the group and its place in the environments'
> group lists together.

A native Rust port of Payments' fraud alert projection
(`payments.payments-fraud-alert-projection`). Each stored Stripe fraud signal
(an early fraud warning, or a fraud review opened or closed) becomes the one
`ops-alert` delivery that `buildPaymentFraudAlertProjectionHandlers` enqueues
in Payments' Postgres notification outbox: the message `fraudAlertMessage`
builds, the outbox's upsert statement and its delivery id. The worker's native
host runs it as group `fraud-alert` when `WORKER_NATIVE_PROJECTION_GROUPS`
lists it; only staging does, so the TypeScript incumbent keeps running elsewhere.

The pass, its replay-only recovery and the operator's blocked-stream retry go
through the shared projection runner with the incumbent's subscription,
checkpoint key, lease, batch size and timeouts. The tests pin the handler file,
the outbox's `enqueueNotification`, `createNotificationDeliveryId`, the
runtime registration, the Postgres outbox wiring, the worker graph and
`context.json`, so a TypeScript change fails here until it is mirrored.

## What it writes

Every member of the message is built in the incumbent's key order: undefined
members are omitted, `??` chains pass over only undefined and null, order ids
join as `Array.prototype.join` renders them, numbers render as JavaScript
does, and the correlation id is the trace id when one is stored, else the
event id. All fifteen binds are sent as text, as node-postgres sends them, and
the statement is refused unless PostgreSQL infers the incumbent's parameter
types. The new delivery's next attempt, creation and update times are the
worker's clock in `toISOString` form, as the outbox's `now()` stamps them.

A replayed signal upserts the same delivery: a sent delivery keeps its
message, channel payload and schedule; others take the replayed message, the
earlier schedule and the larger attempt limit. The outbox is shared with
Payments' other notification groups, so replay-only recovery truncates
nothing.

## Differences from the incumbent

`orderIds` that are not an array make `join` throw, which quarantines the
stream on both sides. Each of these stalls the group without writing, so it
needs a handback to pass; the incumbent applies the fact, or quarantines it
where rendering an object with its own `toString` member throws:

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object, or an array holding one, anywhere in the message (JavaScript
  writes its members in insertion order, and renders it into the body or the
  order ids as `[object Object]` or its joined elements).
- An array rendered into the body or joined into the order ids.
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

Payments' webhook handling records none of these. The census before wiring
should look for them. A native replay or rebuild over history that holds a
stalled fact stops at it again and needs the same handback.

## Evidence and cutover

`fraud-alert-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every outbox column except the generated id
(the three clock times are checked for agreement), the ledger and quarantine
through every signal type, nullish chains, joined elements, escaping, trace
and event correlation, filtered facts, handback in both directions, replay-only
recovery over a sent delivery and another group's row, an operator rebuild,
the `join` throws with their retries, and the object and array stalls with
their handback. The cutover needs the runbook's readiness fingerprint and
handback rehearsal like any other group. The group is not required during
bootstrap. Its rows are read by the notification dispatcher, which is not part
of this group; the dispatcher must see the same rows whichever runner wrote
them, which the parity test establishes.

Enabling the group needs the native target role to hold INSERT and UPDATE on
`notification_outbox` and USAGE on its id sequence, as the parity test grants.
