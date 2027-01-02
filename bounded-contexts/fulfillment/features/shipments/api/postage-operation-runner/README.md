# Postage operation jobs

The opt-in `native-postgres` feature runs three of the worker's scheduled jobs:

- `fulfillment.postage-label-void-reconciliation` follows the voids of channel order
  labels. **It buys nothing.** What it then does for shipments' labels is in
  `../carrier-event-retry-runner`, which applies what a carrier tells us. So is its run,
  `run_label_voids`.
- `fulfillment.channel-label-purchase-reconciliation` finishes the purchases of channel
  order labels and return labels. **It buys nothing.**
- `fulfillment.postage-operation-reconciliation` finishes the label purchases and voids
  of shipments. **It buys labels**, with the money of the account the host names.

This crate selects none. A host runs a job by naming it, and names the EasyPost
account (`chase_sets_easypost::keep`) before the first pass, and Settlement's database
for the first two.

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
  wallet and the void is closed. What the label took from money the seller added by card
  goes back to that money. A test label cost nothing and is closed at once.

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

A pass names each void it could not settle, by operation and a short code:
`request-unreadable`, `carrier-unreachable`, `carrier-refused-<status>`,
`carrier-unreadable`, `wallet-refused`, `wallet-unavailable`, `record-refused` and
`record-unavailable`. Each is tried again: after five minutes when the carrier had not
taken the refund, and after six hours when it had.

## Channel label purchases

A seller buys labels for channel orders in a request that reserves each purchase, asks the
carrier, charges the seller's wallet and closes the purchase. This job takes the purchases
that a request left unfinished for five minutes, 50 of the orders' own labels and 50 return
labels at most:

- One whose label is stored (`provider-succeeded`) is charged and closed. The carrier is not
  asked.
- One that was being asked for (`invoking`) when its claim lapsed becomes `ambiguous`.
- One that is `ambiguous` is asked about by its one shipment. A label there is recorded and
  charged, unless its postage was refunded: then the purchase closes without a charge. While
  a refund is undecided, and while there is no label, it stays as it is.
- A label that came without the insurance asked for is never charged. The purchase closes and
  the void of the label is reserved, both or neither, and the carrier is asked for the refund.
  The platform bears one that the carrier refuses.
- One that began to close finishes closing: its hold goes back first.
- A return label, or another label for an order, that was confirmed 15 minutes ago and never
  started is closed (`review-expired`).

What is charged or returned is recorded as the seller's who confirmed the purchase. A wallet
entry and a hold are named by the purchase, so a pass that ends anywhere charges it once.
With a test key no wallet is read or written: its purchases never held anything.

It differs from the incumbent:

- Purchases are followed one at a time, an order's own and a return label in turn. Those the
  carrier has to be asked about come last, so one that does not answer keeps none of
  the others waiting. The incumbent follows four at once, in the order they were last touched.
- A pass starts no purchase after its first ten seconds, and does not ask for the refund of a
  label it gave back later than that. The label void job asks then.
- A stored request, confirmation or label that lacks something the incumbent always writes is
  left before the wallet or the carrier is asked. The incumbent may fail later. It takes a
  package that does not say what kind of mailpiece it is for a letter and finishes it; every
  confirmation has said so since the first.
- A commit in Fulfillment's database that is not confirmed ends the pass, and the purchases
  after it wait for the next. The incumbent goes on with them.
- The void of a label given back is always a new one. The incumbent would take one the
  purchase already had; only a label that was charged gets one otherwise.

A pass names each purchase it could not finish, by operation and a short code. Beside those of
the label voids there are `confirmation-unreadable`, `confirmation-incomplete`,
`label-not-recorded`, `carrier-not-askable`, `shipment-mismatch` and `close-unfinished`. It also
names those it was done with that an operator should know of: `outcome-unknown` and
`refund-undecided` when nobody has known for a day, `label-refunded`,
`charged-after-hold-ended`, and `label-uninsured` with the order's record.

## Shipments' postage operations

A request to buy or void a shipment's label reserves an operation first, then asks the
carrier, then records the answer on the shipment. The job takes those that a request left
unfinished for five minutes:

- One that never reached the carrier (`reserved`) is asked for now, if the shipment still
  takes it. If it does not, or it was reserved for another EasyPost account or mode, it is
  closed and nothing is asked. So is a purchase while a dispute of the payment holds the
  order, or once that dispute was lost (`payment-disputed`). A void is not held.
- One whose answer is stored (`provider-succeeded`) is recorded on the shipment. The
  carrier is not asked again.
