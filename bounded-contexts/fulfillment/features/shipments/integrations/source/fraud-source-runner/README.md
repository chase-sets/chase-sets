# Fulfillment payment fraud source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`fulfillment-payment-fraud-source-projection` (source Payments, target Fulfillment,
subscription `fulfillment.payment-fraud-source-projection` version 1, revision 1,
checkpoint `fulfillment-payment-fraud-source-projection:payments:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Fulfillment's worker-graph contract and `context.json`, and its
rules against the incumbent's text. This crate has no worker selection, grant,
readiness, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. Each fact does what the incumbent's
`buildFulfillmentOrderProjectionHandlers` does:

- `payments.payment-fraud-review-opened` and `payments.payment-fraud-review-closed`
  run one statement each over `fulfillment_payment_fraud_review_holds`, which keeps
  an order's shipment from leaving while its payment is reviewed.
- `payments.payment-fraud-warning-received` cancels every shipment of each order it
  names, in turn. A shipment that is being packed, shipped or grouped keeps a
  `cancellation-conflict-recorded` for its seller instead.

The cancellation is the order source runner's, which its README describes. All the
orders of one warning commit together: if one throws, none is cancelled and the
payment's stream is quarantined.

## Grants

- Payments source: SELECT on the event store and its position sequence.
- Fulfillment target: SELECT, INSERT and UPDATE on
  `fulfillment_payment_fraud_review_holds`; SELECT and INSERT on
  `event_store_events`, which is also searched for an order's shipments; SELECT,
  INSERT and UPDATE on `event_store_streams`; USAGE on
  `event_store_events_global_position_seq`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation, revision and marker tables.

## Differences from the incumbent

Each of these stalls the group at its fact, so it needs a handback to pass:

- a payload that is not an object, which the incumbent's page read refuses itself
- an array or object where the incumbent binds or renders a scalar
- a warning's time, or a line's `packingConfirmedAt` in the shipment's history,
  outside the ISO forms `toISOString` writes, when the warning cancels a shipment

Payments and Fulfillment write none of these. When another command moves a shipment
under its cancellation, this runner decides the warning again where the incumbent
quarantines it. Two behaviors are the same on both sides:

- A warning finds an order's shipments in Fulfillment's stored events and never
  reads its shipment pages.
- A warning does not wait for an order group's reservation. The reserved shipment
  keeps a conflict.

## Replay

The group's reset is replay-only, as `context.json` declares. A replay re-applies
every review over the kept holds, each guarded by its payment's stream version, and
offers every warning to its shipments again.

**A replay can cancel a shipment.** A warning that was applied by an earlier
release, which looked for one shipment by its page, now reaches every shipment of
its orders, and an untouched one is cancelled. The incumbent does the same. Confirm
that the group's generation is `active` before cutover, because a missing row
starts a replay.

## Evidence and cutover

`fulfillment-source-native-runners-parity.db.test.ts` proves this runner and the
order source runner together, through this crate's example binary. The order source
runner's README lists what it covers.

The group is `requiredDuringBootstrap`, so the deploy bootstrap's TypeScript drain
still writes it under the group lease.

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of stored payment fraud facts and shipment events for the stalling shapes
above, and a check that no stream is blocked.
