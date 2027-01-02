# Settlement Domain Glossary

This glossary defines the canonical terminology for the Settlement bounded context.

## Payout Review Hold

A **Payout Review Hold** is a Settlement-owned, account-scoped event stream recording an operator or risk-alert review signal. It extends maturity clearance while active and is never a payout block; Identity's historical manual-payout-review badge is migrated into this stream.

## Wallet

A **Wallet** is the balance container for an account within the marketplace ledger.

A **Spend Hold** reserves available Wallet balance for a Payment without moving money. A payout and its fee never take what an active hold reserves; a refund, a lost dispute, postage and a correction can, because they record something that already happened. Ordinary placement expires after 72 hours. **Expiry suspension** means the hold has no expiry and the expiry sweep cannot release it. `SetSpendHoldExpiry` restores expiry 72 hours after placement, only while the hold is active and has no expiry.

A **Retired Hold ID** is a Payment's spend hold ID that can no longer reserve balance. `RetireSpendHold` releases an active hold or records a zero-amount released marker when the ID has not been seen. The marker does not represent a placement. An ordinary release of an unknown ID does not retire it.

## Ledger Entry

A **Ledger Entry** is the atomic accounting record that explains a balance change.

## Rebate

A **Rebate** is the Settlement-owned ledger entry kind used when the marketplace credits an account for a Commercial Terms-derived allowance, such as a shipping allowance.

Notes:

- Settlement owns rebate postings and balance effects.
- Commercial Terms owns the configurable Shipping Allowance percentage that creates the upstream economics snapshot.
- A Commercial Terms revision affects only future resolved snapshots; existing rebate ledger entries remain historical accounting facts.

## Protection Reserve Contribution

A **Protection Reserve Contribution** is the Settlement-owned financial fact recorded for a captured order's Order Protection amount, including its immutable allowance-funded and overage-funded shares.

Notes:

- Contributions are independent of Marketplace Sales Fees, including Founders Window 0% fee orders.
- Refund reversals preserve the original funding split and converge to the full contribution on a full-order refund.
- Replay uses deterministic fact identities, so a contribution or reversal is recorded at most once.

## Protection Coverage

A **Protection Coverage** is the Settlement-owned reservation of the platform-funded portion of a support remedy against available protection funds (ADR 0022). Settlement reserves it when Platform Operations requests coverage, consumes exactly the reserved amount when the correlated refund completes, and releases it for remedies that never refund.

Notes:

- A coverage belongs to exactly one remedy and one currency pool; its `coverageId` is present iff the platform-funded portion is positive.
- Settling a coverage emits `settlement.protection-coverage.settled.v1` only after the seller and platform postings are durable, which is the single reconciliation point that releases the correlated support hold. A refund the seller pays alone settles no coverage; its hold releases once that refund's own debit is posted.
- Reserve, settle, release, and expire are exactly-once by `coverageId`, so duplicate or replayed facts never double-consume the reserve.

## Refund Liability Allocation

A **Refund Liability Allocation** is the Settlement-owned reconciliation of a completed refund into its authorized seller-funded and platform-funded portions. Settlement posts the seller portion to the seller ledger, consumes the platform portion from the reserved Protection Coverage, and never charges the seller for a platform-covered remedy.

Notes:

- A refund with no authorized allocation is seller-funded by the documented compatibility default, preserving the legacy seller-debit behavior.
- Allocation components are non-negative and sum exactly to the completed refund; a mismatched, over-reservation, or wrong-currency allocation is quarantined into an operator repair queue rather than charged to the seller.
- A wrong or legacy seller debit is corrected only through the governed Wallet Adjustment mechanism (ADR 0020), append-only and correlated, never by rewriting history.

## Protection Recovery

A **Protection Recovery** is Settlement's immutable attribution of Inventory-reported recovered-return value to the settled platform-funded Protection Coverage for the same Remedy. It preserves gross proceeds and direct costs separately; the net amount replenishes or reduces protection-pool availability without changing the original refund or coverage settlement.

## Balance

