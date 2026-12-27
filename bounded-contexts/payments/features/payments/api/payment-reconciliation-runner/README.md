# Payment reconciliation

Finds out from Stripe what became of a payment, and records it in Payments. The opt-in
`native-postgres` feature has `reconcile_order_payment_before_deadline`, which Ordering's
`ordering.payment-deadline-sweep` asks before it cancels an order: whether one of the order's
payments was captured after all, or can still be. It is not a job of its own, and the worker's
`payments.reconciliation` still runs in TypeScript.

It looks into every payment that Payments links to the order, and into the one Ordering names, and
answers with one of these:

- `Captured`: one was captured, and Payments has recorded it.
- `CaptureNotRecorded`: Stripe collected one that Payments cannot record.
- `StillOpen`: Stripe is still handling one, and nothing can end it.
- `Unreachable`: Stripe answers nobody now, so nothing more was asked of it.
- `NotCaptured`: none was captured, and none can be any more.
- `Unclear`, with a short code for the first thing that kept a payment uncertain.
- `Unasked`: the pass had no time left to look into all of them.

## Rules

- **A payment that can still be completed is ended first.** Stripe expires a Checkout Session and
  cancels a payment intent. Neither request carries a key, as the incumbent sends them, and neither
  is believed: Stripe is asked once more how the payment stands, and only that counts.
- Nothing is ended while an evidence window is open, nor in the first 15 minutes of a payment that
  Ordering has not heard of, whose order can still get more time.
- **Only a whole capture is recorded.** A payment for which Stripe collected another amount or
  currency, or of which it returned something before anybody recorded it, stays as it is. So does
  one that belongs to another payment, reference or processor.
- A payment that failed here and was collected at Stripe after that is recorded as captured only
  when its orders have no other payment that holds them and it used no wallet credit, which went
  back to its buyer when it failed.
- One that failed here and that Stripe returned in full leaves nothing to record.
- Nothing that was ever captured is recorded as failed or cancelled.
- Who bears a dispute of a payment is recorded only when that changes.
- Payments are read from their facts, never from their page, which can be behind.
- Stripe has ten seconds for each call, and a redirect is refused. Nothing is asked of it after 45
  seconds of the caller's pass, and no answer to a question is awaited after 55.

No transaction is open while Stripe is asked, and each is on Payments' database alone. What Stripe
said is recorded against the payment as it stands by then. When a pass dies in between, nothing is
recorded, and the next one finds the payment at Stripe as it stands then.

## Evidence

`../../../../../ordering/features/orders/api/payment-deadline-native-runner-parity.db.test.ts` runs
this with Ordering's job against the incumbent. The README of that job's runner says what it covers
and which rights the Payments role needs.
