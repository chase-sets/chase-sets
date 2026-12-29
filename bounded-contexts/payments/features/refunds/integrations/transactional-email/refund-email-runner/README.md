# Payments refund email projection runner

A native Rust port of Payments' refund email projection
(`payments.payments-refund-transactional-email-projection`). Each stored
`payments.refund-issued` or `payments.refund-failed` fact whose orders have
a buyer email in Payments' order inputs becomes the one email delivery that
`buildRefundTransactionalEmailProjectionHandlers` enqueues in Payments'
Postgres notification outbox: the message
`mapRefundIssuedToTransactionalEmail` or
`mapRefundFailedToTransactionalEmail` builds through
`createTransactionalEmailNotificationMessage`, the outbox's upsert statement
and its delivery id (the idempotency key, as the message has one email
channel). The worker's native host runs it as group `refund-email` when
`WORKER_NATIVE_PROJECTION_GROUPS` lists it; staging and production do, so the
TypeScript incumbent keeps running elsewhere.

The pass, its recovery and the operator's blocked-stream retry go through the
shared projection runner with the incumbent's subscription, checkpoint key,
lease, batch size and timeouts. The tests pin the projector (with its order
input read), the intents, `createTransactionalEmailNotificationMessage`,
`defineTransactionalEmail`, the outbox's `enqueueNotification`,
`createNotificationDeliveryId`, the runtime registration, the Postgres outbox
wiring, the worker graph and `context.json`, so a TypeScript change fails
here until it is mirrored.

## What it writes

The recipient is `findBuyerEmailForOrders`: no orders read nothing; otherwise
the handler reads, inside its transaction, the first `payments_order_inputs`
row by order id among the refund's orders whose `buyer_email` is not null.
That row's email trimmed with JavaScript's whitespace is the recipient and its
`buyer_account_id` the recipient account; a blank email, or no row, writes
nothing (a blank first row hides a later order's email, as the incumbent's
single-row read does). The order ids are bound as the array literal
node-postgres sends, so PostgreSQL parses them as it parses the incumbent's.

An issued refund is `refund_issued` with the subject "Refund issued for", a
failed one `refund_failed` with "Refund needs review for". The subject names
the one order's raw id when the refund has exactly one order, else the payment
id; there is no display reference. The idempotency key is
`payments:<template>:<refundId>`, so an issued and a failed outcome of the
same refund are two deliveries. The template data carries `refundId`,
`paymentId`, the order ids joined with ", ", `amount` and `currencyCode`. An
issued refund with a part that went back to the buyer's wallet balance adds
`processorRefundAmount`, the rest of the amount, and `balanceCreditRefundAmount`.
Every member of the message is built in the incumbent's key order: undefined
members are omitted, primitives substitute into the subject and key as
template literals render them, and the correlation id is the trace id when one
is stored, else the event id. All fifteen binds are sent as text, as
node-postgres sends them, and both statements are refused unless PostgreSQL
infers the incumbent's parameter types. The new delivery's next attempt,
creation and update times are the worker's clock in `toISOString` form, as
the outbox's `now()` stamps them.

The email depends on rows another group writes: Payments' order input
projection. A refund applied before its orders' inputs arrive sends no email
on either runner, and a later replay that finds them then sends it. That race
is the incumbent's too; the cutover rehearsal should run both groups as they
will run once this one is native (the order input group is already ported).

A replayed or repeated outcome (the same refund id and template) upserts the
same row: a sent email keeps its message, channel payload and schedule; others
take the replayed message, the earlier schedule and the larger attempt limit.
Payments' `context.json` declares no group for this projection, so the worker
runs it as a local group at revision 1 with no reset and no owned tables:
recovery replays over the outbox and truncates nothing.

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

Missing or null `orderIds` throws when the handler reads its length, before the
message is built. On an issued refund with a wallet part, so does an amount that is
not money or is less than that part. Both quarantine the stream on both sides. Each of
these stalls the group without writing, so it needs a handback to pass; the
incumbent applies the fact, reads nothing, or quarantines the stream (when
PostgreSQL refuses the order id literal, when a non-empty string's orders are
found and the message cannot join it, or when an object id has its own
non-callable `toString` and the template literal throws), depending on the
value:

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- `orderIds` that is not an empty string or an array of strings: a non-empty
  string, a number, an object, or an array holding anything but strings
  (node-postgres renders each into an array literal of its own, or one that
  PostgreSQL refuses, and the message joins it).
- An object or array refund id (always in the key), payment id where it is
  substituted (in the subject over several orders), or an object anywhere in
  `refundId`, `paymentId`, `amount` or `currencyCode` in the template data
  (JavaScript writes its members in insertion order).
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

Payments' refund commands record none of these. The census before wiring
should look for them, but it rebuilds into a target without order inputs, so
no recipient is found there: it surfaces the `orderIds` throws and stalls,
not the refund id, payment id, `amount` or `currencyCode` stalls, which
arise only after a recipient is found. Check those payload shapes in the
stored facts directly. A native replay or rebuild over history that holds a
stalled fact stops at it again and needs the same handback.

## Evidence and cutover

`refund-email-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts and order inputs. It compares every outbox column except the
generated id (the three clock times are checked for agreement), the ledger and
quarantine through issued and failed outcomes over one and several orders, the
first-row read with null and blank emails, empty and unknown orders, escaped
order ids and values, trace and event correlation, a repeated outcome's
upsert, filtered facts, handback in both directions, recovery and rebuild over
a sent email, a tampered pending one and another writer's row, the order id
throws with their retries, the object and array stalls with their handback,
and the order id stalls the incumbent applies (a list holding a number) or
quarantines (a bare number) on handback. The cutover needs the runbook's
readiness fingerprint and handback rehearsal like any other group. The group
is not required during bootstrap. Its rows are read by the notification
dispatcher, which is not part of this group; the dispatcher must see the same
rows whichever runner wrote them, which the parity test establishes.

Enabling the group needs the native target role to hold SELECT on
`payments_order_inputs`, SELECT, INSERT and UPDATE on `notification_outbox`
(the upsert reads the row it replaces) and USAGE on its id sequence, as the
parity test grants.
