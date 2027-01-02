# Return label jobs

The opt-in `native-postgres` feature runs three of the worker's scheduled jobs.

- `fulfillment.return-shipment-deadline-sweep` expires returns whose parcel did not
  leave in time. When a label was bought, it asks EasyPost for the money back first,
  and leaves the return open if the refund is refused or cannot be asked for.
- `fulfillment.return-label-purchase-reconciliation` finds out what became of a label
  purchase that was started and never settled. It attaches a label it finds to a
  return that still waits for one. A purchase without one stays open until 30 minutes
  after it was started, since its label may still appear, and is then marked failed.
  A label that its return can no longer use gets a void of its own
  (`orphan-label-void`), and the job asks EasyPost for the money back. While EasyPost
  decides, the job looks again once a day.
- `fulfillment.support-return-labels` asks for the return a resolved support case is
  to have and buys its label, and asks for the money back on a cancelled case's label.
  Its work is queued by the projection of the support facts, and is recorded for
  whoever settled the case.

Only the last buys a label, and at most one for each return: the purchase is reserved
before EasyPost is asked, and a reserved purchase is never asked for again. A refund is
only asked for after EasyPost says that none was asked for yet, so a pass that ends
before it recorded the answer asks how the refund stands and not for another.

A label can only be looked up, or its money asked for, with the postage account that
bought it. The jobs ask EasyPost nothing about a label or a purchase of another account:

- The sweep and the support label job mark the void failed and try again, since the
  account may be back.
- The reconciliation waits 48 hours for that account. Then it records on the return that
  support has to check there, and closes the purchase or the void.

This crate selects nothing. A host runs a job by naming it, and names the EasyPost
account with `chase_sets_easypost::keep` before the first pass.

## Differences from the incumbent

- A label and what follows from it are recorded together: the void and the expiry
  with the refund's operation, the attached label with its purchase, and the end of an
  unused label's void with what support is told. Only the support label job leaves a
  purchase at `provider-succeeded`, when its return cannot use the label. The
  reconciliation settles it like any other.
- A purchase that could not be settled, or whose label may still appear, goes behind
  the others, and is tried again after about ten minutes instead of five. The incumbent
  leaves it first in line, so a hundred of them would hold up every later one.
- A fact recorded while the refund is asked for does not matter unless the parcel is
  in custody by then. The incumbent refuses any, and settles on its next pass. If the
  parcel is in custody, the void is not recorded: the operation stays pending although
  the refund was asked for, and the return is no longer one to expire.
- A shipment that EasyPost lists under the purchase's key but without an id is
  `carrier-unreadable` and looked for again.
- An answer that cannot be read asks for no refund.
- An unused label found after the first ten seconds of a pass has its void written down,
  and its money is asked for in a later pass, at least five minutes on.
- A refund that failed is stored with one general sentence.
- A pass starts no item after its first ten seconds. One whose every request takes its
  longest ends after about 55 seconds. If the database is slow as well, it can pass its
  60 seconds, which restarts the host; the next pass asks the carrier how the refund
  stands before it asks for another. Until it ends, a pass holds back the native
  jobs that run under the same admission, which are the others of this crate, the two
  postage operation jobs, the notification dispatchers, the channel SKU rematch, the
  search embedding job and Pricing's long jobs, and no projection. What it did not reach
  is first at the next interval, except that failed returns come after those never tried.

The support label job differs in these too:

- The return's request is recorded with the reservation of its label's purchase, and a
  label that was not sold with the failed purchase and the end of the work.
- A purchase fails at once only when it ended before the label was asked for: no rate for
  the service, a key of the other mode, or a refusal of the shipment (4xx, but not 408). After anything else, any
  refusal of the label itself included, the purchase stays pending, and the purchase
  reconciliation finds out what became of it: it attaches a label it finds and fails the
  purchase once that is 30 minutes old. The incumbent looks for the label at once, and
  fails the purchase at once for some of the label's refusals too, such as one for want of
  funds.
- A return and its purchase keep a general sentence about the failure. For a purchase
  whose answer was lost it names the HTTP status at most, and not EasyPost's code.
- A pass claims nothing after its first three seconds and asks nothing after five. What
  it did not reach waits for the next.
- When a return is cancelled while its label is being bought, the work ends with
  `label-left-over`, and the purchase reconciliation gives the label back. It has to run
  in one of the runtimes for that.

As with the incumbent, a cancelled case's label whose parcel is already in custody is
asked about again, up to once an hour, for as long as the work stands.

A pass names each item it could not settle, by return and a short code:
`record-refused`, `record-unavailable`, `carrier-unreachable`,
`carrier-refused-<status>`, `carrier-unreadable`, `refund-refused`,
`postage-account-changed` and `not-purchased`. The last is final. The others are tried
again. Three more are final and mean that a label may stay paid for, so somebody has to
look at it with the account that bought it:

- `label-purchase-unconfirmed`: another account made the purchase, or its label can no
  longer be looked up. The return's record says so too, unless it has a label of its own.
- `unused-label-refund-refused` and `unused-label-account-changed`: the money for an
  unused label was refused, or another account has to ask for it. A pass names these only
  when the return has a label of its own, because its record then has no room for them.
  Otherwise that record tells support, and the pass counts the label as done.

The support label job names its work by support case and operation. These are final:
`invalid-return-linkage`, `duplicate-authorization`, `policy-cancelled`,
`label-left-over`, `label-purchase-rejected`, `not-purchased`, `refund-refused`,
`carrier-no-rate`, `carrier-other-mode` and, for an issue whose shipment was refused, `carrier-refused-<status>`
with a 4xx other than 408. Everything else is tried again after one minute, then two, four
and so on up to an hour: the codes above, and
`source-missing`, `flow-unsupported`, `package-missing`, `address-unreadable`,
`case-unreadable`, `context-unreadable` and `too-late-to-ask`.

## Evidence and cutover

`deployables/platform-worker/__tests__/native-return-label-jobs-parity.db.test.ts` runs
the first two jobs against the incumbents over two copies of the deployed Fulfillment
schema, with one stand-in for EasyPost on the same machine. It compares what each asks,
the facts and operations they record, the row count of every table and the schedule.
`native-support-return-label-job-parity.db.test.ts` beside it does the same for the
third, and compares the queued work as well. They are the worker's tests because only a
deployable may use the EasyPost adapter.

The host binds Fulfillment and the control plane. The target role needs:

- SELECT on `fulfillment_return_shipment_operator_pages`
- SELECT, INSERT and UPDATE on `fulfillment_return_shipment_label_operations` and
  `event_store_streams`
- SELECT and INSERT on `event_store_events`, and USAGE on its position sequence
- for the support label job, SELECT and UPDATE on `fulfillment_support_return_label_work`,
  and SELECT on `fulfillment_support_return_sources`,
  `fulfillment_support_return_remedy_sources`, `fulfillment_shipment_pages` and
  `fulfillment_shipment_line_pages`

Before the cutover, confirm that the worker's pods reach EasyPost directly, since the
host uses no proxy, and that the configured address is the one that sells labels. At an
address that answers 404 to every request the first two jobs settle nothing: a stale
purchase is `not-purchased` only when EasyPost lists the account's latest hundred
shipments and none of them is this one, or shows this one without a label. The support label job fails every label that is due
there for good (`carrier-refused-404`), and so it does with a key that EasyPost refuses
(`carrier-refused-401` or `carrier-refused-403`). Before turning that job on, count the
work that is due: with a production account its first passes buy a label for each case that
waits.
