# Payments Domain Glossary

This glossary defines the canonical terminology for the Payments bounded context.

## Guest Payment Claimability

A guest checkout's Payment can be saved to an account once it is **captured**. The guest claim page reads the Payment after the guest's latest write and offers the claim only then.

## Payment

A **Payment** is the external charge workflow associated with one or more orders.

**Provider-pending** means Payment creation was recorded before the provider request and no correlated outcome has been attached. The original Payment and wallet hold remain in place while recovery determines the outcome. A provider-session attachment publishes the Payment created fact; a proven rejection records failure without publishing that fact.

## Wallet Funding

**Wallet Funding** is the card or US bank debit funding capability, separate from order Payments and Settlement's internal balance accounting.

## Wallet Funding Payment

A **Wallet Funding Payment** is a platform-held card charge or US bank debit with no orders. Its gross charge is the requested prepaid amount plus its Wallet Funding Fee. Payments owns the charge; Settlement owns the resulting Prepaid Balance.

## Wallet Funding Account Limits

The **Wallet Funding Account Limits** are what an account may add given what it already holds and how old it is: the most unspent added money it may hold, the lower limits of a new account, and the **spend wait**, the time after capture before money it added can be spent. Payments owns them as a policy; Settlement applies the spend wait to each new Spend Hold.

## Wallet Funding Fee

The **Wallet Funding Fee** is the non-refundable processing fee quoted from the checkout fee policy for that method and charged on top of the requested prepaid amount.

## Wallet Funding Refund

A **Wallet Funding Refund** returns an exact reserved amount of unspent prepaid money to the original card or US bank account, subject to processor acceptance. Pending or unknown provider outcomes retain their reservation and require reconciliation, not expiry or another refund attempt.

## Refund Creation Refusal

A **Refund Creation Refusal** is the processor's answer that it will never make a Wallet Funding Refund as it was sent: an invalid-request answer with the processor's request id. A timeout, an outage, a rate limit, an access fault, a missing payment and an idempotency fault are not refusals. A refusal alone releases nothing. The Refund Reservation is released only after the processor's complete list of the payment's refunds shows that none was made for it. The creation is never sent again.

## Wallet Funding Refund Failure

A **Wallet Funding Refund Failure** is a Wallet Funding Refund that the processor reported as paid and then failed or cancelled, so the money did not reach the original payment method. Payments publishes it once per refund, after the refund's own fact. Settlement then returns the refunded amount to the Prepaid Balance once. The Wallet Funding Fee is not returned.

## Refund Reservation

A **Refund Reservation** is Settlement's durable authorization of one account, funding, refund, currency and amount. Payments persists the identity before provider submission, commits it after one successful refund fact, and releases it only after definitive terminal non-execution evidence: a refund the processor made and then failed or cancelled before it was paid, or a Refund Creation Refusal with a complete list that holds no refund for it. It is not a refundable-balance snapshot or a Payments wallet write.

## Payment Intent

A **Payment Intent** is the buyer-facing authorization attempt created before capture.

## Deferred Payment Intent

A **Deferred Payment Intent** is a Payment Intent created and confirmed by Payments only after Checkout Pay. The browser mounts the Payment Element against the reviewed quote first and sends Stripe's single-use ConfirmationToken, not card details. Authentication returns to the recorded Payment's status; neither returning nor refreshing confirms again.

## Capture

A **Capture** is the successful completion of a previously authorized charge.

## Refund

A **Refund** is the reversal of captured buyer funds through an external payment rail.

## Payment Disputed

A **Payment Disputed** event records that the payment processor reported a chargeback or dispute against a captured Payment.

Notes:

- Payments owns the processor dispute identifier, lifecycle state, evidence deadline, charge reference, and affected Payment references.
- Settlement consumes this fact to hold pending seller funds, claw back released seller funds, or release chargeback holds when the dispute is won.

## Payment Dispute Evidence

**Payment Dispute Evidence** is the support-safe fulfillment and order proof that Payments submits to the payment processor for a processor dispute.