A **Balance** is the current computed financial position of an account derived from ledger entries.

## Account Linkage

An **Account Linkage** is Settlement's event-sourced lifecycle for one opaque risk-cluster reference. Its `flagged` fact publishes the current linked account set and signal kind for downstream pair-scoped integrity decisions; its `cleared` fact reverses that state while retaining the last set so consumers can converge by replay. Raw address and payment-instrument source material remains private to Settlement.

## Counterparty Linkage Flag

A **Counterparty Linkage Flag** is Settlement's event-sourced internal fact that two or more accounts share an enabled risk-cluster signal. A scheduled closer reads active shared-instrument and shared-address membership from Settlement's projected risk sources, then commands one Account Linkage aggregate per opaque cluster reference to publish `settlement.account-linkage.flagged`; an authorized clear commands the same aggregate to publish `settlement.account-linkage.cleared`.

Notes:

- The fact carries only the linked account identifiers, the signal kind, and a random 256-bit cluster identifier assigned by Settlement's private durable mapping. The identifier cannot be reproduced by enumerating address or payment-instrument candidates, and raw source material never leaves Settlement.
- A Counterparty Linkage Flag informs stats-scoped downstream integrity handling. It does not block orders, offers, payouts, or account access.
- Repeated closer passes with the same members publish nothing; a changed member set republishes the flag, and a still-shared cluster is re-raised after a clear.

## Payout

A **Payout** is a request to transfer eligible marketplace funds to an account. Its requested amount is split into the Payout Fee and the net amount delivered to the connected payout account.

## Connected Payout Account

A **Connected Payout Account** is the provider account that can receive Chase Sets marketplace payout funds for an account.

Notes:

- Settlement owns the provider-neutral reference, readiness, and payout relationship.
- Stripe owns the provider account, verification requirements, sensitive payout destination collection, and provider risk controls.
- A Connected Payout Account does not change Wallet ownership; Settlement remains the source of truth for account balances and payout eligibility.

## Payout Setup

**Payout Setup** is the account workflow for creating or updating the Connected Payout Account information required before eligible funds can be paid out.

Notes:

- Chase Sets owns the authenticated account page, role authorization, support-safe status language, and recovery paths.
- Stripe embedded components own sensitive requirement collection, verification UI, service-agreement presentation, and payout destination handling.
- Settlement treats provider completion, webhooks, and readiness refreshes as inputs to provider-neutral Payout Setup status.

## Payout Account Management

**Payout Account Management** is the account workflow for maintaining Connected Payout Account requirements after initial setup, including provider-requested updates and payout destination changes.

Notes:

- Payout Account Management is separate from requesting a Payout.
- Account operators manage provider requirements through Chase Sets-hosted account pages backed by Stripe embedded components.

## Provider Requirement

A **Provider Requirement** is a provider-issued requirement identifier that blocks or limits payout readiness until the account operator supplies the required information through provider-managed collection.

Notes:

- Settlement stores provider requirement identifiers only as readiness facts and support-safe troubleshooting signals.
- Provider Requirement identifiers are not a substitute for storing sensitive identity, tax, bank, or verification document data.

## Payout Release Hold

A **Payout Release Hold** is the Settlement-owned pending state that keeps sale proceeds and shipping allowances out of available balance until delivery, risk, support, and aging rules clear.

Notes:

- Payout Release Holds apply to account wallet credits, not to Stripe charge authorization or capture.
- Returned shipments, fulfillment exceptions, active support holds, a Settlement Payout Review Hold, untrusted account state, and high-dollar seller exposure can extend or prevent release. An unprojected payout review hold decision keeps the credit on extended clearance until caught up; the frozen Identity badge no longer affects release. No credit is released while Settlement has not yet applied every recorded support, dispute, fraud and coverage event: one of them may be a hold.
- Settlement owns the release decision even when Stripe payment risk checks pass.
- A partial refund takes what it can from its own sale's pending money: that part is a pending debit, and only the rest is an available one. The sale's pending credits and pending refund debits always clear together.

## Chargeback Clawback

