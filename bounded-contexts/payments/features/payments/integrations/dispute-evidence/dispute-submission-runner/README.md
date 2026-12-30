# Payments dispute submission runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery step or
an operator's blocked-stream retry of the `payments-dispute-evidence-submission` reaction
(Payments into Payments, subscription `payments.dispute-evidence-submission` version 1,
revision 1, checkpoint `payments-dispute-evidence-submission:payments:v1`) on the shared
runner. The worker's host serves it as the group `dispute-submit`. Its settings are
checked against Payments' worker-graph contract and `context.json`, and its rules and
statements against the incumbent's text.

A payment that is disputed has its evidence sent to Stripe:

- The evidence is made of the disputed orders' shipments, the buyer's email and the
  dispute itself, as `assembleProcessorDisputeEvidence` makes it.
- Without a shipment that can be tracked nothing is sent, and the payment records that
  its evidence was unavailable.
- Evidence is sent once for each dispute, under one idempotency key. A dispute whose key
  is recorded is passed over.
- After a status 400 or 500 Stripe is asked how the dispute stands. Evidence it already
  has counts as sent, and a dispute that closed without any ends the work.
- Stripe takes evidence for good, so a later report of the same dispute sends nothing.

The provider operation, the idempotency key, the payment's event and the ledger row commit
together. The checkpoint is saved after them, in a transaction of its own. The first stays
open while Stripe is asked, at most 20 s for each dispute. One that a pass reaches with
less than 24 s left is left to the next, so a slow Stripe does not take a pass over its
60 s. The host gives the account; without one the group stalls.

## When Stripe does not confirm

A refusal, or a status 500, holds the payment's stream at once. After no answer, a
status 409 or 429, or a server error other than 500, the pass ends and the evidence is
sent again under the same key by the next one, for up to an hour after the dispute was
recorded. Later disputes wait during that time. After the hour only the payment's own
stream is held.

## Differences from the incumbent

- A held stream's poison event has a fixed text, not Stripe's status and code.
- Before it sends anything this runner reads the payment's history. The incumbent sends
  first. For a payment that was never created both hold the stream and keep nothing, but
  only the incumbent has sent its evidence by then. A history this port cannot read
  stalls the group with nothing sent.
- A redirect is not followed. It counts as no answer.
- A payment's stream that moves between the read and the append is tried again. The
  incumbent holds it.
- A stored value the port does not write as JavaScript does stalls the group: a payload
  that is not an object, a required member of the dispute that is missing or not text,
  an address or shipment lines in another shape, or a delivery time without a year of
  four digits. It needs a handback to pass.

## Replay

The group's reset is replay-only, as `context.json` declares. A replay finds the key of
evidence that was sent, and asks Stripe nothing about it. The rest it works out anew from
what is stored now, as the incumbent does:

- A dispute without tracking is passed over while it still has none, because the payment's
  history says so. If tracking has arrived since, its evidence is sent, once.
- A dispute that was held, or that closed without evidence, has no key. Its evidence is
  sent again.

## Grants

- Payments source: SELECT on the event store and its position sequence.
- Payments target: SELECT on `payments_order_inputs` and
  `payments_fulfillment_dispute_evidence_sources`; SELECT, INSERT and UPDATE on
  `payments_provider_operations` and `payments_provider_idempotency_keys`; SELECT and
  INSERT on `event_store_events`; SELECT, INSERT and UPDATE on `event_store_streams`;
  USAGE on `event_store_events_global_position_seq`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation, revision and marker tables.

## Evidence and cutover

`payments-dispute-submission-native-runner-parity.db.test.ts` runs the crate's example
binary against the incumbent's own subscription on separate schemas of one disposable
database, with a stand-in for Stripe on the same machine. It compares every request, the
events, stream heads, operations, keys, ledger, quarantine and the row count of every
table through:

- evidence with every field, with the optional ones absent, and none without tracking
- later reports of a dispute, and a second dispute of one payment
- answers that hide what became of the evidence, and those that stand
- answers that are asked for again, and the end of the hour
- retries that are refused and that succeed, and a dispute that reopened
- handback in both directions with increasing fencing tokens
- evidence that changed between two attempts under one key
- a replay that sends what had no tracking before, and a rebuild that asks Stripe nothing
- facts the incumbent throws on, and a payment that was never created

No test asks Stripe itself. Before cutover, run a census and name `payment-orders` and
`dispute-evidence` before this group in it. It has no account at Stripe, so it stops at the
first dispute whose evidence would be sent: one never sent, one that closed without any, or
one that had no tracking and has it now. A value this port cannot read stops it too. It
checks nothing after the first stop, so look at that dispute by hand and do not take what
follows it as read. A fact the incumbent throws on does not stop it. The census blocks that
stream, reads everything after it, and then cannot settle the rebuild, which it also reports
as `stalled`: look at its blocked streams before taking `stalled` for an unsent dispute.
Check that the live group has no blocked stream and no unfinished rebuild.
