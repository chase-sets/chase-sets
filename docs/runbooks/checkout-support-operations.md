# Checkout Support Operations

This runbook covers the support workflows for the Shopify-simple Buy Cart and
Sell List checkout: stuck checkout, payment dispute, missing or failed
downstream handoff, and refund request scenarios.

Use this together with:

- [Checkout Fresh-State Release](./checkout-fresh-state-release.md)
- [Money Operations](./money-operations.md)
- [Support Operations Readiness](../../bounded-contexts/platform-operations/docs/support-operations-readiness.md)

## Ownership Boundaries

- Checkout owns pre-confirmation readiness, optimization, checkout session,
  confirmation, pending downstream handoff, and support-safe checkout reference
  state.
- Platform Operations owns structured support requests, the support operations
  queue, evidence, responses, escalation, resolution, close, and cancel
  lifecycle.
- Payments owns payment status, payment failure classification, refund effects,
  refund ids, payment disputes, and provider callback reconciliation.
- Settlement owns seller proceeds holds, hold release, payout hold/reversal, and
  wallet-ledger consequences.
- Ordering and Fulfillment own committed order, shipment, label, and fulfillment
  facts. Support may reference those facts, but must not create them or mark
  pending handoff as committed.
- Notifications owns customer communication delivery. Support may require
  notification evidence, but notification failure does not make Support the
  delivery source of truth.

Do not open a fake order or sale support request for a checkout that has not
confirmed. If no order source exists yet, treat the case as Checkout-owned
recovery or checkout incident triage using the support-safe checkout reference.

## Safety Rules

- Use only support-safe references in tickets, screenshots, GitHub comments, and
  support notes. Do not paste raw checkout session ids, account ids, emails,
  addresses, provider payloads, card or bank details, full URLs, cookies,
  after-write receipts, or sensitive risk signals.
- Never route a customer to the dense legacy checkout, old checkout links, old
  session payloads, migration/backfill helpers, hidden repair, or dual-write
  behavior.
- Items without fulfillment assignment stay in cart, Sell List, or the
  conditional pre-checkout readiness step. Support must not ask Checkout to
  assign fulfillment inside the payment form.
- Optional fulfillment savings optimization is pre-checkout only. If the
  customer accepted or declined optimization, support records that decision as a
  readiness fact and does not reopen optimization inside checkout.
- Support records pending downstream handoff as pending. It must not tell a
  buyer or seller that order, sale, label, payout, settlement, notification, or
  account-history completion happened until the owning context commits it.

## Required Operator Access

- Admin actor with `support.manage`.
- Support operations page: `/support/requests`.
- Support API routes mounted under `/api/marketplace/support-requests`.
- Checkout support lookup API:
  `/api/marketplace/support/checkout-references/:supportReference`.

## Scenario Triage Matrix

| Scenario | First owner | Support flow when an order source exists | Required evidence |
| --- | --- | --- | --- |
| Stuck checkout before confirmation | Checkout | Do not open an order support request; record checkout incident or support note against the support-safe checkout reference. | Checkout recovery state, readiness snapshot status, dashboard link, no-side-effect evidence. |
| Stuck checkout after confirmation but before downstream commit | Checkout plus downstream owner | Use `payment-problem`, `seller-cannot-fulfill`, or `shipping-label-or-tracking` only when the committed order source exists. | Confirmation id/reference, pending handoff status, owning-context status, support-safe reference. |
| Payment failure, dispute, or duplicate charge concern | Payments | `payment-problem` for active payment issue; `refund-status` for existing refund follow-up. | Payment-owned status, support-safe provider category, refund/dispute reference when available, no raw provider payload. |
| Missing or failed order/sale/account-history handoff | Checkout plus Ordering or Settlement | Open the narrow flow that matches the committed order issue; otherwise keep pending handoff as a Checkout support-safe lookup. | Confirmation id, Marketplace handoff id, downstream pending/failed/recovered status, no synthesized completed fact. |
| Seller cannot fulfill after order creation | Fulfillment plus Support | `seller-cannot-fulfill`. | Seller attestation, order source, fulfillment status, settlement hold evidence. |
| Label, tracking, or carrier problem | Fulfillment plus Support | `shipping-label-or-tracking`. | Tracking or label problem summary, carrier status if available, no raw provider payload. |
| Buyer asks for refund | Payments plus Support | `refund-status` for status; product issue flow for new evidence; refund-producing resolution only after support review. | Buyer `sup_` request id, Payments `sre_` refund effect id, Payments `rfd_` refund id, Settlement `hold_` id and hold-release evidence. |

