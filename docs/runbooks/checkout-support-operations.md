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

A payment that failed leaves the list once all of its money is refunded at the
processor: both sides then agree that nothing was paid. A disputed charge stays
on the list.

Added funds have their own items: `funding-provider-amount-mismatch` is reason 3
and `funding-provider-money-returned` is reason 4 for an account balance top-up.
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
