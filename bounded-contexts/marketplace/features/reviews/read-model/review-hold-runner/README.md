# Marketplace review hold projection runner

A native Rust port of Marketplace's review hold projection
(`marketplace.marketplace-review-hold-projection`). Each stored review hold
transition (placed, extended, reduced, released or terminal-recorded) becomes
the writes of `buildReviewHoldProjectionHandlers`: the version-guarded upsert
of the order's `marketplace_review_hold_pages` row, then, only if that upsert
stored, the `held` flags of the order's reviews, then `refreshReviewSummary`
for each distinct subject those reviews name. The worker's native host runs it
as group `review-hold` when `WORKER_NATIVE_PROJECTION_GROUPS` lists it;
nothing does by default, so the TypeScript incumbent keeps running.

The pass, its reset-and-replay recovery and the operator's blocked-stream
retry go through the shared projection runner with the incumbent's
subscription, checkpoint key, lease, batch size and timeouts. The tests pin
the three statements against `hold-projection.ts` and `projection.ts`, the
event types and `context.json`, so a TypeScript change fails here until it
is mirrored.

## What it writes

Every value is bound as node-postgres binds it: undefined and null as SQL
NULL, strings as themselves, numbers and booleans as JavaScript renders them,
and arrays as node-postgres's array literal with backslashes and double quotes
escaped. The page version is the fact's global position. A stored
`holdStartedAt: null` releases the hold at `lifecycleAt`; a missing
`holdStartedAt` neither holds nor releases, as in the incumbent. Summaries
are refreshed once per distinct subject in the order the review update returns
them, stamped with the transition's `lifecycleAt`.

The group owns only `marketplace_review_hold_pages`, which recovery
truncates before replay. The review pages and review summaries are shared with
the review projection; replay recomputes their held flags and summaries from
the current review rows, as the incumbent does.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; every value is planned before any statement runs:

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object bound as a value or held in an array: node-postgres sends its
  `JSON.stringify` text in the member order its jsonb payload parsed to,
  which this port does not reproduce.

Marketplace's review hold decisions record neither. The census before wiring
should look for them. A native replay over history that holds a stalled fact
stops at it again and needs the same handback.

## Evidence and cutover

`review-hold-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts and seeded review pages. It compares the hold pages, the review
pages' held flags, the review summaries, the opportunity work the trigger
marks, the ledger and quarantine through
every transition type, a release by stored null against a missing start time,
filtered facts, handback in both directions, reset
and replay, and an operator rebuild. The cutover needs the runbook's readiness
fingerprint and handback rehearsal like any other group. The group is not
required during bootstrap. The upsert's version guard is pinned with its
statement but not exercised: no fixture replays a fact older than the stored
one.

The group also writes the review pages and summaries that
`marketplace-review-projection` owns and truncates, as the incumbent does, so
the two groups' handbacks and rebuilds are coordinated at cutover.

Enabling the group needs the native target role to hold SELECT, INSERT,
UPDATE and TRUNCATE on `marketplace_review_hold_pages`, SELECT and UPDATE on
`marketplace_review_pages` and SELECT, INSERT and UPDATE on
`marketplace_review_summary_pages`, and SELECT, INSERT and UPDATE on
`marketplace_review_opportunity_work`, which the opportunity trigger on the
hold and review pages writes in the same transaction, as the parity test
grants.