## Stuck Checkout Procedure

1. Ask for the support-safe checkout reference, not a URL or raw session id.
2. Look up the reference in the Checkout support lookup API and check whether
   the customer reached confirmation.
3. If not confirmed:
   - verify the checkout-visible state is review, preparing, stale recovery,
     disabled, or permanent recovery;
   - verify no payment, order, label, payout, settlement, notification,
     account-history, Marketplace handoff, refund, void, or reversal side
     effect was attempted;
   - route the customer back to Buy Cart, Sell List, or readiness recovery when
     the state is stale, blocked, or unresolved;
   - capture dashboard evidence if the state indicates a service incident.
4. If confirmed but downstream handoff is pending:
   - keep the customer-facing status pending;
   - inspect the Checkout confirmation/handoff evidence first;
   - escalate to Ordering, Fulfillment, Settlement, Payments, or Notifications
     only for the specific downstream status that is failed or delayed.
5. Do not open an order support request until an order source exists. If an
   order source exists, choose the narrow support flow from the triage matrix.

## Payment Dispute Or Failure Procedure

1. Confirm there is a committed payment or payment attempt owned by Payments.
2. Open `payment-problem` when the customer needs active payment investigation.
3. Open `refund-status` only when a refund already exists or support is
   tracking a refund-producing resolution.
4. Attach support-safe payment status and provider category. Store Stripe
   object ids, dashboard screenshots, and raw provider details only in the
   private evidence workspace.
5. If support resolves with a refund-producing resolution, verify the Payments
   support-refund effect row and Settlement hold/hold-release evidence before
   closing the request.

## Unpaid Order Past Its Payment Deadline

Operations Attention lists an order as `Unpaid order` 15 minutes after its
payment deadline, and as critical after a day. The order keeps its stock until
Payments answers that nothing was captured and nothing can be. Ordering checks
overdue orders every minute and picks up where it stopped, so there is nothing
to retry by hand.

1. Find the order id in `deferredOrders` of a recent
   `ordering.payment-deadline-sweep` worker result, which gives the reason. One
   result covers up to 100 orders and can end early, so look through the last
   few when the order is not in the newest one.

   The processor captured a payment for these orders. A reason that is gone a
   few minutes later needs nothing. If it stays, do not cancel the order or ask
   the buyer to pay again:
   - `capture-not-recorded`: Payments could not record the capture. Some or all
     of the money may have been returned since, so find the reason under
     "Captured Payment That Payments Does Not Record" below first.
   - `capture-not-received`: Payments recorded the payment and Ordering has not
     received it. Check that Ordering's payment capture reaction is running and
     has no blocked stream for the payment.
   - `capture-not-applied`: Ordering received the payment and the order still
     waits for it. Check the same reaction for a failure on the order.

   These orders are not known to be paid:
   - `payment-open`: the processor is still handling the payment. A bank debit
     can take days. Leave the order alone. Ordering asks again after 15 minutes,
     or at once when the payment changes.
   - `processor-unreachable`: the processor does not answer. Check its status.
     Orders without a payment are still cancelled meanwhile.
   - `payment-unverified`: Payments cannot say yet what happened to a payment.
     Check unresolved payment creations first.
   - `cancel-failed`: nothing was or can be captured, but cancelling the order
     failed. Ordering tries again on a later pass. If it stays, escalate to
     Ordering with the order id.
