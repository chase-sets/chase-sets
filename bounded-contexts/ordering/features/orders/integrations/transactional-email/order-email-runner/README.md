# Ordering order email projection runner

A native Rust port of Ordering's order-confirmed email projection
(`ordering.ordering-order-transactional-email-projection`). Each stored
`ordering.order.created` fact outside cart checkout and buy-now, with a
destination email, becomes the one email delivery that
`buildOrderingTransactionalEmailProjectionHandlers` enqueues in Ordering's
Postgres notification outbox: the message
`mapOrderConfirmedToTransactionalEmail` builds through
`createTransactionalEmailNotificationMessage`, the outbox's upsert statement
and its delivery id (the idempotency key, as the message has one email
channel). The worker's native host runs it as group `order-email` when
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

`skipWhen` runs first: an order whose `sourceType` is exactly
`cart-checkout` or `buy-now` writes nothing, as those checkouts confirm
their own orders. The recipient is
`shippingDestinationSnapshot.email?.trim() || null`, with JavaScript's
whitespace; a blank, absent or null email, or a snapshot that is not an object,
writes nothing. The order reference is `deriveDisplayReferenceOrRaw`: an
`ord` (or other known) typed id over one 26-character Crockford ULID becomes
`ORD-<last 8>`, and anything else, including a value that is not a string, is
kept as it is. The template data carries the reference and `totalAmount` as
`orderTotal`, and `recipientAccountId` is `buyerAccountId`. Every member of
the message is built in the incumbent's key order: undefined members are
omitted, primitives substitute into the subject and key as template literals
render them, and the correlation id is the trace id when one is stored, else
the event id. All fifteen binds are sent as text, as node-postgres sends them,
and the statement is refused unless PostgreSQL infers the incumbent's
parameter types. The new delivery's next attempt, creation and update times
are the worker's clock in `toISOString` form, as the outbox's `now()` stamps
them.

A replayed or repeated creation (the same order id) upserts the same row: a
sent email keeps its message, channel payload and schedule; others take the
replayed message, the earlier schedule and the larger attempt limit.
Ordering's `context.json` declares no group for this projection, so the worker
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

A missing or null `shippingDestinationSnapshot`, or an email that is not a
string, throws in the recipient read, which quarantines the stream on both
sides. The recipient is read after `skipWhen` and before the message, as
`defineTransactionalEmail` does. Each of these stalls the group without
writing, so it needs a handback to pass; the incumbent applies the fact (or,
for an object with its own non-callable `toString`, alone or inside an array
order id, quarantines it, as the template literal or `join` throws):

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object or array order id, or an object anywhere in `totalAmount` or
  `buyerAccountId` (JavaScript writes its members in insertion order, and
  renders an order id into the subject or key as `[object Object]` or its
  joined elements).
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

Ordering's order commands record none of these. The census before wiring
should look for them. A native replay or rebuild over history that holds a
stalled fact stops at it again and needs the same handback.

## Evidence and cutover

`order-email-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares every outbox column except the generated id (the
three clock times are checked for agreement), the ledger and quarantine
through display references (derived, raw and non-string), skipped sources,
trimming and skipped recipients, escaping, trace and event correlation, a
repeated creation's upsert, filtered facts, handback in both directions,
recovery over a sent email and another writer's row, an operator rebuild, the
recipient throws with their retries, and the object and array stalls with
their handback. The cutover needs the runbook's readiness fingerprint and
handback rehearsal like any other group. The group is not required during
bootstrap. Its rows are read by the notification dispatcher, which is not part
of this group; the dispatcher must see the same rows whichever runner wrote
them, which the parity test establishes.

Enabling the group needs the native target role to hold SELECT, INSERT and
UPDATE on `notification_outbox` (the upsert reads the row it replaces) and
USAGE on its id sequence, as the parity test grants.
