# Refund effects

The opt-in `native-postgres` feature runs two of Payments' groups and one scheduled job. Each decides
what the buyer gets back and reserves it as a refund in Payments' own streams:

- `payments-order-cancellation-refund-effect` (`cancel-refund` in the worker's native host) refunds a
  cancelled order that was paid. It reads Ordering's cancellations and Payments' own captures, which
  find an order that was cancelled before its payment was captured.
- `payments-support-refund-effect` (`support-refund`) refunds what a support request ended in. It reads
  Support's facts and Fulfillment's return labels, whose cost can come off the refund.
- `payments.refund-decisions` takes up the decisions that had to wait.

**None of them asks Stripe for anything.** A reserved refund stays `processing` on its effect row until
`payments.reconciliation` asks Stripe for it, whichever runtime runs that. The incumbent groups and job
ask at once, after their commit, and leave to that job only what failed. A pass here that reserved a refund
makes that job due when it has ended: at once, or 30 seconds after its last start. So a refund decided here
reaches Stripe some seconds later, and at the next reconciliation interval if the job could not be brought
forward, for example because the process died first. A step of a rebuild reserves nothing new and brings nothing
forward. Each such run does all of that job's work, so while refunds keep coming it looks at open payments up
to every 30 seconds too, and counts its attempts that much faster.

This crate selects nothing. The host runs the groups when `WORKER_NATIVE_PROJECTION_GROUPS` lists
them and the job when `WORKER_NATIVE_JOBS` does. Staging and production list the job.

## Rules

- A decision reads the order, its payment and what was already refunded, under the same advisory locks
  as the incumbent, and appends to the payment and to a new refund in the transaction that writes the
  effect row. The refund is split between Stripe and the buyer's wallet as the payment was, and one
  that is all wallet credit is issued at once.
- An order that shares a payment is refunded its share: its own total and its part of the checkout fee,
  up to what the payment still has for it.
- A support decision refunds the amount it states, or all that is left of the order's share of the
  payment when it states none, and never more than what is left. That share includes the order's part
  of the checkout fee, so a refund can be more than the order's total. A partial refund without an
  amount, and an amount of zero, refund nothing.
- When support decides a disputed return, `none` leaves the effect `declined`, and `part` refunds the
  amount it names, which is what the buyer receives: the label's cost is not taken off it again, and it
  is never more than a full release would refund. `full` changes nothing, because the release recorded
  with it makes the refund. Any other outcome, and a part without an amount above zero, leaves the
  effect for `manual-review`. A remedy released after `none` is still refunded.
  One released after `part` is not: the request already has its refund.
- A support request gets one refund, and a platform remedy brings its own amount and its own split
  between the seller and the platform. So a remedy's refund is never taken for another one. When it
  cannot be made, one row in `payments_reconciliation_runs` with `attention-required` tells an operator
  why: no captured payment, another refund of the request, nothing left of the order, less left than the
  remedy gives, or a request whose refund had already ended. A repeated release adds nothing.
- **A decision waits when Payments has not read enough yet**: the order, its cancellation, or a capture
  that is recorded and not on the payment's page. The group tries again after 100, 200, 400 and 800
  ms. After one wait in vain neither group pauses again for 15 seconds. The event is then kept on the
  effect row (`waiting_events`) and the group goes on.
- **An open dispute is a wait too**, also while the payment's page still says that it is captured. The event
  is kept at once (`"awaits": "dispute-outcome"`), without the four tries and without the 15 seconds, and
  `payments.reconciliation` does not list it for an operator, because a bank can take months. What counts is
  the newest report of each dispute. One from before the outcome never opens a decided dispute again.
- While the bank only asks about a payment, which is an inquiry, a refund of all that is left of it is made. One of
  a part waits, and so does any refund beside another open one, because the bank can still take the whole payment.
- When the dispute is won or withdrawn, the refund is made as if there had been none. When it is lost, the bank
  gave the buyer the money, so the effect ends as `skipped` and nothing is refunded. An operator is told in
  `payments_reconciliation_runs` (`refund-after-lost-dispute`) when the bank gave back less than what was
  left of the payment, or when a remedy had promised its own amount.
- Events of one refund are decided in the order they came. A later one waits behind an earlier one.
- The job tries up to 50 waiting effects of each group, longest untried first, and starts on nothing
  more after 25 seconds. What it does not come to goes first in the next pass. One effect whose decision
  fails is named with `record-refused` or `record-unavailable`, and the others go on.
- A refund that cannot be reserved, for example because the payment has no processor reference, blocks
  the order's or the request's stream. An operator retries it once the cause is gone.
- A reset is replay-only: no row is deleted. A replay finds each refund by its id, brings the row up to
  date with it, and reserves nothing twice.

## Where it differs from the incumbent

- It asks Stripe for nothing, and has `payments.reconciliation` do so soon, as above.
- What went wrong is kept on a row in this runner's own words, with one of the two codes above, and
  not as the text of the error.
- A support event for a request that has no effect row, and does not say which order it is about, ends
  the pass so that it is tried again. No event of today's sources does that.
- An effect row whose waiting events cannot be read stalls the pass instead of being skipped.

## When a pass dies

Everything a decision writes is one transaction on Payments' database, with its own savepoint inside the
page. A pass that dies before the commit left nothing, and the next one decides again from the same
facts. A pass that dies after it left a reservation that `payments.reconciliation` finds.

While a group or the job moves between the runtimes, its lease keeps the other out, and both read
and write the same rows. A waiting event that one kept is decided by the other.

## Evidence and cutover

`../../../../tests/refund-effect-native-runner-parity.db.test.ts` runs both groups and the job against the
incumbent over copies of the deployed schemas of Payments and its sources, on PostgreSQL 16 and 18. It
compares every row, every appended fact, the checkpoints and the schedule. It covers
cancellations of whole, shared, wallet and mixed payments, late captures, returns with and without a
label, what support decided on a return, remedies and why one is not made, disputes that are open, won, lost, lost in
part or withdrawn, waiting and refused decisions, a rollback, a rebuild over parked, sent and failed refunds,
blocked streams and handover in both directions. It leaves out the text of an error, the token of a
lease, and the call to Stripe.

The groups bind Ordering and Payments, or Platform Operations and Fulfillment, with Payments as their
target. The job binds Payments. The Payments role needs:

- SELECT on `payments_payment_pages`, `payments_payment_orders`, `payments_order_inputs` and
  `payments_payment_creation_reservations`
- SELECT, INSERT, UPDATE and DELETE on `payments_order_cancellation_refund_effects` and
  `payments_support_refund_effects`, and all but DELETE on `payments_return_label_sources`
- SELECT and INSERT on `payments_provider_operations` and `payments_reconciliation_runs`
- SELECT and INSERT on `event_store_events`, with USAGE on its position sequence
- SELECT, INSERT and UPDATE on `event_store_streams`
- what every group needs of the projection tables

In the control database, the role that holds the leases updates `platform_scheduled_runners`, as it does for
every scheduled job.

Before listing any of the three, confirm that `payments.reconciliation` runs, in either runtime. Before
listing a group, confirm that its live group has no blocked stream and no unfinished rebuild.
