# Pricing inventory input projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-inventory-input-projection` (source Inventory, target Pricing,
subscription `pricing.inventory-input-projection` version 3, revision 1,
checkpoint `pricing-inventory-input-projection:inventory:v3`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Pricing's worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statements against the
incumbent's handler text. This crate has no worker selection, grant,
readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Pricing composes three handler sets on this one subscription,
and each Inventory fact becomes their statements in the incumbent's order:

- `inventory.item.created` upserts the item's input row
  (`buildPricingInventoryInputProjectionHandlers`), then Economics records its
  acquisition lot under the event's account
  (`composePricingInventoryEconomicsProjectionHandlers`).
- `inventory.item.adjusted` updates the row's quantity, then a positive
  adjustment records a lot under the account the item's input row binds.
- The hold events upsert, touch or end the hold's input row.
- `inventory.external-channel-sale.recorded` and
  `inventory.item.offline-sale-recorded` record an own-sale observation
  (`buildPricingOwnSaleObservationProjectionHandlers`), joined to the item's
  catalog item and product when Pricing has its input row. The offline sale's
  seller is the stored `event.audit.forAccountId`, which the runner reads on
  the source session (`Handler::source_audit`).

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, and a number or boolean as its `JSON.stringify` text.

Economics' contract checks are followed in order after the input row:
identities must be non-empty and already trimmed (JavaScript's `trim`), a
created quantity a positive safe integer, an adjustment a safe integer, and an
`acquisitionOccurrence` either absent, `{kind: "unknown"}` or
`{kind: "occurred", occurredAt, source}` with an RFC 3339 time no later than
the command's own `occurredAt` and a known source. A lot write throws unless
it binds exactly one account and persists (an earlier lot for the same stream
version from another event withholds it). The external sale's
`data.saleKey.providerKey` and `data.result.appliedQuantity` throw when the
parent is null or missing. A throw quarantines the stream on both sides and
rolls the fact back, input row included, as do PostgreSQL's rejections (a
table check, a fractional quantity). The plan is `plan` in `src/lib.rs`; the
statements run in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows; each lot matches its stored source
event and persists again, so the rows converge.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group at that statement
  rather than send a different text: node-postgres sends a PostgreSQL array
  literal, or the object's `JSON.stringify` text in its jsonb key order.
  Inventory writes none.
- `Date.parse` in V8 accepts a day past the month's end (the 30th of
  February) and exactly `24:00:00` with an all-zero fraction, rolling them
  into the next month or day. Any other hour 24 is `NaN` in V8. The
  occurrence comparison then uses the rolled time. This port refuses to
  guess and stalls the group on such a time; Inventory's commands write
  neither. Out-of-range fields `Date.parse` refuses throw on both sides.
- An offline sale reads its stored audit with one extra source query. A
  failed read stalls the pass rather than quarantine the stream.

## Evidence and cutover

`pricing-inventory-input-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Inventory facts. It compares all four tables (amounts
and times as the server renders them), the checkpoint, the ledger and
quarantine through:

- costs PostgreSQL rounds, occurred and unknown occurrences with offsets and
  fractions, positive, negative and whole-float adjustments
- hold placement, conversion, extension, release, expiry and a release before
  its placement
- external sales with and without Pricing's item row, and an offline sale
  under a different audit account
- handback in both directions, replay in place and operator rebuild
- Economics' throws (zero quantity, no account binding, a later occurrence, a
  conflicting lot, a null sale key, a blank audit account) and PostgreSQL's
  rejections (an offline channel and a hold quantity the tables refuse), with
  a deferred fact and retries
- a replay that stops on blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.