# Payments Bounded Context

## Purpose

Payments owns money movement with external payment rails and buyer-facing charges and refunds.

## Owns

- Payment intent and authorization
- Capture
- Refund
- Payment processor references
- Marketplace checkout fee quotes and payment snapshots
- Marketplace sales fee snapshots supplied by Ordering
- Shipping rebate calculation inputs at checkout and refund time
- Buyer-paid share refunds for self-service purchase cancellation

Buyer marketplace checkout fee policy is documented in [Marketplace Checkout Fee Policy](./docs/marketplace-checkout-fee-policy.md).

## Does Not Own

- Internal seller balance ledger
- Payout scheduling
- Order line modeling

## Ubiquitous Language

Payments terminology is defined in [GLOSSARY.md](./GLOSSARY.md).

## Core Aggregates and Process Managers

- Payment
- Refund
- Payment Reconciliation Attempt

## Incoming Dependencies

- Ordering for order references and frozen seller economics snapshots
- Fulfillment for issue signals that justify refunds

## Operations

Stripe runtime configuration, webhook setup, smoke tests, and incident workflows live in [Money Operations](../../docs/runbooks/money-operations.md).

### Retrying a Payment

`POST /api/marketplace/account/checkout/recover` names a payment after the buyer, orders, currency, wallet credit
and payment method. If that payment is open, paid or its creation is uncertain, repeating the request finds it.
If it failed, was refused or was cancelled, the next request starts one new payment named after the one that ended,
so a buyer can retry while the orders can still be paid and the limits below allow it.

Before Payments starts another payment for orders that already had one, here or through `POST .../account/payments`, it
closes their declined payments at the processor, because the buyer may still have one of those pages open. If the
processor cannot say that one is over, the request answers `payment_creation_in_progress`, or `payment_start_ambiguous`
for a new card confirmed on the page, and starts nothing.

### A Declined New Card

When the processor declines the card entered at **Pay now**, its answer names the payment it made, so Payments attaches
that payment and records it as failed in the same request. If the answer is lost, the webhook or the scheduled check
records it the same way. The buyer then sees the failed payment and can retry it. Settlement releases the wallet credit
from the failed payment's event, and paying again cancels the failed payment without changing why its credit came back.
An answer that does not name this payment settles nothing: the payment stays uncertain and nothing is sent again.

A declined saved card ends the same way when the webhook or the scheduled check records the decline before the answer is
handled. When the answer comes first, or the scheduled check gets it by asking again, the payment is recorded as
rejected (`payments.payment.provider-rejected.v1`). A buyer still waiting for that answer has the request refused.

### A New Card That Was Never Sent

Payments records the payment, reads the card token from the processor and only then marks the payment as sent. If the
token cannot be read, it is read once more. If that fails too, nothing was sent: the same request records the payment as
rejected, releases the wallet credit and answers `payment_creation_rejected`. If the request stopped before that, the
scheduled check rejects the payment as soon as the request's claim has run out, which is after one minute. A request
that comes back later can no longer send. The buyer can press Pay again in the same checkout, and the next payment is
named after the one that was not sent. A payment that was marked as sent stays uncertain, as described above.

### A Request The Processor Refuses As Invalid

A payment names the types its method can have: a saved bank account only `us_bank_account`, a saved card `card` and
`link`. When the processor still refuses the request as invalid (a 400 `invalid_request_error` that names no payment),
no payment was made. The answer ends the payment only while the request that recorded it still holds its claim, because
nothing else can have sent it then. The payment is recorded as rejected, the wallet credit is released, the request
answers `payment_creation_rejected` and the buyer can pay for the same orders another way.

Once the scheduled check has taken over, an earlier send may have gone unanswered. For a saved method the check sends the
same request again, and when that is refused it looks for a payment at the processor before it ends this one. It leaves
the payment open while the first request can still be on its way or the processor does not answer. A payment whose
refusal gave no usable reason ends two hours later, once the processor's search still finds nothing. Payment sessions
stay open in that case.

### Card-Decline Admission

`POST /api/marketplace/account/payments` and `POST /api/marketplace/account/checkout/recover`
share the `payments.card-decline.fingerprint` window across Payments replicas and restarts.
The default is five declines per hour, with the existing rate-limit environment overrides.
The window starts at the first recorded decline, not a wall-clock boundary. Attempts already
in flight are not cancelled; unknown or blank fingerprints retain their existing behavior.

A known fingerprint at the limit returns the existing `429 rate_limited` response and
`Retry-After` header. If shared admission storage cannot be read, both endpoints return
`503` with `error.code = payment_decline_limit_unavailable`; no new provider call is made.
Other validation errors remain `400`.

Parsed card-failure webhooks commit a receipt keyed by processor and event ID together with
the fingerprint counter before payment handling. Matching retries resume payment handling
without another increment; conflicting facts fail without acknowledging the webhook.
The existing transactional inbox completes with payment handling, never at counter commit.
Reconciliation does not record declines. Counters store one-way fingerprint digests; receipts
store one-way fact digests, not provider payloads. Neither digest is logged.

Startup installs additive, ledgered tables. Each distinct recorded decline removes at most
100 expired counters through the expiry index. Receipts remain durable so late retries cannot
be counted again; cleanup never deletes active windows. No cache infrastructure or local
counter fallback is used.

## Outgoing Integration Events

- `PaymentAuthorized`
- `PaymentCaptured`
- `PaymentFailed`
- `RefundIssued`
- `RefundFailed`
- `PaymentReconciliationRecorded`

## Invariants

1. Payments owns PSP-facing state and references.
2. External money movement and internal balance accounting are separate models.
3. Payments determines whether a buyer was charged or refunded successfully.
4. Payments may carry marketplace checkout fees and rebate inputs, but Settlement owns ledger postings.
5. Self-service purchase cancellation refunds include the cancelled order total plus the allocated Marketplace Checkout Fee.
6. A processor write that gets no answer has an unknown outcome. Only a refusal from the processor records a failure; everything else is repeated with the same idempotency key.
7. A refund's id is derived from the cancelled order, support request or remedy it belongs to, so every delivery of that fact names the same refund.
8. The processor can still capture a payment after it reported a failure, and Payments then records the capture. It waits for an operator instead while the orders have another payment, or when the payment used account balance, which went back to the buyer at the failure.

## Tests

Run `pnpm --filter @chase-sets/payments run test:watch` for the sub-second watch-mode inner loop. Run `pnpm --filter @chase-sets/payments run test` before opening a PR.

## Platform-Covered Resolutions

For platform-covered resolutions (epic #5210), Payments executes the authorized refund
exactly once and carries the remedy, coverage, and allocation references through to
Settlement — it never decides who pays. It owns `refundId`; the refund idempotency key
derives from stable domain ids (`remedyId`/`coverageId`), not request timing. Ownership,
stable ids, and versioned contracts are ratified in
[ADR 0022: Platform-Covered Resolution Ownership and Contracts](../../docs/adr/0022-platform-covered-resolution-contracts.md).

- **Consumes** — `support.support-request.refund-released.v1` (carries the allocation,
  refund amount, and coverage reference; Payments validates amount/currency against the
  authorized remedy and rejects platform-funded input lacking a coverage reference).
- **Publishes** — its refund completion fact carrying the `remedyId`/`coverageId`/
  allocation causation consumed by Settlement and Support (contract shape landed by #5215).

## Open Extraction Candidates

- Fraud review can be extracted later if authorization risk becomes a distinct workflow.