2. Cancel the order through support only when Payments confirms that the
   processor holds no payment that can still be captured.

## Order Creation That Stopped

A checkout reserves the seller's order slot, the buyer's share of purchase limits
and the listing's quantity just before its orders are saved. When that stops part
way and the buyer does not try again, Ordering releases all of it after about half
an hour, and the buyer can still confirm the checkout later.

The `ordering.interrupted-order-release` worker result counts what it did. `kept`
are creations that still run or that saved an order. `failed` are tried again on a
later pass. Where the native host runs the job, `kept` is `due` less `ran` and less
the checkouts it names. If either stays above zero for an hour, escalate to Ordering. Do not
delete claims or reservations by hand.

## Captured Payment That Payments Does Not Record

The processor captured the buyer's money and Payments has not recorded the
capture. The results of the `payments` reconciliation runs
(`payments_reconciliation_runs`) list the payment with one of the reasons
below. Nobody is notified, so read the attention items of the recent runs.
Payments that failed take turns, so one can be missing from the latest run and
appear in the next ones. Do not ask the buyer to pay again.

1. "This payment was captured after it failed and its orders have another
   payment." Find the other payment of the order. If that one ends without a
   capture, a later pass records this one by itself. If both are captured, the
   buyer paid twice: escalate to Payments to return one of them.
2. "This payment was captured after it failed and its account balance was
   returned to the buyer." The capture covers only part of the order. Escalate
   to Payments.
3. "Provider reports a different captured amount or currency for the payment."
   Compare the amount received at the processor with the processor amount of the
   payment. Escalate to Payments to return the money or settle the difference.
4. "Provider returned some or all of the captured money before the capture was
   recorded." The charge at the processor has a refund or a dispute. Do not ship
   the order while the payment is listed. Escalate to Payments with the refund or
   dispute reference; a dispute that was won still shows here. The list has no
   way to settle a payment that did not fail, so it stays listed after the
   answer.
5. "Payment creation or wallet acknowledgement is unresolved after three
   reconciliation attempts." The processor's answer to the first request is
   missing, or what it holds does not match the payment. Find the payment at the
   processor by its payment id and compare amount, currency and refunds as in 3
   and 4.
6. "Provider reports a different amount or currency for the cancelled payment."
   Nothing was captured under this answer, but the cancelled payment at the
   processor is not the one Payments asked for. The payment and its orders stay
   as they are. Compare amount and currency as in 3 and escalate to Payments.

A payment that failed leaves the list once all of its money is refunded at the
processor: both sides then agree that nothing was paid. A disputed charge stays
on the list.

Added funds have their own items: `funding-provider-amount-mismatch` is reasons 3
and 6 and `funding-provider-money-returned` is reason 4 for an account balance
top-up.
Nothing was added to the balance.

## Missing Or Failed Downstream Handoff Procedure

1. Start from Checkout confirmation/handoff evidence:
   - confirmation reference;
   - readiness snapshot/version;
   - reviewed line/action keys;
   - Marketplace handoff id;
   - downstream status fields.
2. Classify the state as pending, committed, failed, recovered, held, reversed,
   or deferred.
3. For pending state, keep support copy pending and do not open a completed
   order/sale/label/payout support claim.
4. For failed state, route to the owning context:
   - Ordering for committed order/history failures;
   - Fulfillment for label, tracking, carrier, or package failures;
   - Settlement for payout, hold, or wallet failures;
   - Payments for payment, refund, dispute, or duplicate-charge failures;
   - Notifications for missing or duplicate customer communication.
5. Record the support-safe reference and owning-context evidence. Do not repair
   by creating a dense checkout fallback, old receipt row, hidden migration, or
   manual dual write.

## Refund Request Procedure

1. Confirm the order source exists and the requester is the buyer, seller, or
   support actor allowed by the support flow.
2. Use the product issue flow when the refund request needs buyer/seller
   evidence, such as not received, not as described, damaged, wrong product, or
   missing products.
