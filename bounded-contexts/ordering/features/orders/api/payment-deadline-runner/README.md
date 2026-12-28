# Payment deadlines

The opt-in `native-postgres` feature runs the worker's `ordering.payment-deadline-sweep` job.
Each pass takes up to a hundred orders that still wait to be paid although their time for that
is over, the oldest first. For each it finds out whether the order was paid after all, through
`reconcile_order_payment_before_deadline` of Payments' payment reconciliation runner. That asks
Stripe how each payment stands, records a capture nobody had heard of, and has Stripe end a
payment nobody has made yet. An order is cancelled only when none of its payments was captured
and none can be any more. It then gives back what it took of its listings' purchase limits.

Every other order stays for as long as it takes, and the worker's log names it with the reason:

- `capture-not-applied`: Ordering has received a capture for it and not applied it yet. Nothing
  is asked about it.
- `capture-not-received`: Payments has a captured payment that Ordering has not heard of yet.
- `capture-not-recorded`: Stripe collected a payment that Payments cannot record.
- `payment-open`: Stripe is still handling a payment, such as a bank transfer, and nothing can
  end it, or an evidence window is open, in which none is ended.
- `processor-unreachable`: Stripe does not answer, or answers that it is busy, that it is not
  available, or something nobody can read.
- `payment-unverified`: another payment was begun for it while its payments were looked into.
- `time-spent`: the first order of a pass took all of its time.
- The code of whatever else keeps a payment uncertain, such as `payment-being-created`,
  `payment-not-seen`, `no-result` or `kind-mismatch`. The incumbent says
  `payment-unverified` for each of these.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default. Before the first pass the host
names the Stripe account (`chase_sets_stripe::keep`) and Payments' database
(`contexts::keep`). A pass without an account does not start, and one without Payments'
database cancels nothing.

## Rules

- **An order is looked at once more before it is cancelled**, in the transaction that cancels
  it. It stays when its buyer has more time by now, when another payment was begun for it, or
  when Ordering heard of a capture while Stripe was asked.
- **Whether Stripe ended a payment is never taken from the answer to that request.** Stripe is
  asked once more how the payment stands, and only that counts.
- **A payment that Ordering has not heard of is not ended in its first 15 minutes**, because it
  can still move the order's deadline (`payment-not-seen`).
- **An order whose payment is open is left alone for 15 minutes**, unless another payment or
  deadline is recorded for it. A worker that starts remembers none of this.
- **Once Stripe is unreachable, nothing more is asked of it in that pass.** Orders without a
  payment still have their turn, and the next pass goes on after the order that got no answer.
- **An order stays for as long as Payments' own database does not say** which payments it has,
  or how one of them stands. That includes a payment whose facts nobody can read.
- **An order is not cancelled, and nothing is recorded, when Stripe collected another amount or
  currency** than the order's payment asks for. It is named with `capture-not-recorded` in every
  pass until a person settles it.
- **The cancellation and the purchase limits it gives back are one transaction.**
- An order that somebody else keeps locked for five seconds is left to the next pass, and the
  others have their turn.
- No order but the first is taken up after 30 seconds of a pass, so that Stripe has the time to
  answer for the last one within the 60 a pass may take. The next pass goes on where this one
  stopped.
- The place in the list is kept in memory: a worker that starts begins with the oldest order.
- An order nobody can cancel keeps the pass from counting as completed, and the others are
  cancelled all the same.
- A redirect from Stripe is refused.
- Ordering hears of a capture this job recorded at its next poll of Payments' facts, unless
  another job or group on the host already wakes it for Payments.

## When a pass dies

An order's payments are in Payments' database and the order is in Ordering's. No transaction is
on both, and none is open while Stripe is asked.

- **While Stripe is asked, or ends a payment.** Nothing is recorded anywhere. The next pass asks
  again, and finds a payment that Stripe ended or collected in the meantime as it stands then.
- **After Payments recorded a capture.** Nothing is lost, because this job has nothing to tell
  Ordering. Ordering's own reaction to `payments.payment-captured` makes the order ready, as it
  does for any other capture. Until it has, the next pass finds the capture in Payments and
  leaves the order alone without asking Stripe.
- **While an order is cancelled.** The cancellation, the claims and the purchase limits are
  rolled back together. The order is still overdue, and the next pass finds out about its
  payments anew before it cancels it.
- **After an order is cancelled.** What follows is not this job's. Inventory releases the stock,
  Payments closes the order and the buyer is told, each by its own reaction to
  `ordering.order.cancelled`.
- **A worker that loses its lease** while Stripe is asked records nothing of the answer and
  cancels nothing more. The worker that has the lease then asks for itself. If both hear of the
  same capture, it is recorded once.

## Evidence and cutover

`../payment-deadline-native-runner-parity.db.test.ts` runs the job against the incumbent over
copies of the deployed Ordering and Payments schemas, with one stand-in for Stripe on the same
machine. It compares every row of every table, the facts, the schedule, and every request with
its key, body and API version. The reasons the two log are compared word for word, with the finer
codes above read as the incumbent's. It covers payments that settled, failed, are under way, were
cancelled or rejected, do not match, were never finished, are unknown to Stripe or to Ordering, or
that failed here and were collected there; payments that Stripe ends, cannot end, or collects
while it is asked to end them; orders with two payments and a payment for two orders; a Stripe that
refuses, hangs up, answers nonsense or takes too long; an open evidence window; the 15 minutes an
open payment is left alone; webhooks that arrive, and orders that are paid for or cancelled, during
a call; purchase limits; more orders than a pass takes or has the time for; passes that are killed
before and after each database, or lose their lease; two workers at once; and handover in both
directions.

An answer that is not JSON, when Stripe is asked for a Checkout Session it is to end, is
`no-result` here and `processor-unreachable` for the incumbent. Both keep the order.

The host binds Ordering, Payments and the control plane. The Ordering role needs:

- SELECT on `ordering_order_pages`, `ordering_order_line_pages`,
  `ordering_payment_deadline_inputs` and `ordering_payment_capture_inputs`
- SELECT and UPDATE on `ordering_listing_purchase_limit_claims` and
  `ordering_listing_purchase_limit_usage`
- SELECT and INSERT on `event_store_events`, with USAGE on its position sequence
- SELECT, INSERT and UPDATE on `event_store_streams`

The Payments role needs SELECT on `payments_payment_pages` and `payments_payment_orders`, SELECT
and UPDATE on `payments_payment_creation_reservations`, and the same on the event store as the
Ordering role. The control role needs SELECT on `evidence_window` besides what every scheduled job
needs.

`payments.reconciliation` stays in TypeScript meanwhile, and each of the two finds what the other
recorded. Before the cutover, look for overdue orders whose payment Stripe
collected for another amount or currency: a person has to settle those. Confirm also that the
worker's pods reach Stripe directly, since the host uses no proxy.
