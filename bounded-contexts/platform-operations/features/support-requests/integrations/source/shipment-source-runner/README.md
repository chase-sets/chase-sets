# Support shipment source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`support-shipment-source-projection` (source Fulfillment, target Platform
Operations, subscription `support.shipment-source-projection` version 2, revision
1, checkpoint `support-shipment-source-projection:fulfillment:v2`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Platform Operations' worker-graph contract and `context.json`, and
its rules against the incumbent's text. This crate has no worker selection, grant,
readiness, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. Each fact does what the incumbent's
`buildSupportShipmentSourceProjectionHandlers` does:

- The five `fulfillment.shipment.*` facts run one statement each over
  `support_shipment_sources`.
- `return-shipment.facility-intake-completed.v1` records a `facility-intake`
  effect on the support case it names.
- `return-shipment.carrier-accepted.v1` and `return-shipment.delivered.v1` first
  read the case's page. They record their effect only when the page's remedy waits
  for that milestone. A page that is not there or has no trigger for the remedy
  decides nothing: the case's own stream does, so a page that is behind loses no
  milestone. Nothing waits: Fulfillment makes a return from the authorized remedy,
  so a case without it will not get it later.

Recording an effect is the domain's `RecordSupportRemedyEffect` command. The
runner reads the case's stream, folds it and decides what the command decides
(`src/case.rs`). It appends the effect and, when the remedy then allows it,
`refund-released.v1` and `remedy-completed.v1`. **A release can make
Payments refund the buyer**, so this group can move money, exactly as the incumbent
does.
The remedy, approval and resolution rules are the support request page runner's
own.

An append commits with the fact's ledger row, the shipments of its page and the
checkpoint. It sends the commit wake for Platform Operations when the host names
that context, although the streams start with `support.`.

## Grants

- Fulfillment source: SELECT on the event store and its position sequence.
- Platform Operations target: SELECT on `support_request_pages`; SELECT, INSERT and
  UPDATE on `support_shipment_sources`; SELECT and INSERT on `event_store_events`;
  SELECT, INSERT and UPDATE on `event_store_streams`; USAGE on
  `event_store_events_global_position_seq`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation and marker tables.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to pass:

- a payload that is not an object, which the incumbent's page read refuses itself
- an array or object where the incumbent binds or renders a scalar
- an effect's time outside the ISO forms `toISOString` writes, which the incumbent
  gives to `Date.parse`
- a remedy id that is not text on an effect the case has not recorded, and a case
  opened under an id that is not text
- a case whose stored remedy facts the page runner's rules refuse to sort,
  count or date, as its README lists

Fulfillment and the support commands write none of these.

When another command moves the case's stream between the read and the append, the
page rolls back and the same pass decides the fact again.

## Replay

The group's reset is replay-only, as `context.json` declares. A replay re-applies
every shipment fact over the kept rows and offers every effect to its case again. A
case that holds an effect's idempotency key appends nothing, so a refund is not
released twice.

A milestone that was skipped is decided again from the page, or the case, as it is then. If a
remedy that waits for that milestone was authorized after it, a replay records the
effect and can release the refund. The incumbent does the same. Confirm that the
group's generation is `active` before cutover, because a missing row starts a
replay.

## Evidence and cutover

`support-shipment-source-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription on separate schemas of one disposable
database. It compares every column of the shipments, the appended events, stream
heads, commit wakes, ledger, quarantine and the row count of every table through:

- shipments through each step, out of order and repeated
- effects that release a refund, complete a remedy, wait for coverage, are kept for
  a remedy to come, are repeated or are not awaited
- handback in both directions with increasing fencing tokens
- a lost marker and an operator's rebuild, which append nothing again
- a stream that moves under the command, and a failure after the append
- the stalls above, and each refusal with its retry
- 150 generated cases, and 150 more with one member of one event damaged; 74 of
  the 300 release a refund and one stalls

A carrier or delivery milestone reads the page as it is when the fact is applied, and
the case itself where the page has no trigger for the remedy. The group is `requiredDuringBootstrap`, so
the deploy bootstrap's TypeScript drain still writes it under the group lease.

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of stored return shipment facts and case events for the stalling shapes
above, and a check that no stream is blocked.
