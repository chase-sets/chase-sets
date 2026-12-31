# Notifications source facts projection runner

A native Rust port of Notifications' source facts projection
(`notifications-source-facts-outbox-projection`), which tells buyers, sellers
and operators about other contexts' facts. Its eight subscriptions run under the
group lease
`projection-group:notifications.notifications-source-facts-outbox-projection`,
in the manifest's order:

1. Ordering (order 20): an order created or cancelled
2. Fulfillment (30): a shipment dispatched or delivered
3. Inventory (40): a hold consumed by a sale, a restock decision waiting
4. Settlement (50): a payout account that became restricted
5. Marketplace (60): listing availability restored on schedule
6. Customer Feedback (70): attention, follow-up and digest requests
7. Platform Operations (80): the eleven facts of a support case
8. Pricing (90): the daily repricing digest

A member with a blocked stream stops the members after it, as the incumbent's
group does.

The worker's native host runs it as group `notice-facts` when
`WORKER_NATIVE_PROJECTION_GROUPS` lists it, as staging's does. Elsewhere the
TypeScript incumbent keeps running. The pass, its recovery and the operator's
blocked-stream retry go through the shared projection runner. The tests pin the
mappers, the intents, the handler registration, the case directory, the link
builder and parser, the display reference, the translator, the outbox enqueue,
the worker graph and `context.json`, compare the copy with the English locale,
and check each linked page against its owner's routes. A TypeScript change fails
here until it is mirrored.

## What it writes

Each fact becomes upserts into `notification_outbox`, one per channel of each of
its messages, whose delivery id names the message's idempotency key. A web
notification goes to an account, or to a user for the operators' feedback
queue. Orders, shipments and payout restrictions are also emailed where the fact
carries an address.

A support case's opening also stores its parties in
`notification_support_cases`. The case's later facts carry only its id, so each
reads the stored parties, in the same transaction, to find whom to tell. One
whose case is not stored tells nobody. A resolution names its own parties.

A replayed or repeated fact upserts the same rows: a sent notification keeps its
message, channel payload and schedule; others take the replayed message, the
earlier schedule and the larger attempt limit. `context.json` declares the group
`append-only-no-reset` at revision 1, so recovery replays all eight
subscriptions over both tables and truncates nothing.

A replay only finds a sent notification's row while the row exists. The outbox
retention sweep deletes `sent` and `failed` rows 30 days after their last
update, so a recovery or rebuild that reaches an older fact inserts a new pending
row, as the incumbent does. The dispatcher does not send it: a delivery created
30 days or more after its `source_occurred_at` is marked `failed` when it is
claimed. This runner writes both columns, so the rule covers its rows. A blocked
stream must be retried, or a stalled group handed back, within those 30 days if
its notifications should still go out; see
`docs/architecture/postgres-retention-sweeps.md`.

A case's notifications depend on the stored parties at the time the fact is
applied. A later opening of the same case replaces them, and a rebuild rewrites a
pending notification from the parties as they are then, as the incumbent does.

## Differences from the incumbent

A handler that throws quarantines the stream on both sides: an id a page link
cannot carry, a feedback link that is not the queue's own, an absent object or
list the mapper reads, an address or reason that is not a text, a digest time
that is absent or not a date, and an opened case whose parties the table refuses.

Each of these stalls the group without writing, so it needs a handback to pass;
the incumbent applies the fact. A stall leaves one `transient` ledger row for
it, and the members after it wait too:

- A payload that is not an object. The incumbent's page read refuses it too.
- A list or an object where a message renders a text, such as a total, a
  tracking number or a digest count.
- A line quantity that is neither a number nor absent, and digest items that are
  not a list.
- A feedback link that holds a percent escape or is longer than 8000 characters.
- A digest time in a form the port does not evaluate, such as `Dec 1, 2026` or a
  date without a time.

No command of the eight contexts records one of these; the census before wiring
should confirm it. A native replay or rebuild over history that holds a stalled
fact stops at it again and needs the same handback.

## Evidence and cutover

`notification-source-facts-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's group runner on separate schemas of one disposable
database. It compares every outbox column except the generated id (the clock's
times are checked for agreement), the stored cases, the eight checkpoints, the
ledger and the quarantine through:

- every branch of each mapper, over the values its members can hold
- handback in both directions
- a lost marker and an operator rebuild over a sent notification, altered ones,
  a deleted case and another writer's row
- twelve of the stalls above, each with its handback
- throws in six members, last to first, each of which stops the members after it
- the operator's retries, one still blocked and one that applies
- a recovery that blocked streams keep from finishing

The deploy's bootstrap still applies this group in TypeScript, under the same
lease (`requiredDuringBootstrap`).

The cutover needs the census above, and the runbook's readiness fingerprint and
handback rehearsal like any other group. The native target role needs SELECT,
INSERT and UPDATE on `notification_outbox` and `notification_support_cases` and
USAGE on the outbox's id sequence, as the parity test grants. It reads eight
sources, so one pass holds ten database sessions at once.