- One that was being asked for (`invoking`) when its claim lapsed may have bought a label.
  It becomes `ambiguous`.
- A purchase that is `ambiguous` is looked for at the carrier by its key. A label found
  there is recorded on the shipment. If there is none 30 minutes after the operation was
  last touched, it is closed (`provider-not-purchased`). A look buys nothing.
- A void of a shipment's own label that is `ambiguous` asks the carrier how the refund
  stands, and records the answer on the shipment unless the shipment has it already. If the
  shipment left with the label since, for example, the void is closed and nothing is asked
  (`shipment-refuses-postage-operation`).
- A label that was bought for a shipment that no longer takes it, because the shipment has
  another label or was cancelled for example, is given back. Its purchase is closed
  (`label-voided`) and a void of its own is reserved in the same statement
  (`orphan-label-void`), at most one for each label. The shipment records neither.
- A label that the carrier sold without the insurance asked for is given back the same way,
  whether the purchase was answered with it or a look found it. The purchase is closed as
  `label-uninsured`, and the shipment records why (`postage_label_uninsured`), so that the
  seller can buy another label.
- The void of a label given back is applied when the carrier takes the refund and closed
  when the carrier refuses it. If the shipment turns out to have the label after all, it is
  closed and nothing is asked (`label-in-use`).
- Such a void, and an `ambiguous` one of a shipment's own label, asks the carrier how the
  refund stands before it asks for one, so it never asks twice. Without an answer it stays
  as it was, and a later pass takes it up again. One that belongs to another EasyPost
  account or mode waits until it was left alone for 48 hours, in case that account comes
  back, and is closed then (`postage-account-changed`).

**The carrier is asked to sell a label at most once for each operation, and for a refund
again only when it says that nobody asked yet.** The operation is `invoking`, in a
transaction that has ended, before the first request to sell a label or to void a
shipment's own. A purchase that ends before the label itself is asked for has bought
nothing, and is closed (`refused-before-buying`). After any later error, a missing answer
or an answer that cannot be read, the operation is `ambiguous`, because the label may have
been bought or voided all the same. A worker that dies in between leaves it `invoking`,
with the same end.

When the carrier turns a void down, the shipment is read once. A refund that stands there is
the answer, and a 422 with none standing is a refusal. Anything else leaves the void
`ambiguous`: another status, or an answer that cannot be read, is about another shipment or has
a word for the refund that is not known here. Such a void keeps what is known of the answer
(`failure` in `provider_result_json`), which is the status and EasyPost's code when that is one
word, and never EasyPost's text. A later answer replaces it.

A purchase that is closed because it bought nothing leaves its reason on the shipment for
the seller, who can buy another label. The reason can be EasyPost's own words, so it is
never logged.

Records that contradict each other, such as a shipment of another tenant or seller, set
the shipment's tenant binding aside (`quarantined`). The carrier is not asked, and no
later pass takes the shipment's operations until an operator restores the binding.

It differs from the incumbent:

- Where no whole answer to a void came, `failure.error` is `carrier-unreachable`. The incumbent
  has the name of its JavaScript error there. An answer that is cut off, is too large or names
  an unknown mode is stored without its status.
- The carrier has 15 seconds for each request, and 30 to sell a label. A label
  sold by a slower answer is found by a later look.
- A pass takes at most 100 operations, and starts none after its first three seconds, or
  after ten for one that is `ambiguous`. What it did not reach is first at the next
  interval. The incumbent goes on to the last one. An operation that cannot be read stays
  among the oldest, so 100 of those would keep a pass from the others. Each pass names them.
- The `ambiguous` ones come after everything else and in no order, so that one the carrier
  never answers does not keep the others waiting. The incumbent takes all operations by age.
- An `ambiguous` purchase that has no key, or that another EasyPost account or mode
  reserved, is not read at all. The incumbent reads it and leaves it.
- A stored request that lacks something is closed with one message for all. The incumbent
  names the first thing it lacks, or says that EasyPost did not answer.
- A shipment that EasyPost lists under the purchase's key but without an id is
  `carrier-unreadable`, and the purchase stays open.
- What a look found later than 45 seconds into a pass is not stored. The next pass looks
  again.
- The void of a label given back is asked for in the pass that reserved it only during that
  pass's first ten seconds. Otherwise a later pass takes it up.
- What a shipment records of a label without its insurance is stored in one transaction
  with the end of the purchase and the label's void.
