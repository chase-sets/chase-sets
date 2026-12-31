# Payment reconciliation

The opt-in `native-postgres` feature runs the worker's `payments.reconciliation` job.
Each pass finds out from Stripe what became of whatever nobody has settled, and records
it. The worker has the [Payments API](../payments-api/README.md#disputes-whose-report-never-arrived) look up disputes
whose report never arrived before that, for at most 35 seconds. What that leaves open does not stop the pass, and a
database that fails does. In this order the pass

1. frees the orders of payments that were announced and never begun, and has Settlement
   give back the wallet credit held for them;
2. settles payments that Stripe was asked to create and whose answer nobody recorded;
3. settles payments that wait for their buyer or their bank, and looks again at those that
   failed;
4. settles earlier operations, asks for the refunds that were reserved or that Stripe's fraud
   warnings call for, and detaches saved payment methods an agent may no longer use;
5. asks Stripe about refunds it was handed an hour ago or more and that nobody recorded as
   issued, and gathers the refunds an operator has to decide about;
6. writes what it did to `payments_reconciliation_runs`, with everything an operator has to
   look at.

Refunds that wait to be decided because what that needs to read is behind are only listed here.
`payments.refund-decisions` decides them.

The worker's log names up to eight of the things a pass left open, each with a short code. An
operation goes there by its key with a `.` for each `:`.

`reconcile_order_payment_before_deadline` is what Ordering's `ordering.payment-deadline-sweep`
asks before it cancels an order: whether one of the order's payments was captured after all. When
that is not certain it says why. Either every payment was looked into (`Open`, with the first
reason), or Payments' own database did not say which they are or how they stand (`Unread`), or
the pass ran out of time (`Unasked`). The last two say nothing about the order.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default. Before the first pass the host
names the Stripe account (`chase_sets_stripe::keep`) and Settlement's database
(`contexts::keep`). A pass without an account does not start.

## Rules

What Stripe is asked to do is what the incumbent asks, with the same key, body and API
version. When it is asked again, and what is believed of its answer:

- **A new card that was never sent ends its payment.** The request marks the payment as sent before it asks
  Stripe, and is the only one that ever sends it. When its claim has run out and nothing is marked, the payment is
  recorded as rejected (`local-preflight`), its orders are free and its wallet credit goes back. Stripe is asked
  nothing. One that is marked may have been paid, so it is only looked for and never ended for want of an answer.
- **A payment whose creation is unknown is asked for again first**, with the recorded key:
  within 15 minutes of the first time, while no evidence window is open, and only if the
  request written from the record has the digest that was recorded. Stripe then answers with
  the payment it made the first time, if it made one. A request that Stripe refuses as it is
  (400) is never sent again.
- **The request for a saved method names the types that method can have**, by the category recorded
  with it. One recorded without a category is written without them, as it was sent.
- **A refusal ends the payment of a saved method only when Stripe also has no such payment.** The refusal
  counts at once if Stripe calls the request invalid and names no payment, but not in the first 75
  seconds, when the request that recorded the payment may still be on its way. Any other counts
  after 2 hours, for that long Stripe's search may miss one. The payment is then recorded as
  rejected (`provider-rejection`), its orders are free and its wallet credit goes back. If the
  search fails, nothing ends. Checkout Sessions do not end this way.
- Otherwise the payment is looked for: a payment intent by its `metadata.payment_id`, a
  Checkout Session among those made around the time Stripe was first asked, and only once
  those 15 minutes are over. What is found counts however late it is, and while an evidence
  window is open. Two sessions for one payment (`stripe-unreadable`), and a payment captured or
  cancelled for another amount or currency (`creation-unclear`), are left for a person. That
  holds for the answer to the request too: nothing is recorded of it, and the next pass repeats
  the request under the same key.
- The secret a buyer confirms a payment with is recorded from the answer to the request
  itself, and not from a payment that was looked for.
- A payment that was begun in an evidence window is never sent again, and that window's
  journal is not read. It is found if Stripe has it, and otherwise reported with
  `creation-not-repeatable`.
- **A refund is asked for, never looked for first.** The same key goes with it every time, so
  Stripe makes one at most, and none is asked for once that key is 23 hours old.
- What is asked for is what the payment's own facts say goes back through Stripe: the refund
  without the part that returns to the wallet.
- **A refund that an order's cancellation or a support case reserved** (`refund-effect`) is
  marked as handed to Stripe when Stripe has it. When Stripe refuses it for good, holds its
  key for another request, or made it and then failed or cancelled it, the operation ends and
  waits for an operator, who can resume it under a new key. After anything else it is put off
  for 5 minutes, then for twice as long each time, up to an hour.
- What is recorded of a request that ended in no refund is this job's own words and at most
  Stripe's code. Stripe's message is not kept.
- A refund for a fraud warning (`early-fraud-refund`) ends when Stripe has it, whatever its
  status there. What becomes of it reaches Payments through Stripe's report.
- Refunds and detached methods go on while an evidence window is open.
- **Amount and currency must match.** Nothing is recorded of a payment for which Stripe
  collected something else (`capture-mismatch`), or that it cancelled and names with another
  amount or currency (`cancellation-mismatch`). A cancellation that names no amount counts. Such
  a payment is reported in every pass, and an operation that depends on it stays pending.
- A payment that failed and was then captured is recorded as captured only if no other
  payment is open for its orders, and it holds them again.
  Ordering is told that such a payment was captured and could not be recorded, so an order the
  buyer paid something for is never cancelled for its deadline.
- Nothing that was ever captured is recorded as failed.
- Who bears a dispute of a payment is recorded only when that changes.
- Pending and failed payments take turns, and those that were looked at longest ago go
  first. The same holds for the operations.
- Each thing is claimed for two minutes as its turn comes.
- Payments are read from their facts, never from their page, which can be behind.
- Facts that cannot be read, a stream that somebody else keeps locked, and a reservation
  that cannot be retired concern one payment. It is reported and the pass goes on.
- Stripe has ten seconds for each call, and a redirect is refused.
- The parts of a pass start on nothing more after 10, 15, 35 and 45 seconds, so that each has its
  turn within the 60 a pass may take, and what a pass does not come to goes first in the next
  one. Running out of time (`time-spent`) counts as no failed attempt.
- Settlement's readers find what became of a wallet hold at their next poll, unless another job or
  group on the host already wakes them for Settlement.

### Where it differs from the incumbent

- A payment that a webhook settled while this job looked for it ends its operation at once.
  The incumbent leaves that to its next pass.
- A creation that is settled after three failed attempts is not reported once more.
- An operation of a payment that does not match stays pending. The incumbent ends it and
  reports the payment.
- Of the earlier operations only the two that create a payment are settled by how the payment
  stands. The others stay pending with `operation-unconfirmed`, and Stripe is not asked about
  their payment.
- A payment method that Stripe still shows attached after it was detached stays pending
  (`still-attached`).
- The incumbent has code to keep a payment method that a reconciled payment saved. Its Stripe
  gateway never reports one there, so this job has none. The webhook keeps it, as before.
- Two Checkout Sessions for one payment are reported as `stripe-unreadable`. The incumbent takes
  that for none. Neither records or repeats anything.
- Stripe has ten seconds for a payment's whole list of refunds, and not for each page of it.
- The two take up what is due in different orders.

## When a pass dies

No transaction is open while Stripe is asked, and each is on one database. Payments and
Settlement therefore never change together.

- **While Stripe creates a payment, refunds one or detaches a method.** Nothing is recorded,
  and the claim of that one thing runs out after two minutes. The next pass sends the same
  request with the same key, which Stripe answers with what it did the first time. A method
  is looked at first, and detached only if it is still attached.
- **After a payment is recorded and before Settlement is told.** The operation stays pending,
  so the next pass tells Settlement that the hold expires, or has it release the hold of a
  payment that was declined.
- **After Settlement released a hold and before Payments wrote that down.** The reservation
  stays `release_pending`. The next pass asks again, and Settlement answers that the hold is
  gone.
- **After an announced payment is marked failed.** Its orders are free at once. The credit held
  for it follows in the next pass at the latest.
- **A worker that loses its lease** while Stripe does something still records what came of it,
  and then stops. Another worker that starts meanwhile leaves alone what is claimed.

## Evidence and cutover

`../../../../tests/payment-reconciliation-native-runner-parity.db.test.ts` runs the job, as the Payments API
builds it for the worker (`payments_reconciliation_runner_parity`, an example there),
against the incumbent over copies of the deployed Payments and Settlement schemas, with one stand-in for
Stripe on the same machine. It compares every row of every table, the facts, the run row, the
schedule, and every request with its key, body and API version. It covers payments that
settled, failed, are under way, were cancelled, do not match or are unknown to Stripe; a
Stripe that refuses, hangs up, answers nonsense or takes too long; webhooks that arrive
during a call; creations of every kind; refunds of every kind and detached methods; passes that are killed
before and after each database, or lose their lease; two workers at once; open evidence
windows; disputes whose report never arrived; and handover in both directions. What the two do differently is run natively alone.

Nothing here was tried against Stripe itself. The stand-in filters Checkout Sessions by their
time of creation as the job expects. If Stripe answered with none, a payment whose 15 minutes
are over would be reported and left for a person, and not made twice.

The host binds Payments, Settlement and the control plane. The Payments role needs:

- SELECT on `payments_payment_pages`, `payments_payment_orders`, `payments_refund_pages`,
  `payments_saved_checkout_instruments` and `payments_revoked_agent_grants`
- SELECT and UPDATE on `payments_payment_creation_reservations`,
  `payments_provider_operations`, `payments_order_cancellation_refund_effects` and
  `payments_support_refund_effects`
- SELECT, INSERT and UPDATE on `payments_work_claims` and
  `payments_provider_idempotency_keys`
- SELECT and INSERT on `payments_reconciliation_runs` and `payments_provider_webhook_events`
- SELECT on `payments_wallet_funding_pages`
- SELECT and INSERT on `event_store_events`, with USAGE on its position sequence
- SELECT, INSERT and UPDATE on `event_store_streams`

The Settlement role needs SELECT on `settlement_wallet_spend_holds` and the same on the two
event store tables. The control role needs SELECT on `evidence_window` besides what every
scheduled job needs.

Before the cutover, look for pending `dispute-evidence-submit` operations and for payments
whose amount or currency differs at Stripe: a person has to settle both. Confirm also that
the worker's pods reach Stripe directly, since the host uses no proxy.
