# Marketplace review notice projection runner

A native Rust port of Marketplace's review reveal notices
(`marketplace.marketplace-review-notification-projection`). Each stored
`marketplace.review.revealed` fact tells the account a review is about that it
can now read it: the notification `mapReviewRevealedToNotification` builds,
enqueued in Marketplace's Postgres notification outbox with one row for each of
its channels. The worker's native host runs it as group `review-notice` when
`WORKER_NATIVE_PROJECTION_GROUPS` lists it; staging and production do, so the
TypeScript incumbent keeps running elsewhere.

The pass, its recovery and the operator's blocked-stream retry go through the
shared projection runner with the incumbent's subscription, checkpoint key,
lease and batch size. A statement may take 5 seconds and an idle transaction 8,
shorter than the incumbent allows. The tests pin the projector, the mapper and its
channel builder, the role parser, the buyer email read, the link builder's
checks and Marketplace's routes under `account/reviews`, the display reference,
the translator and both English texts, the outbox's `enqueueNotification` and
`createNotificationDeliveryId`, the runtime registration, the worker graph and
`context.json`, so a TypeScript change fails here until it is mirrored.

The other review notices are not here. The opportunity notice is written by the
review source groups, and the reminder by a scheduled sweep.

## What it writes

The handler reads the review and its author's name inside its transaction. A
review that is not stored, or is held, writes nothing. The recipient is the
review's subject, whose side of the order is the opposite of the author's:

- A buyer gets a web row, and an email row before it when the order's captured
  buyer email is not blank once trimmed with JavaScript's whitespace.
- A seller gets a web row only, and the order's email is not read.

The title names the order by its display reference, or by its raw id when that
is not a typed ULID. The body names the author, or "the seller" or "the buyer"
when no name is stored; an empty stored name is used as it is. The link is the
review's own page. The idempotency key is
`notifications:marketplace:review_revealed:<reviewId>`, and since email is
never the only channel, each delivery id is the encoded form with its channel
and place. Every member is built in the incumbent's key order, the correlation
id is the trace id when one is stored, else the event id, and both rows carry
the one time the outbox's clock gave the message. All binds are sent as text,
as node-postgres sends them, and each statement is refused unless PostgreSQL
infers the incumbent's types.

The notice depends on rows other groups write: Marketplace's review pages,
review account sources and review order sources. A reveal applied before its
review's page exists writes nothing on either runner, and a later replay that
finds the page then writes it. That race is the incumbent's too, whose comment
relies on the page being applied first; the cutover rehearsal should run the
groups as they will run once this one is native.

A replayed or repeated reveal upserts the same rows: a sent notice keeps its
message, channel payload and schedule; others take the replayed message, the
earlier schedule and the larger attempt limit. A replay after the order's email
was stored or removed writes the web row under another place in the message,
which is another delivery id, on both runners. `context.json` declares the
group replay-only with no owned tables, so recovery truncates nothing.

A replay only finds a sent notice's rows while they exist. The shared outbox
retention sweep deletes `sent` and `failed` rows 30 days after their last
update, so a recovery or rebuild that reaches an older reveal inserts new
pending rows, as the incumbent does. The outbox dispatcher does not send them:
a delivery created 30 days or more after its `source_occurred_at` is marked
`failed` when it is claimed. A blocked stream must be retried, or a stalled
group handed back, within those 30 days if its notices should still go out; see
`docs/architecture/postgres-retention-sweeps.md`.

## Differences from the incumbent

A stored author role that is neither side, and a review id that names a stored
review but that the link builder refuses (not a string, empty, over 256 UTF-16
units, holding a space, a control character or any of `\/%?#`, a dot segment,
or the name of another page under `account/reviews`), throw in the incumbent
and quarantine the stream on both sides before anything is written.

Each of these stalls the group without writing, so it needs a handback to pass:

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object or array review id. The incumbent binds the text node-postgres
  renders for it, which finds no review and writes nothing, or finds one and
  throws.
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

Marketplace's reveal command records none of these. The census before wiring
rebuilds into a target without review pages, so no review is found there: it
surfaces the stalls, not the throws, which the stored review pages' ids and
author roles answer directly.

## Evidence and cutover

`review-notice-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts, review pages and sources. It compares every outbox column except
the generated id (the three clock times are checked for agreement), the ledger
and quarantine through email and web notices, fallback names, encoded links,
held and unknown reviews, repeated reveals, filtered facts, handback in both
directions, recovery and rebuild over a sent notice, a tampered pending one and
another writer's row, the throws with their retries before and after the stored
role is repaired, the stalls with their handback, and a refused rebuild. The
cutover needs the runbook's readiness fingerprint and handback rehearsal like
any other group. The group is not required during bootstrap. Its rows are read
by the notification dispatcher, which is not part of this group.

Enabling the group needs the native target role to hold SELECT on
`marketplace_review_pages`, `marketplace_review_account_sources` and
`marketplace_review_order_sources`, SELECT, INSERT and UPDATE on
`notification_outbox` (the upsert reads the row it replaces) and USAGE on its
id sequence, as the parity test grants.