Notes:

- Payments owns the processor submission state and idempotency key for dispute evidence.
- Fulfillment remains the source of truth for shipment tracking, carrier, delivery confirmation, and shipping address facts; Payments consumes those facts through its own replayable projection.
- A Payment Dispute Evidence unavailable event records that no tracking proof was available from the Payments-owned projection when the dispute evidence workflow ran.

## Payment Fraud Warning Received

A **Payment Fraud Warning Received** event records that the payment processor reported an early fraud warning for a Payment.

Notes:

- Payments owns the processor fraud signal and its normalized buyer, order, and provider references.
- Consumer contexts may hold fulfillment or seller funds from this fact, but they do not reinterpret the processor signal.

## Payment Fraud Review Opened

A **Payment Fraud Review Opened** event records that the payment processor opened a fraud review for a Payment.

Notes:

- Payments owns the fraud review identifier and the affected Payment, buyer, and order references.
- Consumer contexts use this fact to pause dependent workflows while the processor review is open.

## Payment Fraud Review Closed

A **Payment Fraud Review Closed** event records that the payment processor closed a fraud review for a Payment.

Notes:

- Payments owns the normalized processor review outcome.
- Consumer contexts use this fact to release or retain their own holds according to their local rules.

## Payment Liability Shift Recorded

A **Payment Liability Shift Recorded** event records the processor-reported card-authentication liability-shift outcome for a Payment.

Notes:

- Payments owns the 3DS request decision and the support-safe provider outcome.
- Liability-shift facts are used for payment risk review and dispute posture; they do not change Settlement-owned payout-release decisions.
- Risk-based 3DS should be requested only when card-payment risk warrants step-up, not for every checkout. The Card Authentication Policy holds the amounts that warrant it.

## Payment Processor Reference

A **Payment Processor Reference** is the external identifier returned by the payment service provider.

## Marketplace Checkout Fee

A **Marketplace Checkout Fee** is the buyer-side payment-level marketplace fee quoted and confirmed by Payments before payment creation.

## Shipping Rebate Calculation

A **Shipping Rebate Calculation** is the payment-time computation used to reduce the buyer's effective shipping cost under marketplace rules.

## Buyer-Paid Share

A **Buyer-Paid Share** is the portion of a captured payment attributable to one cancelled order, including that order's total and allocated Marketplace Checkout Fee.

Notes:

- Payments owns buyer-paid share refund execution.
- Ordering owns the order cancellation fact.
- Allocation must be replay-safe so a cancellation cannot create duplicate refunds.

## Card Authentication Policy

The **Card Authentication Policy** is the Payments platform policy (`payments.card-authentication`) that holds the two amounts at or above which a card payment requests 3DS step-up.

Notes:

- `highPaymentAmount` is compared with the amount charged to the card. `highSellerExposureAmount` is compared with the largest single seller payout inside the Payment. They are separate rules, and an operator revises each on its own through the Policy Console.
- With no active policy document, both amounts are the policy's compiled default.
- Payment creation reads the policy once, so both rules see the same revision. The Payment records the 3DS request and its reason codes, not the amounts in force.
- 3DS step-up for a fraud flag, an open fraud review or a manual payout review does not depend on this policy.
- Before the account risk source finishes its first replay, while it is being rebuilt, and while it waits to be after a database crash, its rows can be missing. Every card payment then requests 3DS with the reason `account-risk-incomplete`, until the replay finishes.

## Payment Handler

A **Payment Handler** is a UCP-facing declaration of how an external platform can collect or provide a payment instrument that Payments can process.

Notes:

- No Payment Handler is declared today: UCP checkout completion always continues on the web checkout.
- Payments owns payment-handler declaration, instrument validation, and provider references.
- Payment Handlers must keep Chase Sets out of raw card handling unless a future provider contract explicitly changes that scope.

## Shared Payment Token

