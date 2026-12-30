# Settlement payout email projection runner

A native Rust port of Settlement's payout-completed email projection
(`settlement.settlement-payout-transactional-email-projection`). Each stored
`settlement.payout.completed` fact with a notification email becomes the one
email delivery that `buildSettlementPayoutTransactionalEmailProjectionHandlers`
enqueues in Settlement's Postgres notification outbox: the message
`mapPayoutCompletedToTransactionalEmail` builds through
`createTransactionalEmailNotificationMessage`, the outbox's upsert statement
and its delivery id (the idempotency key, as the message has one email
channel). The worker's native host runs it as group `payout-email` when
`WORKER_NATIVE_PROJECTION_GROUPS` lists it; staging and production do, so the
TypeScript incumbent keeps running elsewhere.

The pass, its recovery and the operator's blocked-stream retry go through the
shared projection runner with the incumbent's subscription, checkpoint key,
lease, batch size and timeouts. The tests pin the projector, the intent,
`createTransactionalEmailNotificationMessage`, `defineTransactionalEmail`,
the display reference, the outbox's `enqueueNotification`,
`createNotificationDeliveryId`, the runtime registration, the Postgres outbox
wiring, the worker graph and `context.json`, so a TypeScript change fails here
until it is mirrored.

## What it writes

The recipient is `notificationEmail?.trim() || null`, with JavaScript's
whitespace; a blank, absent or null email writes nothing. The payout reference
is `deriveDisplayReferenceOrRaw`: a `pyo` (or other known) typed id over one
26-character Crockford ULID becomes `PYO-<last 8>`, and anything else,
including a value that is not a string, is kept as it is. The requested and
net amounts are `requestedAmount ?? amount` and `netAmount ?? amount`, the fee
`feeAmount ?? "0.00"`, and the template data's `amount` is the net amount.
Every member of the message is built in the incumbent's key order: undefined
members are omitted, `recipientAccountId` only when `accountId` is present,
primitives substitute into the subject and key as template literals render
them, and the correlation id is the trace id when one is stored, else the
event id. All fifteen binds are sent as text, as node-postgres sends them, and
the statement is refused unless PostgreSQL infers the incumbent's parameter
types. The new delivery's next attempt, creation and update times are the
worker's clock in `toISOString` form, as the outbox's `now()` stamps them.

A replayed or repeated completion (the same payout id) upserts the same row:
a sent email keeps its message, channel payload and schedule; others take the
replayed message, the earlier schedule and the larger attempt limit.
Settlement's `context.json` declares no group for this projection, so
the worker runs it as a local group at revision 1 with no reset and no owned
tables: recovery replays over the outbox and truncates nothing.

A replay only finds a sent email's row while the row exists. The shared outbox
retention sweep deletes `sent` and `failed` rows 30 days after their last
update, so a recovery or rebuild that reaches an older fact inserts a new
pending row, as the incumbent does. The outbox dispatcher does not send it: a
delivery created 30 days or more after its `source_occurred_at` is marked
`failed` when it is claimed. This runner writes both columns, so the rule
covers its rows. A blocked email stream must be retried, or a stalled group
handed back, within those 30 days if its emails should still go out; see
`docs/architecture/postgres-retention-sweeps.md`.

## Differences from the incumbent

Trimming a notification email that is not a string throws, which
quarantines the stream on both sides. The recipient is read
before the message, as `defineTransactionalEmail` does. Each of these stalls
the group without writing, so it needs a handback to pass; the incumbent
applies the fact (or, for an object with its own non-callable `toString`,
quarantines it, as the template literal throws):

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object or array payout id, or an object anywhere in an amount or
  `accountId` (JavaScript writes its members in insertion order, and renders a
  payout id into the subject or key as `[object Object]` or its joined
  elements).
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

Settlement's payout commands record none of these. The census before wiring
should look for them. A native replay or rebuild over history that holds a
stalled fact stops at it again and needs the same handback.

## Evidence and cutover

`payout-email-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares every outbox column except the generated id (the
three clock times are checked for agreement), the ledger and quarantine
through display references (derived, raw and non-string), the amount and fee
fallbacks, trimming and skipped recipients, escaping, trace and event
correlation, a repeated completion's upsert, filtered facts, handback in both
directions, recovery over a sent email and another writer's row, an operator
rebuild, the recipient throws with their retries, and the object and array
stalls with their handback. The cutover needs the runbook's readiness
fingerprint and handback rehearsal like any other group. The group is not
required during bootstrap. Its rows are read by the notification dispatcher,
which is not part of this group; the dispatcher must see the same rows
whichever runner wrote them, which the parity test establishes.

Enabling the group needs the native target role to hold SELECT, INSERT and
UPDATE on `notification_outbox` (the upsert reads the row it replaces) and
USAGE on its id sequence, as the parity test grants.