3. Use `refund-status` when the refund already exists and the customer needs
   status.
4. For a refund-producing support resolution, capture:
   - buyer `sup_` support request id;
   - Payments `sre_` refund effect id;
   - Payments `rfd_` refund id;
   - Settlement `hold_` id;
   - separate Settlement hold and hold-release evidence references;
   - support notification evidence.
5. Keep the support request open until Payments and Settlement evidence is
   attached or an approved deferral path is recorded.

## Returned Item When There Is No Refund

Use this when a returned item is with the seller and support decided against a
refund. The item is still the buyer's: they paid for it and got no money back.

No page records a decision against a refund yet. Until one does, the case keeps
saying that support has to decide, so tell both people the decision and the
reason by email, and leave the refund unreleased. A resolved or closed case takes
no support notes either: keep the steps below in the same email thread.

1. Settle who pays the postage, and give both people the reason:
   - The buyer pays by default.
   - The seller pays if the refund was refused because of the seller's mistake.
   - Chase Sets pays if it was refused because of our mistake. No page buys
     this label, so take the cost to a platform lead before you promise it.
2. Ask the seller to offer the item back, and to keep it until the buyer has
   answered.
3. Tell the buyer that the item is still theirs and who pays the postage. Ask
   whether they want it back.
4. If they do, whoever pays buys a tracked label to the buyer's address. Send a
   label the buyer bought to the seller. Never use the return's old label, and
   don't take the postage from a refund or a wallet.
5. Keep the seller's answer and the tracking number in the email thread.
6. If the seller refuses, or says the item is gone, look at the refund again.
   Don't leave the seller with both the item and the money.
   - While the case is resolved and not closed, propose the refund under Remedy
     lifecycle, with the seller paying for it.
   - Once the case has closed, no page can change its decision. Escalate to a
     platform lead with the case reference, and don't refund by hand at the
     payment processor.

There is no fixed time for the seller's offer or the buyer's answer. If either
goes quiet, take the case to a platform lead instead of deciding on your own.

## Refund Waiting On The Payment Processor

A refund from an order cancellation or a support resolution is recorded before
the payment processor is asked for it. Its amount does not change afterwards,
and neither does its processor idempotency key unless an operator resumes it
under a new recorded one. Payments keeps submitting that same request until the
processor answers.

Never refund one of these by hand at the processor. A refund made there carries
none of the references Payments matches on, so the buyer would be paid while
the seller reversal, the Settlement hold and the order's refund record stay
open. Resume the recorded refund instead (step 4).

1. Read the refund effect row for the order
   (`payments_order_cancellation_refund_effects` or
   `payments_support_refund_effects`):
   - `processing` with `attempts` at zero means the refund is reserved and the
     processor has not been asked for it yet. Where the native host decides
     refunds, a Payment reconciliation pass asks within about 30 seconds, or
     else the next regular one: those are 5 minutes apart, longer while a
     release replaces the worker. Nothing needs doing in
     the first 15 minutes. After that, look at the latest row of kind
     `payments` in `payments_reconciliation_runs`. When it is older than 15
     minutes the job is not running, so look at the worker. When it is newer,
     read its attention items, and escalate if none of them names the refund.
     The alert `payments-refund-not-sent` fires for such a refund 20 minutes
     after it was reserved or resumed, and its staging twin is a warning. It
     reads `chase_sets_payments_refund_waiting_seconds`, where stage `reserved`
     is the age of the oldest one. That also counts a refund a pass has claimed
     (`attempts` above zero) without recording how the try ended, because the
     pass may have hung or died before it. The worker takes the reading every
     minute, outside its jobs. When `payments-refund-waiting-unread` fires
     instead, a worker has not been able to take it, or its metrics do not
     arrive: look for
     `platform-worker.waiting-refunds.unread` in its log and at its connection
     to Payments' database, and read the effect rows by hand meanwhile. What
     that worker last reported goes on rising until it reads again, also after
     the refund was sent.
   - `processing` with `attempts` above zero and a `last_error` means the
     processor was asked and has not confirmed the refund yet. Payment reconciliation submits it again, a
     little later each time (5 minutes at first, an hour at most).
     `payments_work_claims.last_error` for the operation holds the last
     failure. Nothing needs doing, and the buyer has been told nothing. The
     oldest of these is the same metric's stage `asked`, which has no alert.
   - `awaiting-source` means the refund has not been decided yet, because
     Payments had not read the order or its payment when it was asked for.
     Nothing is reserved and nothing has been sent. See step 11. It also means
     that the payment is disputed: the refund is decided once the bank has
     decided the dispute, and `failure_message` says so.
   - `refund-requested` means the processor has the refund.
   - `manual-review` means the refund is parked: Payments stopped submitting
     it and it waits for an operator. `failure_message` says why and
     `attempts` says how often it was submitted.
