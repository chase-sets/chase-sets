# Fulfillment order group admission runner

The opt-in `native-postgres` feature runs one leased pass of
`fulfillment-order-group-admission-subscription` (source Ordering, target
Fulfillment, subscription `fulfillment.order-group-admission-subscription` version
1, revision 1, checkpoint
`fulfillment-order-group-admission-subscription:ordering:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Fulfillment's worker-graph contract and `context.json`, and its
rules against the incumbent's text. This crate has no worker selection, grant,
readiness, session or serving change.

An order group asks the shipment of its anchor order to join it. The runner keeps
that shipment's side, as `buildShipmentGroupAdmissionSourceHandlers` does. It owns
no table and only appends to the anchor's shipment stream:

- `admission-requested` reserves the shipment, or records why it cannot.
- `formed` commits the reservation, `admission-aborted` releases it and `dissolved`
  releases the committed one.
- `member-removed` checks the group's facts and writes nothing.
- A `dissolved` whose anchor order left the group then cancels that shipment.

Every fact after the request reads the anchor order's stream up to itself, finds
the one request it settles and decides each command from there. A receipt an
earlier pass never wrote is written then, and one that is there is not repeated.

`src/lib.rs` checks a fact and plans its commands, and `src/decide.rs` decides each
on the shipment. The shipment's fold, its receipts and its cancellation are the
order source runner's.

Each append is one event that names its fact as `metadata.causationId`, and the
cancellation names none. All commit with the fact's ledger row and the checkpoint.
The ledger row records no output position, because the incumbent registers a
projection and not a reaction. The commit wakes are sent only when the host names
Fulfillment, which the wake registry does not today.

## Grants

- Ordering source: SELECT on the event store and its position sequence.
- Fulfillment target: SELECT and INSERT on `event_store_events`; SELECT, INSERT and
  UPDATE on `event_store_streams`; USAGE on
  `event_store_events_global_position_seq`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation, revision and marker tables.

## Differences from the incumbent

Each of these stalls the group at its fact, so it needs a handback to pass:

- a payload that is not an object, which the incumbent's page read refuses itself
- such a payload in an earlier event of the order's stream, where the incumbent
  quarantines the fact instead
- a value in the shipment's own history that the order source runner's fold does
  not evaluate: an array or object for a scalar, or a time outside the ISO forms
  `toISOString` writes

Ordering and Fulfillment write none of these.

Both write a fact's receipts in the transaction that records the fact, so a later
failure rolls all of them back. When the shipment moves in between, the incumbent
returns to its savepoint and decides again there. Here the whole fact rolls back
and is decided again.

## Order beside the order source projection

A reserved shipment makes its order's cancellation wait in
`fulfillment-order-source-projection`. That group waits on the same fact until this
one releases or commits the shipment, so neither may be left stopped alone. The
incumbent runs this group first. The two may run on different hosts, because each
decides from the shipment's stream.

## Replay

The group's reset is replay-only, as `context.json` declares. A replay meets the
receipts the shipment holds and repeats none. It writes one that is missing, so a
replay can reserve, commit or release a shipment, and cancel one whose order left a
dissolved group. The incumbent does the same. Confirm that the group's generation is
`active` before cutover, because a missing row starts a replay.

## Evidence and cutover

`fulfillment-group-admission-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's own subscription on separate schemas of one
disposable database. It compares every column of the appended events, with the
appender's clock set aside, and the stream heads, ledger, quarantine and row count
of every table through:

- each outcome of a request, repeated requests, and unrelated order facts between
- the receipts a lost pass never wrote, or wrote in part
- handback in both directions with increasing fencing tokens
- a lost marker and an operator's rebuild
- a shipment that moves under its request, and a failure after the appends
- each refusal, and a retry that resolves one
- 300 generated lineages over generated shipments, and 300 more with one member of
  one fact or receipt damaged. Half are met only at their last fact
- a replay of all of it with blocked streams

The group is `requiredDuringBootstrap`, so the deploy bootstrap's TypeScript drain
still writes it under the group lease.

No producer writes these facts today. Cutover still needs the runbook's readiness
fingerprint and handback rehearsal, a census of the stored facts and the shipments
they name, and a check that no stream is blocked.