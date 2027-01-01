# Delivery of an import's draft listings

The opt-in `native-postgres` feature delivers one message of
`inventory_import_draft_listing_outbox`: the draft listing of a row an import
committed, for Marketplace to create. It is
`processNextInventoryDraftListingDelivery`, with which every pass of the lanes
`inventory.import-batch-jobs.lane-<n>` begins. The native host runs it with that lane,
when `WORKER_NATIVE_JOBS` lists `job:inventory.import-batch-jobs.lane-1`.

A delivery claims the oldest message that is due, for a minute, and commits. It
reads what Inventory recorded of the message's item, hands both to the caller's
`accept`, and records the receipt or the refusal. No transaction of Inventory's is
open while Marketplace has the message.

What Inventory recorded is the fold of the item's whole stream: what the item is,
its card, where it is kept, its cost, its quantity with every adjustment, and the
version of its last event. An item of another account has none, and neither has one
whose stream has a gap, does not begin with the item's creation, or has an event
the incumbent does not know.

The answer is recorded only while the claim's token is still the message's. A
delivery whose claim ran out, and whose message another one took, records
nothing and counts as neither accepted nor refused. A message can therefore
reach Marketplace twice, and `accept` must be safe to repeat.

A refusal is kept as `<error code>:<diagnostic>`. A message refused as
`inventory-draft-conflict` has failed for good. Any other is due again after a
second, then after twice as long each time, up to an hour. The eighth delivery is
the last of a message Marketplace read and will not list (`listing-rejected`). Where
Marketplace could not be reached or was not ready, it is the 84th, after about three days.
A product without a shipping measure (`shipping-measure-pending`) can get one much later, so
its waits grow up to a day and the 100th delivery is the last, after about three months.
Marketplace creates one draft for a message however often it gets it.

`Delivered::logged` is the line the incumbent's worker logs of a refusal: the
message's id, how often it was delivered and the fixed code. The message itself
is a seller's data and is in no log, count or error.

## Differences from the incumbent

- The item's stream is read before Marketplace is asked, for every message. The
  incumbent reads it only once Marketplace is about to create a draft. A stream
  that cannot be read refuses the messages the incumbent would refuse, and no
  others. An event recorded between the two reads is in the incumbent's quantity
  and version and not in this one's. Marketplace adds it from the event itself.
- A pass that has lost its lease does not hand its message to Marketplace, and
  Marketplace's transaction does not commit without the lease either. The claim
  is left to run out and the message is delivered again. Once Marketplace has
  answered, the answer is recorded with or without the lease.
- Where the end of a transaction on Inventory's own database is not confirmed,
  the pass ends and leaves the claim to run out, as if the worker had died.
- A pass that ends in this way does not count as completed in
  `platform_scheduled_runners`.

## Evidence and grants

`inventory-draft-listing-delivery-native-runner-parity.db.test.ts`, in the
platform worker's tests, runs the example binary against the incumbent's own
lane, with Marketplace's real consumer on both sides, on separate schemas of one
disposable database. It compares the outbox, the receipts, the stored events and
stream heads, Marketplace's stock, the row count of every table and the lines
logged. It covers replays, conflicts, retries up to the last, a worker that ends
between Marketplace's commit and Inventory's, claims that ran out, both lanes at
once, a lost lease, a lock held longer than five seconds, and either runtime
taking over what the other left.

The role on Inventory's database needs SELECT and UPDATE on
`inventory_import_draft_listing_outbox` and SELECT on `event_store_events`. The
control role needs SELECT, INSERT and UPDATE on `platform_scheduled_runners`
beside the lease grants every group needs. The roles on the other databases are
listed in the README of Marketplace's `inventory-draft-consumer-runner`.