2. A refund is parked in four cases. Every Payment reconciliation run reports
   each parked refund as the attention item `payments:refund:<rfd_ id>` until
   it is resolved, and its provider operation row is `failed` with the same
   reason. A run lists at most 100 parked refunds and then adds one item that
   says how many more are waiting.
   - Refused: the processor answered that it will never make this refund as
     sent, for example because the charge is already refunded or disputed. The
     refund is recorded as failed and the buyer is emailed that it failed.
   - Failed after it was accepted: the processor took the refund and then
     failed or cancelled it, so the money did not reach the buyer. A refund not
     yet recorded as issued is recorded as failed and the buyer is emailed. A
     refund already recorded as issued stays as recorded; see step 7. Either
     way a `payments_reconciliation_runs` row of kind
     `refund-processor-failure` holds the processor's reason code when it
     gave one.
   - Key held for another request: the processor answered that it holds the
     refund's request key for different contents, so it will never take this
     request under that key. No outcome is recorded and the buyer is not
     emailed.
   - Unresolved: no answer was confirmed within 23 hours, after which the same
     request can no longer be repeated safely. Processor outages, timeouts,
     rate limits and access faults only ever end here. No outcome is recorded
     and the buyer is not emailed. The processor stores its first answer to a
     request key and repeats it, including a server error (5xx) and a
     rejection that is not final, such as a processor balance too low for the
     refund. A refund whose first answer was stored this way therefore gets
     that answer on every submission, also after the cause has gone, waits
     out the 23 hours, and then needs a resume, which gives it a new key.

   The reasons Payments records for a submission that did not complete
   (`failure_message`, `payments_work_claims.last_error`, attention items and
   the `payments.refund-failed` event) are its own fixed sentences, each
   ending in one of `processor-refused`, `processor-key-conflict`,
   `processor-no-answer`, `processor-unavailable`, `processor-access`,
   `processor-balance`, `processor-rejected` or `request-failed`, followed by
   the processor's own error code when it gave one. The processor's message
   text is not recorded.
3. Payments keeps the recorded amount reserved on the payment while the refund
   is parked, so later refunds for the same order cannot exceed what the buyer
   paid. When the payment also used wallet balance, the processor is asked only
   for what it charged and the rest goes back to that balance
   (`balanceCreditRefundAmount` on `payments.payment-refund-requested`).
   `requested_amount` shows both parts together, and the processor holds only
   its own. The wallet part is credited when the processor's part completes, so
   a parked refund holds both. Do not credit it with a Wallet Adjustment:
   finishing the refund would credit it a second time. A refund with no
   processor part has no provider operation, never waits here and is complete
   as soon as it is recorded. If the processor can never pay its part, the
   refund stays parked with both parts held: escalate to the Payments owner.
