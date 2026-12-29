# Fulfillment order source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`fulfillment-order-source-projection` (source Ordering, target Fulfillment,
subscription `fulfillment.order-source-projection` version 1, revision 1,
checkpoint `fulfillment-order-source-projection:ordering:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Fulfillment's worker-graph contract and `context.json`, and its
rules against the incumbent's text. This crate has no worker selection, grant,
readiness, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. Each fact runs the statements of the incumbent's
`buildFulfillmentOrderProjectionHandlers` over `fulfillment_order_sources` and
`fulfillment_order_source_lines`. Two of them then signal the order's shipment:

- `ordering.order.ready-for-fulfillment-recorded` creates it, as
  `createShipmentForReadyOrder` does: only when no stored event ever created a
  shipment for the order, and its row is ready. The shipment's id is a digest of
  the fact and the order.
- `ordering.order.cancelled` cancels every shipment the stored events created for
  the order, as `cancelShipmentForCancelledOrder` does. One that is being packed,
  shipped or grouped keeps a `cancellation-conflict-recorded` for its seller
  instead.

`src/shipment.rs` folds the shipment's stream and takes the `CancelShipment`
branch a signal reaches, `src/admission.rs` keeps an order group's hold on it and
`src/creation.rs` normalizes the new shipment. The payment fraud source runner
uses the same cancellation.

An append commits with the fact's ledger row, the orders of its page and the
checkpoint. Its ledger row records no output position, because the incumbent
registers a projection and not a reaction. The commit wake is sent only when the
host names Fulfillment, which the wake registry does not today.

## Grants

- Ordering source: SELECT on the event store and its position sequence.
- Fulfillment target: SELECT, INSERT and UPDATE on `fulfillment_order_sources`;
  SELECT, INSERT, UPDATE and DELETE on `fulfillment_order_source_lines`; SELECT and
  INSERT on `event_store_events`, which is also searched for the order's shipments;
  SELECT, INSERT and UPDATE on `event_store_streams`; USAGE on
  `event_store_events_global_position_seq`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation, revision and marker tables.

## Differences from the incumbent

Each of these stalls the group at its fact, so it needs a handback to pass:

- a payload that is not an object, which the incumbent's page read refuses itself
- an array or object where the incumbent binds or renders a scalar
- a time outside the ISO forms `toISOString` writes, where the incumbent gives it
  to `Date.parse` to create or cancel a shipment. A date without a time is one. So
  is a line's `packingConfirmedAt` in the shipment's own history, which a
  cancellation reads.

Ordering and Fulfillment write none of these.

One race ends better here. When another command moves the shipment's stream between
the read and the append, the incumbent quarantines the fact on the version conflict.
This runner rolls the page back and decides the fact again in the same pass.

Two behaviors are the same on both sides and matter to an operator:

- A shipment reserved for an order group makes its order's cancellation wait. The
  group retries that fact, and every later one waits, until the reservation ends.
  The order's other shipments wait with it.
- Both signals find the order's shipments in Fulfillment's stored events and never
  read its shipment pages, so it does not matter whether those lag, rebuild or are
  empty.

## Replay

The group's reset is replay-only, as `context.json` declares. A replay re-applies
every order fact over the kept rows. A shipment that is there, cancelled or already
in conflict is left alone. A replay creates none for an order that has one, also
while the shipment pages are empty after a database crash.

**A replay can cancel a shipment.** A cancellation that was applied by an earlier
release, which looked for one shipment by its page, now reaches every shipment of
its order: an untouched one is cancelled, and one in progress keeps a conflict. The
incumbent does the same. Confirm that the group's generation is `active` before
cutover, because a missing row starts a replay.

## Evidence and cutover

`fulfillment-source-native-runners-parity.db.test.ts` runs both source runners, by
the payment fraud crate's example binary, against the incumbent's own subscriptions
on separate schemas of one disposable database. It compares every column of the
order, line and hold rows, the appended events with their minted line ids checked
for shape, stream heads, ledger, quarantine and the row count of every table
through:

- orders through each step, repeated and out of order
- shipments cancelled, in conflict, already cancelled, or held by an order group,
  alone and as one of several of their order
- handback in both directions with increasing fencing tokens
- a lost marker and an operator's rebuild
- unlogged tables emptied as a database crash empties them, with an older shipment
  under another id, two ready facts in one page and a cancelled shipment, and a
  cancellation and a warning that arrive before the pages are back
- a shipment that moves under its cancellation, and a failure after the append
- the stalls above, and each refusal with its retry
- 200 generated histories, 100 later cancellations and warnings, and 200 more
  histories with one member of one fact damaged, where a group stalls 28 times
- a replay of all of it with blocked streams

It also shows that the incumbent sends no commit wake for Fulfillment.

The group is `requiredDuringBootstrap`, so the deploy bootstrap's TypeScript drain
still writes it under the group lease.

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of stored order facts and shipment events for the stalling shapes above, and
a check that no stream is blocked.
