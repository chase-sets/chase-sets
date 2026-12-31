# Platform Operations hold collision reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`support-inventory-hold-collision` group (source Inventory, target Platform
Operations, revision 1) on the shared runner's `run_fenced`, `recover_fenced` and
`retry_fenced`. It has one subscription, `inventory.reservation.released`, with
checkpoint `support-inventory-hold-collision:inventory:v1` and lease
`projection-group:platform-operations.support-inventory-hold-collision`. The
native host registers the group as `collision-case`, off unless a worker selects
it. This crate has no grant, readiness, session or serving change.

Inventory releases an order's reservation with the reason `hold-collision` when a
seller honored an offline sale of the same stock. For each such release this
reaction dispatches the three commands of
`openAutomatedSellerCannotFulfillRequest` on one support request:

- open a `seller-cannot-fulfill` request, with the order's lines and the review
  time the support deadlines in force give
- submit the seller's attestation as its evidence
- resolve it by cancelling the order

The request's id is a hash of the reservation, so a repeated release finds it. Each
command reads the request's stream, folds it and decides what the incumbent's
`decideSupportRequest` decides, and the shared runner appends that with the fact's
ledger row and checkpoint. Each append sends the commit wake for Platform
Operations when the host names that context, although its streams start with
`support.`.

A release whose order has no row in `support_order_sources` yet waits for it for up
to 15 minutes from when Inventory recorded the release, and the group's later
releases wait behind it. Each pass rolls the release back and asks again, so a
restart does not begin the 15 minutes anew. After them the release is quarantined.
The order is first looked for by its id as recorded. A release whose order id has
spaces around it therefore waits the 15 minutes out, and is then taken up without them.

## Grants

- Inventory source: SELECT on the event store and its position sequence.
- Platform Operations target: SELECT on `support_order_sources`,
  `support_shipment_sources`, `support_order_affected_line_amounts` and
  `platform_policy_documents`; SELECT and INSERT on `event_store_events`; SELECT,
  INSERT and UPDATE on `event_store_streams`; USAGE on
  `event_store_events_global_position_seq`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation and marker tables.

## Differences from the incumbent

- The support deadlines are read for every release. The incumbent caches them for
  up to a second, so it can use the document that was in force just before.
- Deadline hours stored as text or as a list, and a window bound outside the years
  100 to 9999, stall the group. The incumbent coerces the first with `Number`.
- A release time outside the ISO forms, or one that is not text, stalls the group,
  and so do a reservation or hold id that is not text and a line quantity given as
  text. The incumbent coerces these.
- A request event in a shape no command writes stalls the group.
- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- When another command moves the request's stream between the read and the append,
  the page rolls back and the same pass decides the release again.

## Replay

A replay dispatches every past release again. A request that still holds what its
release decided appends nothing. A request that has closed refuses its release:
the incumbent's resolve command throws on a closed request, and requests close by
themselves seven days after their resolution. So a replay quarantines the stream of
every release whose request has closed, and the rebuild cannot complete while they
are blocked. The incumbent does the same
([#13370 Let a hold-collision replay pass over support requests that have already closed](https://github.com/chase-sets/chase-sets/issues/13370)).
Confirm that the group's generation is
`active` before cutover, because a missing row starts a replay.

## Evidence and cutover

`support-hold-collision-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription on separate schemas of one disposable
database. It compares the appended events, stream heads, commit wakes, ledger,
quarantine and the row count of every table through:

- a new request with its shipments, return context and lines, other release
  reasons, and repeated releases
- deadlines that are drafts, have ended, are to come, are in force, are refused and
  are corrected
- handback in both directions with increasing fencing tokens
- requests that hold only some of their events, a stream that moves under the
  commands, and a failure after the appends
- every refusal the commands make, with retries before and after the order arrives
- a release that waits for its order until that arrives or the 15 minutes are over
- a lost marker, an operator's rebuild, and a replay over a closed request

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of stored releases and request events for the stalling shapes above, and a
check that no stream is blocked.
