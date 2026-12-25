# Postage operation jobs

The opt-in `native-postgres` feature runs two of the worker's scheduled jobs:

- `fulfillment.postage-label-void-reconciliation` follows the voids of channel order
  labels. **It buys nothing.**
- `fulfillment.postage-operation-reconciliation` finishes the label purchases and voids
  of shipments. **It buys labels**, with the money of the account the host names.

This crate selects neither. A host runs a job by naming it, and names the EasyPost
account (`chase_sets_easypost::keep`) before the first pass, and Settlement's database
for the label voids.

## Label voids

It follows the voids that the carrier had not answered after five minutes, or had not
decided after six hours.

- A refund the carrier refuses closes the void. A real label can still be used, unless
  the seller agreed to give it up without its postage. Then its purchase is closed too,
  as a test label's is, and no money goes back. If the carrier had taken the refund
  first, the purchase is closed by then and stays closed.
- One the carrier takes closes the label's purchase and the holds of the orders it was
  combined with, so each order can have a new label.
- Once the carrier has refunded a real label, its postage goes back to the seller's
  wallet and the void is closed. A test label cost nothing and is closed at once.

It buys no label and starts no void. A refund is only asked for after EasyPost says that
none was asked for yet, and a wallet entry is named by the label's purchase, so a pass
that ends anywhere never asks for or returns the money twice.

It differs from the incumbent:

- Voids are followed one at a time. The incumbent follows four at once.
- A pass starts no void after its first ten seconds. What it did not reach is first at
  the next interval. Until it ends, a pass holds back the other native jobs that wait on
  another service and Pricing's long jobs, and no projection.
- A stored request that lacks something the incumbent always writes is refused before
  the carrier is asked, and goes behind the others. The incumbent asks first and may
  fail later.
- An answer that cannot be read asks for no refund. The incumbent goes on to ask.
- Settlement's readers find the wallet entry at their next poll, unless another job or
  group on the host already wakes them for Settlement. The incumbent wakes them.

A pass names each void it could not settle, by operation and a short code:
`request-unreadable`, `carrier-unreachable`, `carrier-refused-<status>`,
`carrier-unreadable`, `wallet-refused`, `wallet-unavailable`, `record-refused` and
`record-unavailable`. Each is tried again: after five minutes when the carrier had not
taken the refund, and after six hours when it had.

## Shipments' postage operations

A request to buy or void a shipment's label reserves an operation first, then asks the
carrier, then records the answer on the shipment. The job takes those that a request left
unfinished for five minutes:

- One that never reached the carrier (`reserved`) is asked for now, if the shipment still
  takes it. If it does not, or it was reserved for another EasyPost account or mode, it is
  closed and nothing is asked.
- One whose answer is stored (`provider-succeeded`) is recorded on the shipment. The
  carrier is not asked again.
- One that was being asked for (`invoking`) when its claim lapsed may have bought a label.
  It becomes `ambiguous`.
- A purchase that is `ambiguous` is looked for at the carrier by its key. A label found
  there is recorded on the shipment. If there is none 30 minutes after the operation was
  last touched, it is closed (`provider-not-purchased`). A look buys nothing. An
  `ambiguous` void of a shipment's own label is left for an operator.
- A label that was bought for a shipment that no longer takes it, because the shipment has
  another label or was cancelled for example, is given back. Its purchase is closed
  (`label-voided`) and a void of its own is reserved in the same statement
  (`orphan-label-void`), at most one for each label. The shipment records neither.
- That void asks the carrier how the refund stands before it asks for one, so it never asks
  twice. It is applied when the carrier takes the refund and closed when the carrier
  refuses it. Without an answer it stays as it was, and a later pass takes it up again,
  also when it is `ambiguous`. If the shipment turns out to have the label after all, it is
  closed and nothing is asked (`label-in-use`). One that belongs to another EasyPost
  account or mode waits 48 hours for that account to come back, and is closed then
  (`postage-account-changed`).

**The carrier is asked to sell a label, or to void a shipment's own, at most once for each
operation.** The operation is
`invoking`, in a transaction that has ended, before the first request. A purchase that
ends before the label itself is asked for has bought nothing, and is closed
(`refused-before-buying`). After any later error, a missing answer or an answer that cannot
be read, the operation is `ambiguous` and never asked for again, because the label may have
been bought or voided all the same. A worker that dies in between leaves it `invoking`, with
the same end.

A purchase that is closed because it bought nothing leaves its reason on the shipment for
the seller, who can buy another label. The reason can be EasyPost's own words, so it is
never logged.

Records that contradict each other, such as a shipment of another tenant or seller, set
the shipment's tenant binding aside (`quarantined`). The carrier is not asked, and no
later pass takes the shipment's operations until an operator restores the binding.

