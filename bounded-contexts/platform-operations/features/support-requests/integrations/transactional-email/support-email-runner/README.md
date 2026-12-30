# Platform Operations support request email projection runner

A native Rust port of Platform Operations' support request email projection
(`platform-operations.support-request-transactional-email-projection`). Each
stored `support.support-request.opened` or `support.support-request.resolved`
fact whose order has a buyer email in Platform Operations' support order
sources becomes the one email delivery that
`buildSupportRequestTransactionalEmailProjectionHandlers` enqueues in Platform
Operations' Postgres notification outbox: the message
`mapSupportRequestOpenedToTransactionalEmail` or
`mapSupportRequestResolvedToTransactionalEmail` builds through
`createTransactionalEmailNotificationMessage`, the outbox's upsert statement
and its delivery id (the idempotency key, as the message has one email
channel). The worker's native host runs it as group `support-email` when
`WORKER_NATIVE_PROJECTION_GROUPS` lists it; staging and production do, so the
TypeScript incumbent keeps running elsewhere.

The pass, its recovery and the operator's blocked-stream retry go through the
shared projection runner with the incumbent's subscription, checkpoint key,
lease, batch size, timeouts and `support.` stream prefix. The tests pin the
projector (with its order source read), both intents,
`createTransactionalEmailNotificationMessage`, `defineTransactionalEmail`,
the display reference, the outbox's `enqueueNotification`,
`createNotificationDeliveryId`, the runtime registration, the Postgres outbox
wiring, the worker graph and `context.json`, so a TypeScript change fails here
until it is mirrored.

## What it writes

The recipient is `findBuyerEmailForOrder`: the handler reads, inside its
transaction, the one `support_order_sources` row for the request's
`orderId`. That row's email trimmed with JavaScript's whitespace is the
recipient and its `buyer_account_id` the recipient account; a missing or
null order id, no row, or a null or blank email writes nothing. A string,
number or boolean order id is bound as the text node-postgres sends. The
support reference is `deriveDisplayReferenceOrRaw` of the request id
(`SUP-<last 8>` for a `sup` ULID, the raw value otherwise). The template data
carries the request id, reference, order id and flow type, and a resolved
request adds `resolution.resolutionType ?? "resolved"` and
`resolution.summary ?? ""` (an absent, null or non-object resolution takes
both defaults). Every member of the message is built in the incumbent's key
order: undefined members are omitted, primitives substitute into the subject
and key as template literals render them, and the correlation id is the trace
id when one is stored, else the event id. All fifteen binds are sent as text,
as node-postgres sends them, and both statements are refused unless
PostgreSQL infers the incumbent's parameter types. The new delivery's next
attempt, creation and update times are the worker's clock in `toISOString`
form, as the outbox's `now()` stamps them.

The email depends on rows another group writes: Platform Operations' support
order source projection. A request applied before its order's source arrives
sends no email on either runner, and a later replay that finds it then sends
it. That race is the incumbent's too; the cutover rehearsal should run both
groups as they will run once this one is native (the order source group is
already ported).

A replayed or repeated request (the same request id and type) upserts the
same row: a sent email keeps its message, channel payload and schedule; others
take the replayed message, the earlier schedule and the larger attempt limit.
Platform Operations declares no group for this projection, so the worker runs
it as a local group at revision 1 with no reset and no owned tables: recovery
replays over the outbox and truncates nothing.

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

Nothing the incumbent applies throws, so neither side quarantines a stream,
with one exception: an object or array request id holding its own `toString`
can throw when the incumbent renders it, quarantining the stream, while this
port stalls on it (the conservative side). Each of these stalls the native group without writing, so it needs a handback
to pass; the incumbent applies the fact, sending an email or reading nothing,
depending on the value:

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object or array `orderId` (node-postgres binds its JSON text or an array
  literal, which this port does not build).
- An object or array request id (rendered in the subject, key and template
  data; an array stalls through the key template).
- An object flow type, or an array holding an object (rendered in the
  template data; an array of plain values renders).
- An object anywhere in the resolution's type or summary (JavaScript writes
  its members in insertion order).
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

Platform Operations' support commands record none of these. The census before
wiring should look for them, but it rebuilds into a target without order
sources, so no recipient is found there: it surfaces only the `orderId`
stalls, not the request id, flow type or resolution stalls, which arise only
after a recipient is found. Check those payload shapes in the stored facts
directly. A native replay or rebuild over history that holds a stalled fact
stops at it again and needs the same handback.

## Evidence and cutover

`support-email-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts and order sources. It compares every outbox column except
the generated id (the three clock times are checked for agreement), the ledger
and quarantine through derived and raw references, null, blank and missing
recipients, numeric and boolean order ids, resolution defaults, escaped
values, trace and event correlation, a repeated request's upsert, filtered
facts, handback in both directions, recovery and rebuild over a sent email, a
tampered pending one and another writer's row, a retry with nothing blocked,
and the object and array stalls with their handback, including over a replay.
The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. The group is not required during bootstrap. Its rows
are read by the notification dispatcher, which is not part of this group; the
dispatcher must see the same rows whichever runner wrote them, which the
parity test establishes.

Enabling the group needs the native target role to hold SELECT on
`support_order_sources`, SELECT, INSERT and UPDATE on `notification_outbox`
(the upsert reads the row it replaces) and USAGE on its id sequence, as the
parity test grants.
