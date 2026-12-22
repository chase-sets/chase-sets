# Marketplace review source projection runner

The opt-in `native-postgres` feature runs one leased pass, the leased
replay-only recovery and the operator's blocked-stream retry of each of the
three Marketplace review source groups (target Marketplace, revision 1):

| Group | Source | Subscription version | Checkpoint |
| --- | --- | --- | --- |
| `marketplace-review-order-source-projection` | Ordering | 1 | `...:ordering:v1` |
| `marketplace-review-shipment-source-projection` | Fulfillment | 1 | `...:fulfillment:v1` |
| `marketplace-review-support-source-projection` | Platform Operations | 2 | `...:platform-operations:v2` |

`Group` selects one. This crate has no worker selection, grant, readiness,
wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statement of the incumbent
`buildReview*SourceProjectionHandlers`, with the values node-postgres binds,
then `syncReviewEligibilityForOrder` where the incumbent calls it:

- Order creation (at the recorded time), cancellation, support opening,
  cancellation and resolution sync the order at the fact's time.
- A delivery syncs the order of the shipment stored as delivered, as
  `recordDeliveredShipmentReviewEligibility` does, at the delivery time.
- A remedy authorization is normalized as
  `normalizeSupportRequestRemedyAuthorizedV1` does, stored, then syncs the
  request's order at the remedy time.
- Pending payment, readiness, dispatch, return and exceptions update their
  source row only.

The sync reads the order, its earliest delivery and its support requests with
their remedies, decides each direction as
`decideDirectionalReviewDisposition` does (`eligibility::decide`), then
either deletes the direction's page or moves its clock as
`transitionReviewClock` does (`eligibility::transition`: the 60-day window,
the 14-day resume minimum and hold cycles) and upserts it. A direction's
first allowed grant enqueues the review opportunity notification: the
subject's display name from `marketplace_review_account_sources`, the
buyer's stored email for a buyer, and one `notification_outbox` row per
channel with the incumbent's message, delivery ids and display references
(`src/notify.rs`).

The order source and eligibility page writes fire the schema's
`review_opportunity_changed` trigger, which marks the order in
`marketplace_review_opportunity_work` with the writer's privileges. The
runner's role therefore needs `SELECT, INSERT, UPDATE` on that table, as the
incumbent's does; `TRIGGERED_TABLES` pins the trigger's table list.

A missing or null `resolution`, a `reviewDirections` that is neither an array
nor absent, a remedy the normalizer refuses, a remedy id or coverage id
without its prefix, and a blank time or PostgreSQL's `infinity` or
`-infinity` (which `Date.parse` reads as NaN) throw and quarantine the stream,
as do PostgreSQL's rejections. Any other time the evaluated subset does not
recognise, including other forms `Date.parse` reads as NaN (such as a 60th
second) and resumed deadlines past year 9999, stalls the pass as described
below rather than quarantining. The plan is `plan` in `src/lib.rs`, the decision and clock in
`src/eligibility.rs`, the time forms in the shared runner's `time` module and the writes in
`src/postgres.rs`.

The groups' resets are replay-only, as `context.json` declares. Every group
rewrites the shared eligibility pages, so a replay converges on what the
last applied fact computed, as the incumbent's replay does.

## Differences from the incumbent

These stall the group: the pass records the fact as transient and stops
before it, without applying or quarantining it, until it is fixed or the
incumbent applies it.

- A payload that is not an object, as the incumbent's page read refuses it
  itself.
- A member that is an array or object (which node-postgres sends as an array
  literal or JSON text), and an order id or time the sync uses that is not a
  string.
- A time the sync evaluates, or a stored time it reads back, outside the
  forms `time::parse` evaluates: an ISO or PostgreSQL `::text` date-time in
  years 1000 to 9999 with seconds and a `Z` or numeric offset. V8 accepts
  more (dates alone, local times, rolled-over days, `+0530` after `T`); this
  port refuses rather than guess `Date.parse`.
- A stored deadline the clock cannot read, or a paused remainder beyond
  2^53 milliseconds.

The stored times are read back as PostgreSQL renders them for the session,
so the native session needs the incumbent's `TimeZone` and the ISO
`DateStyle` (the server default). Another `DateStyle` stalls rather than
misreads. The outbox's `created_at`, `updated_at` and `next_attempt_at` come
from the host's clock, as the incumbent's `new Date()` does.

## Evidence and cutover

`review-source-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts, applying the three groups in the same order on each side.
It compares the five tables, the outbox (without its row id and clock
stamps), the opportunity work rows (without their clock stamp), the ledgers
and quarantine through grants with and without names and email, holds on one
or both directions and their release, a seller-responsible cancellation, a
remedy, a delivery that arrives before its order, an unrecognized
responsibility, an expired window, handback in both directions, replay in
place (including the support group's version 2 key), operator rebuild,
throws and rejections with their retries, a replay that stops on blocked
streams, and the stall on a time form outside the evaluated subset. It
passes on PostgreSQL 16 and 18.

A cutover needs the runbook's readiness fingerprint, a read-only census of
the stored Ordering, Fulfillment and Platform Operations facts and the
eligibility pages against the stall cases above (time forms, non-string ids
and times, nested members), the session `TimeZone` and `DateStyle` of the
native role, the opportunity work grant, and handback rehearsal like any
other group. The three groups share the eligibility pages and the outbox, so
they should move together.