4. To finish a parked refund, an operator holding `support.remedies.retry`
   calls `POST /api/marketplace/admin/refunds/<rfd_ id>/resume` with a JSON
   body `{"reason": "<why it is being resumed>"}` of at most 500 characters.
   Without a reason the call answers HTTP 400 `validation_failed` and does
   nothing. The call sends nothing itself. It asks the processor which refunds
   it holds on the payment, then answers with one of:
   - `resumed`: the processor holds no refund for this request, and every
     refund it does hold on the payment is one Payments has recorded. The same
     refund, for the same amount, is back in line and the next reconciliation
     pass submits it. `newIdempotencyKey` is true when the first key could not
     be reused: the processor refused the request, failed the refund, holds
     the key for another request, or the key is older than 23 hours.
   - `at-processor`: the processor already holds this refund for the recorded
     amount. The waiting records are closed and nothing is sent. The refund
     completes when the processor's report arrives. If it has not arrived
     after an hour, Payment reconciliation asks the processor and lists the
     refund; see step 12.
   - `completed`: the refund was already recorded as issued and the processor
     still holds it; the waiting records are closed.
   - `not-parked`: there was nothing to resume.
   - HTTP 409 `refund_processor_state_unknown`: the processor could not
     confirm what it holds, or listed a refund on the payment in another
     currency or without one. Nothing changed, and the refund stays parked.
     Try again later. If the answer stays the same, look the payment up at the
     processor and escalate to the Payments owner.
   - HTTP 409 `refund_processor_unrecorded_refunds`: the processor holds a
     refund on this payment that Payments has no record of, for example one
     made by hand at the processor. Payments matches each refund the processor
     holds to a recorded refund by its processor reference or its refund id,
     never by amount alone. One that matches nothing may already have paid
     this refund, so nothing is sent for the payment. Nothing changed.
     Escalate to the Payments owner and do not retry until it is explained.
   - HTTP 409 `refund_processor_mismatch`: the processor holds a refund for
     this request that differs from what is recorded. Nothing changed.
     Escalate to the Payments owner.
   - HTTP 409 `refund_failed_after_issue`: see step 7.
   - HTTP 409 `refund_not_resumable`: the refund is recorded but has no parked
     submission to put back in line. Nothing changed. A refund whose status is
     `issued` and that has no `refund-processor-failure` run (step 7) is
     already complete and needs nothing more, for example one with no processor
     part. Escalate any other, for example one that failed under an earlier
     release, to the Payments owner.
   - HTTP 404 `refund_not_found`: no refund is recorded under that id.
5. Each resume of a recorded refund is written to
   `payments_reconciliation_runs` with kind `refund-resume`, together with the
   decision itself: the operator, the reason given, the outcome and the key in
   use. Record the run id on the support request.
6. A refund whose resumed request is refused again is parked again without a
   second buyer email. Do not resume it repeatedly; escalate to the Payments
   owner with the reason from `failure_message`.
7. A refund that was recorded as issued and that the processor then failed has
   had its seller reversal and its order refund recorded although the buyer
   was not paid. It is parked for attention and cannot be put back in line: a
   resume answers `refund_failed_after_issue` while the processor no longer
   holds it. Escalate to the Payments owner with the
   `refund-processor-failure` run. Do not refund it by hand before they answer.
   When the refund was split, its wallet part has already been credited and
   only the processor's part is missing.
8. An order event whose refund cannot be reserved at all, for example because
   the payment has no processor reference, blocks that order's stream in the
   refund effect projection. Correct the cause, then use the blocked-stream
   retry. A refund that only arrived before its payment was captured waits
   as in step 11 and is decided without anyone's help.
9. After a rollback to a release from before this procedure, refunds that are
   still waiting on the processor are not submitted and are not marked
   finished. They continue after the roll-forward. Parked refunds stay
   parked. Refund decisions that are `awaiting-source` are not taken up by
   such a release either, and an event of the same refund that it delivers
   meanwhile can be applied without effect. Before rolling back, let the
   `payments.refund-decisions` job take up what is waiting (step 11 lists
   what is left). If the rollback cannot wait, note the orders that are still
   `awaiting-source`. They are taken up after the roll-forward, and the
   Payments owner then checks each of them for support events delivered in
   between. A refund requested under a release that does not plan a wallet part
   (step 3) is not split by the roll-forward. If it is parked, escalate it to
   the Payments owner. Do not roll back to a release that cannot read a split
   refund.