It differs from the incumbent:

- The carrier has 15 seconds to rate a label or to void one, and 30 to sell it. A label
  sold by a slower answer is found by a later look.
- A pass takes at most 100 operations, and starts none after its first three seconds, or
  after ten for a look. What it did not reach is first at the next interval. The incumbent
  goes on to the last one. An operation that cannot be read stays among the oldest, so 100
  of those would keep a pass from the others. Each pass names them.
- Looks, and voids of unused labels that are `ambiguous`, come after everything else and in
  no order, so that one the carrier never answers does not keep the others waiting. The incumbent takes all operations by age.
- An `ambiguous` purchase that has no key, or that another EasyPost account or mode
  reserved, is not read at all. The incumbent reads it and leaves it.
- A purchase whose label itself was refused stays `ambiguous` until looks have found no
  label for 30 minutes. The incumbent closes it at once for some refusals, such as one for
  want of funds.
- A stored request that lacks something is closed with one message for all. The incumbent
  names the first thing it lacks, or says that EasyPost did not answer.
- A shipment that EasyPost lists under the purchase's key but without an id is
  `carrier-unreadable`, and the purchase stays open.
- What a look found later than 45 seconds into a pass is not stored. The next pass looks
  again.
- The void of an unused label is asked for in the pass that reserved it only during that
  pass's first ten seconds. Otherwise a later pass takes it up.
- It claims an operation for two minutes, which is longer than a purchase can take.
- A statement of this job ends after two seconds, and a pass starts to mark nothing as
  `invoking` after its first five, so that a slow database does not use up the time to
  store what the carrier answered. An operation it did not mark in time stays `reserved`,
  is named `too-late-to-ask` and is tried again. One whose mark was not confirmed may be
  `invoking` although nothing was asked. A purchase is then closed by a look, and a void
  ends with an operator.
- Storing the carrier's answer is tried again while the pass has time, when the database
  refused it, for a lock held too long for example. The incumbent waits for the lock.
- An operation that becomes `ambiguous` because its claim lapsed is named as left. The
  incumbent counts it as checked.
- Both settle the other operations when one cannot be settled. The incumbent fails a pass
  in which every operation failed. Here it is a completed pass that names each one.
- A stored answer is recorded only under a claim that still holds. The incumbent appends
  the facts and then finds the claim lapsed, which undoes them.

A pass names each operation it left, by a short code: `invocation-outcome-unknown`,
`postage-operation-authority-mismatch`, `shipment-refused`, `shipment-unreadable`,
`answer-unrecorded`, `too-late-to-ask`, `record-refused`, `record-unavailable`,
`operation-unknown`, `request-unreadable` for a void, or the carrier's
`carrier-unreachable`, `carrier-refused-<status>` and `carrier-unreadable`. A look or the
void of an unused label that fails has the carrier's code too and is tried again.

## Evidence and cutover

`deployables/platform-worker/__tests__/native-label-void-job-parity.db.test.ts` runs the
job against the incumbent over two copies of the deployed Fulfillment and Settlement
schemas, with one stand-in for EasyPost on the same machine. It compares what each asks,
the operations and wallet facts they record, the row count of every table and the
schedule. `native-postage-operation-job-parity.db.test.ts` does the same for shipments'
operations over Fulfillment's schema, including labels bought and voided, refused and
unanswered requests, purchases looked for, labels nobody used, stored answers,
contradicting records, lapsed claims, and a handover and handback. They are the worker's tests because only a deployable may use the EasyPost
adapter.

For the label voids the host binds Fulfillment, Settlement and the control plane. The
Fulfillment role needs SELECT and UPDATE on `fulfillment_postage_label_operations`. The Settlement role needs:

- SELECT, INSERT and UPDATE on `event_store_streams`
- SELECT and INSERT on `event_store_events`, and USAGE on its position sequence

For shipments' operations it binds Fulfillment and the control plane. The Fulfillment
role needs:

- SELECT, INSERT and UPDATE on `fulfillment_postage_label_operations`
- SELECT and UPDATE on `fulfillment_shipment_tenant_resolutions`
- SELECT, INSERT and UPDATE on `event_store_streams`
- SELECT and INSERT on `event_store_events`, and USAGE on its position sequence

Before the cutover, confirm that the worker's pods reach EasyPost directly, since the
host uses no proxy, and that the configured address and key are the ones that sell labels.
At a wrong address, or with a key that EasyPost refuses, the job closes every waiting
purchase and leaves every waiting void of a shipment's own label `ambiguous`, which only an
operator can settle. Before the job that buys labels, also count the operations each status
has and how old they are: the first pass asks for every `reserved` one it finds, and looks
for the `ambiguous` purchases.