A **Chargeback Clawback** is the Settlement-owned ledger adjustment that recovers seller exposure after Payments reports a processor dispute or chargeback.

Notes:

- Chargeback Clawbacks are posted through Wallet commands and may create a negative available balance when released funds have already left the seller wallet.
- Active chargeback holds keep pending sale proceeds and shipping allowances from becoming available while the processor dispute remains open or lost.
- A won chargeback releases the active hold with a matching Wallet credit, and any early fraud warning hold on the same sale; payout-reversal mechanics remain owned by Payout.

## Staging Proof Credit

A **Staging Proof Credit** is the one audited, staging-only credit of USD 0.01 through USD 25.00 to the immutable named Wallet for proof `7806-ac6`. It uses ordinary available balance and an `adjustment`-kind Ledger Entry, not a new balance type or the ordinary Wallet Adjustment approval lifecycle. The dedicated receipt identifies this proof path; the account statement retains the generic "Wallet adjustment" label without a lifecycle action.

The fixed policy document retains the account pin through disable, expiry and re-enable. Spending, refunds, retries and operator changes never renew the allowance. Production has no exception. See [ADR 0020](../../docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#staging-only-operator-proof-credit-exception) and [Money Operations](../../docs/runbooks/money-operations.md#staging-proof-credit).

## Wallet Adjustment

A **Wallet Adjustment** is a Settlement-owned, cash-equivalent correction to an account's Wallet balance, requested by one authorized platform operator, approved by a different authorized platform operator, and posted as exactly one immutable `adjustment`-kind Wallet Ledger Entry. It is a governed path onto the existing available/pending balance, not a second balance type.

Notes:

- An available adjustment credit is ordinary available balance: spendable against a `platform-purchase` debit and payoutable under the same payout-readiness and clearance rules as any other available balance. There is no adjustment-specific clearance window.
- A Wallet Adjustment is always cash-equivalent. It is distinct from the future, not-yet-built **Marketplace Credit** (owned by #4891): promotional or prepaid, non-withdrawable, usage-scoped value that must never share the Wallet Adjustment command, lifecycle, reason-code taxonomy, or available-balance total.
- A Wallet Adjustment is distinct from a Payments-owned **Refund** (Payments `GLOSSARY.md`): a Refund is the external processor-rail reversal of captured buyer funds; a Wallet Adjustment coded `refund-correction` is the internal wallet-side correction that supplements or corrects a Refund's wallet consequence, never the external transaction itself.
- A Wallet Adjustment is distinct from a **Rebate** (Commercial Terms-derived shipping allowance credit) and a **Chargeback Clawback** (automated processor-dispute recovery): both remain their own ledger-entry kinds and their own automated posting paths. A Wallet Adjustment is the operator-directed, approval-gated correction path used when neither automated path applies.
- Posted Wallet Adjustments are never edited or deleted; a correction uses a new, linked, opposite-direction Wallet Adjustment, the same pattern the existing `payout-reversal` ledger kind already uses.
- Reason codes are a closed taxonomy: `transaction-correction`, `refund-correction`, `fee-correction`, `dispute-resolution`, `fraud-recovery`, `support-resolution`, `legal-obligation`, `goodwill-cash-credit`, `operational-error`, and `other-with-required-detail` (the only code requiring mandatory free-text explanation).
- Creating or increasing a Negative Balance, a high-value credit or debit, and a reversal require elevated, separation-of-duties approval: two people besides the requester, each approving in their own session. A self-benefiting target is blocked outright rather than merely elevated.
- The full lifecycle, approval matrix, policy schema, and legacy `workflow`-string retirement decision are recorded in [ADR 0020: Wallet Adjustment Authority And Balance Types](../../docs/adr/0020-wallet-adjustment-authority-and-balance-types.md). The lifecycle, permissions, and typed API are implemented by #4998, #4999, and #5000; this term records the ratified vocabulary ahead of that implementation.

## Label Postage Debit

A **Label Postage Debit** is the Settlement-owned `platform-purchase` Wallet Ledger Entry that charges a seller the provider-reported cost of one marketplace shipment label. It is linked to the shipment and its order, may create a Negative Balance so that the order's later proceeds offset the charge, and is posted at most once for each shipment and provider label identity.

Notes:

- A successful provider refund creates one linked, opposite-direction `platform-purchase` entry; a void request or non-successful refund status never moves Wallet funds.
- Facts without an amount are typed skips. Facts whose currency differs from the Wallet currency are typed refusals recorded for operator review; Settlement never converts label postage.
- The Settlement-owned, policy-versioned activation is one immutable record with the database's own time, written by the release bootstrap or, where that has not run, by the first worker to start. Facts recorded before it remain historical; equality and later are eligible, so replay never chooses a boundary from a worker or deployment clock.

## Negative Balance

A **Negative Balance** is a Wallet state where chargeback, refund, or payout recovery obligations exceed the account's available balance.

Notes:

- Settlement records the balance truth in the Wallet ledger.
- Follow-up consumers use this vocabulary to decide recovery, payout blocking, or operator workflows without reinterpreting the original payment processor dispute.
- New sale proceeds and shipping allowances offset a Negative Balance before any remaining funds enter normal payout release holds.

## Collections

**Collections** is the Settlement-owned Negative Balance lifecycle state for an account whose Wallet remains negative at or beyond the configured threshold for the configured grace period.

Notes:

- Collections pauses new listings through Marketplace Seller Listing Availability with the platform `operations` reason.
- Collections keeps payout requests paused until the Wallet recovers to `in-good-standing`.
- Manual repayment through a payment against the balance is a follow-up path; the current recovery path is sale-credit offset or audited operator adjustment.

## Channel Label Funding Hold

A **Channel Label Funding Hold** is a Spend Hold for the full price of one label a seller buys for an order from another channel. It is placed before the label is bought and holds the whole price or nothing, so a label is never bought part-paid.

Notes:

- When the label is bought, one commit ends the hold (`channel-label-purchased`) and posts one `platform-purchase` debit for what the provider charged. The money is never spendable in between, and repeating the charge posts nothing more.
- When the label was not bought, the hold is released (`label-purchase-failed`) and no money moves.
- An abandoned hold expires after 24 hours. A label found to have been bought after that is still charged once, even if it creates a Negative Balance.
- Test-mode labels cost nothing and never draw on the Wallet.

## Payout Batch

A **Payout Batch** is a grouped payout execution run.

## Statement

A **Statement** is the financial summary published for an account over a period of time.

## Payout Fee

A **Payout Fee** is the Settlement-owned percentage-plus-fixed policy amount associated with a requested Payout. Its policy also carries a separate fixed amount for an account's first Payout of a calendar month; that monthly component is absorbed when the configured amount is zero.

Notes:

- The policy is published from `settlement.payout-fee`; numeric values are resolved from the current policy document rather than repeated in prose.
- Settlement owns the policy and quote. Applying it to a Payout, posting its Ledger Entry, and reversing it on failure are separate payout-lifecycle behavior.
- This term is distinct from the Marketplace Sales Fee that Settlement's payment-source projection audits when crediting sale proceeds.

## Payout Fee Ledger Entry

A **Payout Fee Ledger Entry** is the deterministic `fee` debit that records a non-zero Payout Fee separately from the net `payout` debit. If payout execution fails, Settlement reverses each debit independently and exactly once using its own deterministic reversal identity. A zero Payout Fee creates no fee debit or fee reversal.

## Seller Checkout Risk Read

A **Seller Checkout Risk Read** is Settlement's internal, versioned answer about whether seller checkout may continue. V1 is a clear permission read from the trusted account-risk source row; it does not activate fraud, velocity, linkage, manual-review, hold, or block predicates.

## Seller Checkout Risk Source Revision

A **Seller Checkout Risk Source Revision** is the publication counter within one extant account-risk source row. Existing rows begin at revision 0 on upgrade; new rows publish 1 and subsequent actual row writes increment atomically. Projection loss and ordered UNLOGGED replay can reset the counter, so it is neither globally unique nor monotonic across reconstruction. An authoritative absent row carries revision 0 and a null timestamp; unavailable authority carries null source stamps.

## Applied Wallet Balance

**Applied Wallet Balance** is the Wallet balance a buyer put toward a Payment. A Spend Hold reserves it until the Payment is captured, and the capture posts one `platform-purchase` debit for it.

Notes:

- The Spend Hold of a Payment that is still waiting for confirmation stays in place for up to 14 days past the hold's time limit, so the balance is there when a slow payment method confirms. The time limit alone applies to a hold with no Payment on record and to one whose Payment has ended.
- A captured Payment always posts its debit. If the balance was no longer all there, the debit creates a Negative Balance instead of stopping the Payment's seller credits, and the money-health read (`GET /money-health`) lists the Payment under `balance_credit_shortfalls` until the Wallet is back at zero.
- When the Payment is refunded, the part of the refund that Payments names in `balanceCreditRefundAmount` returns to the buyer's Wallet as one `platform-purchase` credit per refund.
- The credits for one Payment never add up to more than its debit. A refund fact that would exceed it, or that names no refund, stops for operator review.

## Prepaid Balance

**Prepaid Balance** is money an account added to its Wallet by card or US bank debit. It can be spent on the platform and refunded to the original payment method. It is never paid out as earnings and is never part of available balance. The Wallet stream is its only authority; see [ADR 0035](../../docs/adr/0035-prepaid-balance.md).

Notes:

- A **Prepaid Lot** is the money of one captured Wallet Funding Payment. It is credited with the requested amount, not the processing fee, exactly once.
- A wallet spend (a Spend Hold, applied balance credit, a channel label charge, marketplace label postage) uses Prepaid Balance first, oldest lot first, then available balance. No other debit uses it.
- **Spendable balance** is the one amount a purchase can use: unreserved Prepaid Balance plus available balance, less what Spend Holds reserve and less money owed, never below zero. For a Wallet without Prepaid Balance it is the available balance.
- **Waiting money** is Prepaid Balance that cannot be spent yet, because Payments says its funding has a wait after capture. It is the account's money in every other way, and is left out of the spendable balance until its time.
- A **Wallet Funding Ledger Entry** is a read-model row for a movement of Prepaid Balance alone: kind `wallet-funding`, `wallet-funding-refund`, `wallet-funding-refund-failure` or `wallet-funding-clawback`, with funds status `prepaid`.
- A **Refund Reservation** sets an exact amount of one lot aside for one Wallet Funding Refund. It ends when the refund is known to be paid (one debit of that lot) or known not to have happened (released), never on a timer. A refund is known not to have happened when the processor made it and then failed or cancelled it before paying, or refused to make it and lists no refund for it. Prepaid money that covers money the account owes is not refundable.
- A **Refund Failure Credit** returns to its lot, once, the amount of a committed Wallet Funding Refund that the processor then failed or cancelled. It needs the committed Refund Reservation and the same processor refund the commit named. The Wallet Funding Fee is not returned.
- A **Refund Exception** records a paid refund that matches no exact open Refund Reservation, or a failed refund that matches no exact committed one. Nothing is debited or credited for it.
- A **Kept Wallet Funding Fact** is a fact from Payments that arrived while Prepaid Balance was turned off. It is applied to the Wallet, in arrival order, once the setting is on. A kept fact that is **held** is the exception: a paid refund of a funding that was never credited, with that funding's other facts. A held fact is never applied; an operator settles it.
- A **Prepaid Clawback** takes a lost dispute's amount back from its lot, then other lots' unreserved money, then available balance. The processor's dispute fee is a separate `fee` debit. Money held or reserved before the dispute was recorded is not taken from under that hold or reservation.

## Support Hold Operator Release

A **Support Hold Operator Release** is a platform operator's recorded decision, with a required reason, to end one hold on one sale's funds that no dispute, refund or support request will end. It names the version of the hold the operator saw, so a hold that changes afterwards holds the sale again. It moves no money and releases nothing else on the order.