10. The processor reports a refund it failed through its `refund.failed` and
    `refund.updated` events. Both must be enabled on the Payments webhook
    endpoint; the endpoint check lists an event that is not.
11. A cancellation or support refund is decided from what Payments has read
    of the order and of its payment. While the order, its cancellation or a
    recorded capture has not been read yet, the refund effect projection
    tries the decision again for up to 1.5 seconds. After one such wait in
    vain it does not pause again for 15 seconds. If the decision still
    cannot be made, the event is kept on the refund effect row
    (`waiting_events`, with the row `awaiting-source` when nothing was
    decided for it before) and the projection goes on, so the refunds of
    other orders are not held and a release's projection sync ends normally.
    - The `payments.refund-decisions` job runs as often as Payment
      reconciliation does and tries up to 50 waiting decisions per effect
      table again, longest untried first. A refund it decides is reserved
      then, and the next Payment reconciliation run submits it. The events
      of one refund are decided in the order they were delivered. No one has
      to do anything once `payments-order-input-projection` and
      `payments-payment-projection` have caught up. A wait is never recorded
      as `skipped`.
    - A refund of a disputed payment waits for the dispute's outcome, which
      can take months. It is not listed for attention, and no one has to do
      anything. After a won or withdrawn dispute the job makes the refund on
      its next run. After a lost one the bank has returned the money, so the
      effect ends as `skipped`. If the bank returned less than what is left of
      the payment, or a remedy asked for the refund, a
      `payments_reconciliation_runs` row of kind `refund-after-lost-dispute`
      with `attention-required` says what is still open. A release from before
      this rule skips such a waiting refund, so list the disputed payments
      before rolling back to one.
    - A decision that has waited more than ten minutes is reported by every
      Payment reconciliation run as an attention item of kind
      `refund-effect`, with the order and the reason it waits. The reason
      names the read model that is behind. If that read model has the
      order's or the payment's stream blocked, use the blocked-stream retry
      there; the job then decides the refund on its next run. Payment
      reconciliation lists at most 50 per effect table and adds one item
      that says how many more are waiting.
    - A reason that starts with "The refund could not be reserved" means the
      read models have caught up and the refund itself is refused as things
      stand, as in step 8. It stays listed, with later events of the same
      refund behind it, and no command clears it yet. Escalate to the
      Payments owner. Do the same for a reason that starts with "Deciding the
      refund failed unexpectedly".
    - An effect that is `skipped` with "Captured payment was not found" had
      no capture recorded when it was decided; a payment of a cancelled order
      that is captured later is refunded when its capture is delivered.
12. A refund the processor was handed and whose completion Payments has not
    recorded after an hour is looked up at the processor by Payment
    reconciliation, ten per run, longest unchecked first. Nothing is sent and
    nothing is recorded from the answer. A refund still under way at the
    processor is left alone. The run reports an attention item for the
    refund's provider operation when the processor no longer holds it (also
    when it failed or cancelled it), holds
    it for another amount, or has completed it while its report was never
    applied here; and, once a day has passed, when the processor could not be
    asked or lists the refund in another currency or without one. Escalate each to the Payments owner, who has the processor event
    redelivered or reviews the refund. A further item says how many were not
    checked in that run.
13. Payments makes one refund for a support request. When a platform remedy
    releases its refund and Payments does not make it, a
    `payments_reconciliation_runs` row of kind
    `support-remedy-refund-not-made` with status `attention-required` says so
    once, under the id `rec_remedy_<remedy id without rmd_>`. Its summary
    holds the reason, the remedy's amount, the seller's and the platform's
    share, and the refund the request already has, if any. That refund stays
    as it is, and the remedy stays open on the support request. Do not refund
    the buyer again: compare the two amounts and shares and escalate to the
    Payments owner, who settles the difference with Settlement.
