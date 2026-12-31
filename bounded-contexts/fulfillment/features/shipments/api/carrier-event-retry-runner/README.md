# Fulfillment carrier event retry

The opt-in `native-postgres` feature runs one leased pass of
`fulfillment.carrier-event-retry`, on the shared runner's `postgres::steps`. It tries
the stored tracking and refund events again that found no shipment or return when they
came, and finishes those whose request stopped halfway. It reads stored events only and
never asks a carrier.

This crate selects nothing. A worker hands the job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A pass takes the lease `job:fulfillment.carrier-event-retry` and claims the job's row in
`platform_scheduled_runners`, as the worker's own runner does, so while both workers know
the job only one of them runs it in each interval of five minutes.

## What a pass does

It lists the events that are due, the longest past first and 100 at most
(`fulfillment_postage_provider_events`). An event is due 5, 15, 35 and 75 minutes after
it came and then at growing intervals, twelve times in about two and a half days. One
that came more than twice that long ago is not applied by itself. A pass begins no event
after 20 seconds.

Each event is claimed for 60 seconds first. The claim is a transaction of its own and
counts as a try whatever comes after it. Then one transaction does the rest:

1. It finds what the event is about by the label's purchase or void or by the shipment's
   page, with the incumbent's own statement.
2. A shipment decides from its own stream, never from its page
   (`postage-operation-runner`, `shipment::carrier`). A shipment that does not have the
   event's label leaves the event for its next try. A refund of a matched void ends that
   void in the same transaction.
3. A tracking event without a shipment is offered to the returns
   (`return-label-runner`, `scan`), which keep a receipt of their own in
   `fulfillment_return_shipment_provider_events`.
4. The event's row says how it ended, under the claim this pass holds. If another worker
   has taken the event over by then, all of it rolls back.

An event that names more than one subject, that contradicts a refund that is already
final, or whose shipment belongs to somebody else is `quarantined`. The last one also
quarantines the shipment's tenant binding.

What an event does is tried three times in all when the database refused it, or when a
stream or a void moved meanwhile, and not again once the pass has run for 35 seconds.

## What needs attention

The pass names an event in its result, and goes on and is complete, with one of these
codes. On the event's last try `given-up-` stands before it.

- `event-unreadable`: its stored members are missing or are no text, or it is no event a
  return can take.
- `history-unreadable`: the shipment's or the return's stream has a gap or an event that
  cannot be read.
- `record-unreadable`: a stored row has a value of another kind than its column says.
- `shipment-refuses-event`: the shipment's state does not allow it.
- `shipment-held-by-its-order-group`: the shipment's group of orders decides first.
- `return-refuses-event`: the return's state does not allow it.
- `not-stored`: the database did not take it.
- `given-up-no-subject-found`: the last try found no shipment and no return.

## Differences from the incumbent

- What an event does, and that it is done, is one transaction. The incumbent stores the
  void, the shipment's events, the return's receipt and the event's own row one after the
  other. So a try that fails leaves nothing but its claim, and no reserved receipt of a
  return either.
- A void that moved while the event was applied is read again, where the incumbent
  quarantines the event.
- An event whose claim has lapsed and was taken over changes nothing.
- A failure has a code in place of the error's name.
- A pass that loses the database or its lease ends there.

## Grants

- Fulfillment: SELECT and UPDATE on `fulfillment_postage_provider_events`,
  `fulfillment_shipment_tenant_resolutions` and `fulfillment_postage_label_operations`;
  SELECT, INSERT and UPDATE on `fulfillment_return_shipment_provider_events`; SELECT on
  `fulfillment_shipment_pages`,
  `fulfillment_channel_fulfillment_record_tenant_resolutions` and
  `fulfillment_return_shipment_operator_pages`; SELECT and INSERT on
  `event_store_events`; USAGE on `event_store_events_global_position_seq`; SELECT, INSERT
  and UPDATE on `event_store_streams`.
- Control plane: SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the
  lease grants every group needs.

## Evidence

`carrier-event-retry-native-runner-parity.db.test.ts` runs the example binary and the
worker's own job on separate schemas of one disposable database, and compares the stored
events, the events' rows, the voids, the tenant bindings and the returns' receipts. It
covers each kind of scan and refund, repeated events and events out of order, unknown
shipments, when an event is due, events that fail or contradict the records,
returns, a void that moves meanwhile, a lost claim, a lost lease, a second worker, a
stopped process and a pass that runs out of time. `src/tests/text.rs` pins the
incumbent's text.