A **Shared Payment Token** is a provider-scoped payment credential grant from an agent that Payments can submit to a payment processor without receiving raw card credentials.

Notes:

- Stripe Shared Payment Tokens are processed through a PaymentIntent handoff; UCP checkout completion does not submit them headlessly.
- Payments stores the resulting processor payment reference and metadata, not the token as durable customer payment data.

## Saved Checkout Instrument

A **Saved Checkout Instrument** is Payments-owned metadata for a reusable provider payment credential or token reference that Checkout can present during review without seeing raw card or bank details.

Notes:

- Checkout may compose Saved Checkout Instrument labels and selected payment-method category.
- Payments owns credential readiness, provider references, confirmation requirements, and any token exchange.
- A missing Saved Checkout Instrument keeps checkout on the trusted payment-step path.

## Provider Customer

A **Provider Customer** is the Payments-owned mapping between a Chase Sets account and a payment processor customer identity used for reusable payment credentials.

Notes:

- Payments creates and stores Provider Customer references before saving or charging stored payment methods.
- Checkout may request a Saved Checkout Instrument by Chase Sets id, but Checkout must not call provider customer APIs or receive raw provider payment method ids.
- Provider Customer records store provider references and support-safe audit metadata only.

## Stored Payment Consent

**Stored Payment Consent** is the buyer's explicit authorization for Payments to attach a provider payment method to their account for future Chase Sets checkout.

Notes:

- Guest checkout must not create reusable stored payment credentials without account claim or sign-in and explicit consent.
- If payment capture succeeds but stored-payment persistence fails, the Payment remains valid and the saved-method issue is handled as a non-blocking Payments reconciliation concern.

## Saved Checkout Instrument Readiness

**Saved Checkout Instrument Readiness** describes whether a Saved Checkout Instrument can be offered as a fast checkout option.

Readiness states:

- `ready`: Payments has a provider customer reference and a provider payment method reference that can be used for eligible checkout.
- `setup-required`: The provider method exists in history but needs buyer action, mandate repair, or provider reconciliation before reuse.
- `removed`: The buyer or provider detached the credential; Checkout must not offer it, but historical Payments keep their Saved Checkout Instrument reference.

## Saved Checkout Instrument Attempt

A **Saved Checkout Instrument Attempt** is one caller's single request to set up, default or remove a Saved Checkout Instrument, identified by a canonical UUIDv4 the caller mints before its first dispatch (one per methods-page form, or the MCP owner `idempotencyKey`).

Notes:

- Payments records a private stream per account and attempt id: a closed `started` fact before any processor call or write, then a closed `completed` fact with the first receipt. The raw attempt id is never stored.
- Repeating the same attempt replays: it returns the first receipt, or finishes a local write that needs no processor call, and never re-sends a processor write. Remove never detaches twice; a locally removed instrument completes with no detach or audit, and the account's list is published again.
- The attempt's fingerprint covers kind, account, actor (Agent Grant or account), target instrument, effective setup UI mode and normalized return URL. Reusing an id with a different fingerprint is `attempt_conflict`; a history that cannot be confirmed, including a malformed one, is `attempt_unconfirmed`.
- Only a response, an exact replay or one owner read resolves an attempt; connectivity alone proves nothing.

## Evidence Window Registration

An **Evidence Window Registration** is a bounded, self-expiring control-plane statement that one governed evidence window is current. It records neither ownership nor liveness.

## Window Correlation

**Window Correlation** is the read-only association a deployed provider writer may observe immediately before a provider call.

## Provider Object Class

A **Provider Object Class** is one of the six governed categories of Stripe test-mode object that an Ink & Foil evidence window may create, fixed by Decision #6728: captured PaymentIntent, uncaptured PaymentIntent, SetupIntent, Stripe Checkout Session, Stripe Customer, and Stripe Account Session.

Notes:

- The class list, per-class Residue Budget, and per-class Disposition Terminal are immutable under `provider-object-disposition/v1` (issue #6733); no caller input may override them.

## Provider Object Disposition

A **Provider Object Disposition** is the bounded outcome recorded for one Provider Object Class in a single evidence window: whether disposition was not attempted, ambiguous, or reached its class-specific Disposition Terminal, and how many objects were observed.

Notes:

- Recorded only in the `provider-object-disposition/v1` receipt; it never carries a provider identifier, raw provider response, or free-text diagnostic.
- An unattempted or ambiguous disposition never counts as satisfying a Residue Budget.

## Residue Budget

A **Residue Budget** is the maximum known count of a Provider Object Class permitted to remain in a non-terminal provider state at the end of one evidence window, fixed per class and scope by Decision #6728.

Notes:

- Every Residue Budget is a stated number, never a range; class 5 (Stripe Customer) is measured per e2e identity and persists across windows, every other class is measured per window.
- An unknown or not-attempted disposition never satisfies a Residue Budget, even at zero.

## Disposition Terminal

A **Disposition Terminal** is the class-specific final state a `provider-object-disposition/v1` receipt may represent for one Provider Object Class, fixed by Decision #6728's Option B (for example `not-created` for a Stripe Checkout Session or `retained-reused` for a Stripe Customer).

## Stripe Checkout Session

A **Stripe Checkout Session** (`cs_`) is the Stripe-hosted, non-embedded payment or setup session object created at `/v1/checkout/sessions`.

Notes:

- Distinct from the product checkout session, which is Chase Sets' own buyer-facing checkout flow and is not a Stripe object; the two must never be conflated in Payments terminology or evidence.
- Option B's evidence windows use the embedded setup path only, so no Stripe Checkout Session is created; its Disposition Terminal is `not-created`.

## Payment Provider Mode

A **Payment Provider Mode** is the boot-time effective classification of the platform payment provider configuration, one of `unconfigured`, `test` or `live`.

Notes:

- The classification is decided solely by the shared platform Stripe key classification; Payments transports the result and never re-derives it from a key, a prefix or an environment variable.
- The mode reports locally configured authority, never the payment provider's own opinion about the account.

## Provider Mode Observation

A **Provider Mode Observation** is the immutable configuration-time record of the Payment Provider Mode together with the payment-processor gateway kind, the money-movement gateway kind and the deployment environment.

Notes:

- The record is loaded once per process by the API host; the observation endpoint reports it with one request-time `observedAt` instant.
- `observedAt` carries no uniqueness guarantee: two requests served while the clock has not advanced legitimately report the same instant.

## Refund to Wallet Balance

A **Refund to Wallet Balance** is the part of a Refund that goes back to the buyer's wallet balance when the Payment applied wallet balance at checkout.

Notes:

- The processor returns what it charged first. Only what it can no longer cover goes back to wallet balance, and never more than the wallet balance the Payment applied.
- The split is fixed when the refund request is recorded, and the request names its wallet part. A request that names none has no wallet part, and the processor is asked for the whole amount.
- The processor is asked only for the rest of the request, on the first submission and on every repeat.
- A Refund with no processor part is complete as soon as it is recorded, with processor status `balance-credit-refunded` and reference `balance-credit-refund:<refund id>`. The processor is never asked, and Settlement credits the wallet from the refund fact.
- `payments.payment-refunded` carries the whole refund in `amount` and the wallet part in `balanceCreditRefundAmount`, which is present only when it is more than zero. `payments.refund-issued` carries the same part for readers that show a refund.
- If another refund takes what the processor had left for a request with a wallet part, the processor refuses the request, and the Refund is recorded as failed and parked for an operator.

## Wallet Funding Dispute

A **Wallet Funding Dispute** is a card dispute or a bank return after payment succeeded on a Wallet Funding Payment. A bank return is a final loss. Payments records a dispute as opened, won or lost, with the disputed amount and the processor's dispute fee. Only a lost dispute moves money: Settlement takes the disputed amount and the fee back from the account. Payments records what the processor reports, and also asks it once a day, so a dispute whose report never arrives is still recorded.