- A pass names each purchase it closed because its label came without the insurance asked
  for. The incumbent logs a warning, which also has EasyPost's name for the label's
  shipment. Here that is in the request of the label's void.
- It claims an operation for two minutes, which is longer than a purchase can take.
- A statement of this job ends after two seconds, and a pass starts to mark nothing as
  `invoking` after its first five, so that a slow database does not use up the time to
  store what the carrier answered. An operation it did not mark in time stays `reserved`,
  is named `too-late-to-ask` and is tried again. One whose mark was not confirmed may be
  `invoking` although nothing was asked. A purchase is then closed by a look, and a void
  asked for by a later pass.
- Storing the carrier's answer is tried again while the pass has time, when the database
  refused it, for a lock held too long for example. The incumbent waits for the lock.
- An operation that becomes `ambiguous` because its claim lapsed is named as left. The
  incumbent counts it as checked.
- Both settle the other operations when one cannot be settled. The incumbent fails a pass
  in which every operation failed. Here it is a completed pass that names each one.
- A stored answer is recorded only under a claim that still holds. The incumbent appends
  the facts and then finds the claim lapsed. The facts stay, and a later pass applies the
  operation.

A pass names each operation it left, by a short code: `invocation-outcome-unknown`,
`postage-operation-authority-mismatch`, `shipment-refused`, `shipment-unreadable`,
`answer-unrecorded`, `too-late-to-ask`, `record-refused`, `record-unavailable`,
`operation-unknown`, `request-unreadable` for a void, or the carrier's
`carrier-unreachable`, `carrier-refused-<status>` and `carrier-unreadable`. A look, the void
of a label given back or an `ambiguous` void that fails has the carrier's code too and is
tried again.

It names before those, as `<shipment>.<operation>` with `label-uninsured`, each purchase it
closed because its label came without the insurance asked for. That needs nobody unless it
keeps happening or the carrier refuses the refund, which the platform then bears. The pass
that names it does not say how its void went. The void's own row does, and a later pass
names the void if it could not be settled.

## Evidence and cutover

`deployables/platform-worker/__tests__/native-label-void-job-parity.db.test.ts` runs the
label void and label purchase jobs against the incumbent over two copies of the deployed Fulfillment and Settlement
schemas, with one stand-in for EasyPost on the same machine. It compares what each asks,
the operations and wallet facts they record, the row count of every table and the
schedule. `native-postage-operation-job-parity.db.test.ts` does the same for shipments'
operations over Fulfillment's schema, including labels bought and voided, refused and
unanswered requests, purchases looked for, voids whose answer was lost, labels nobody used
or sold without their insurance, stored answers, contradicting records, lapsed claims, and
a handover and handback. They are the worker's tests because only a deployable may use the
EasyPost adapter.

For the label voids and the label purchases the host binds Fulfillment, Settlement and the
control plane, and for the purchases also Payments and Identity, which say when money the
seller added by card can be spent. The Fulfillment role needs SELECT and UPDATE on
`fulfillment_postage_label_operations`. For the purchases it also needs INSERT there, and
SELECT on `event_store_events` and
`fulfillment_channel_fulfillment_record_tenant_resolutions`. The Settlement role needs:

- SELECT, INSERT and UPDATE on `event_store_streams`
- SELECT and INSERT on `event_store_events`, and USAGE on its position sequence

The Payments role needs SELECT on `platform_policy_documents` and
`payments_wallet_funding_creation_reservations`, and the Identity role SELECT on
`event_store_events`.

For shipments' operations it binds Fulfillment and the control plane. The Fulfillment
role needs:

- SELECT, INSERT and UPDATE on `fulfillment_postage_label_operations`
- SELECT on `fulfillment_payment_dispute_holds`
- SELECT and UPDATE on `fulfillment_shipment_tenant_resolutions`
- SELECT, INSERT and UPDATE on `event_store_streams`
- SELECT and INSERT on `event_store_events`, and USAGE on its position sequence

Before the cutover, confirm that the worker's pods reach EasyPost directly, since the
host uses no proxy, and that the configured address and key are the ones that sell labels.
At a wrong address, or with a key that EasyPost refuses, the job closes every waiting
purchase. Every waiting void of a shipment's own label becomes `ambiguous`, and is settled
once the address and key are right. Before the job that buys labels, also count the
operations each status has and how old they are: the first pass asks for every `reserved`
one it finds, looks for the `ambiguous` purchases and asks how the `ambiguous` voids stand.
It closes those voids of another account or mode that were left alone for 48 hours.
