# Fraud Operations

This runbook records operator policy for fraud and trust-safety controls that cross account, marketplace, payments, and settlement behavior.

## Velocity Alerts

Risk velocity alerts are operator-only in v1. They do not automatically hold payouts, suspend accounts, unlist content, block checkout, or refund payments.

| Flag | Default threshold | Manual response |
| --- | --- | --- |
| Chargeback velocity | 2 or more seller chargebacks in 30 days, or chargeback rate at least 2% over seller payments in 30 days | Review payment and dispute timelines, confirm seller exposure, and request a Settlement Payout Review Hold from the risk-alert action or wallet workbench when the evidence supports enhanced payout release holds. |
| New seller listing velocity | Account age under 30 days and listing asking value at least $2,500 in 24 hours | Inspect listings for high-value concentration, duplicate/counterfeit signals, payout readiness, and recent reports before contacting the account. |
| Review velocity | 5 or more reviews received in 24 hours with median reviewer account age under 7 days | Check purchase-gated review eligibility, account relationships, and support/report history before removing reviews or escalating account action. |
| Young buyer spend velocity | Buyer account age under 7 days and payment-created spend at least $2,000 in 24 hours | Review payment risk timeline, order concentration, fulfillment status, and Stripe risk signals before contacting the buyer or opening support follow-up. |

## Payment Fraud Signals

Payments is the source of truth for processor fraud signals.

- Early fraud warnings are recorded on the Payment with the provider event id, warning id, charge reference, processor status, fraud type, charge-disputed flag, and received timestamp.
- When an early fraud warning arrives for a captured or partially refunded payment that is not already disputed, Payments attempts to refund the remaining refundable amount when the refund service is configured.
- Processor fraud reviews are recorded when opened and closed. Consumer contexts may use those facts to pause dependent workflows, but they must not reinterpret the processor signal.
- 3DS requests are risk-based. Payments records the requested 3DS mode, reason codes, and processor liability-shift outcome. Liability-shift facts inform payment risk and dispute posture; they do not bypass Settlement payout-release holds.
- The reason `account-risk-incomplete` means Payments' account risk source had not finished its first replay, or was being rebuilt, when the payment was created, so a fraud flag, open review or hold could be missing. Every card payment requests 3DS until that replay finishes. If the reason keeps appearing, find what stops `payments-account-risk-source-projection` from completing (usually a blocked stream, see the [projection operations runbook](projection-operations.md)).

Where staff see them: Operations Attention in admin (`/platform/operations-attention`) lists each signal once as `Fraud signal`, with its payment and orders. Open goes to reference lookup for the first order. The queue is a page staff open; nothing is emailed.

- A fraud warning stays for 14 days and is critical for the first 3.
- An opened review stays until it closes, for at most 90 days. The closed review then takes its place for 14 days.
- The queue reads Payments' own events, so a repeated processor event or a projection replay does not add an item.
- A signal whose event cannot be read still shows, with only its event reference. Give the reference to engineering and check the processor's dashboard meanwhile.
- The queue reads the newest 200 warnings, 200 opened reviews and 200 closed reviews. When that leaves out signals from the times above, an item says that older ones may be missing.
- An item has no way to mark it done. Record what you decided in the support case.
- It never shows the processor's text, the card or the buyer. Look up the payment in the processor's dashboard for those.

Operator response:

- Review the Payment timeline first. Confirm whether the processor signal is an early fraud warning, an open fraud review, a closed review, or a formal dispute.
- Do not promise an automatic buyer or seller outcome from the signal alone. Check refund state, dispute state, shipment state, and wallet exposure before communicating a resolution.
- If an early fraud warning did not trigger a refund because the charge is already disputed, no refund service is configured, or no refundable amount remains, document the reason in the support case.

## Chargebacks and Dispute Evidence

Payments records processor disputes and owns dispute evidence submission. Settlement owns seller exposure in Wallet.

- A processor dispute records the provider dispute id, lifecycle state, evidence deadline, charge reference, affected orders, dispute reason, dispute amount, and seller payout exposure.
- Settlement consumes the dispute fact to hold pending seller funds, claw back released seller exposure, or release a chargeback hold when the processor dispute is won.
- An inquiry (processor status `warning_*`) debits no wallet, because the processor withdraws nothing for it. The debit is posted once, when the inquiry becomes a real dispute. Releases before this rule debited the inquiry itself; when such an inquiry closes, Settlement gives back the amount it took.
- During an inquiry, a refund that returns the whole payment, or all that is left of it, is sent at once. A refund of a part waits until the inquiry closes, also when it is for one of several cancelled orders, because the buyer's bank can still take back the whole payment. If the inquiry becomes a dispute after a full refund and the processor reports that it withdrew nothing, the seller is not debited again (`fundsWithdrawn: false` on `payments.payment-disputed`). When its report does not say, the seller is debited until a later report says so.
- Payments assembles evidence from Payments order inputs and the Payments-owned Fulfillment evidence projection.
- Evidence submission requires tracking proof. When no tracking proof is available, Payments records dispute evidence unavailable with reason `tracking-unavailable`.
- Evidence payloads can include buyer email, shipping name and address, product description, carrier, shipping date, tracking number, and an order/fulfillment narrative assembled from platform records.

Operator response:

- For `created` or `updated` disputes, verify whether evidence was submitted or recorded unavailable.
- If evidence is unavailable, inspect Fulfillment for missing label purchase, missing tracking identifier, untracked letter mail, or projection lag before escalating.
- When the processor does not answer, is busy or is unavailable, Payments sends the evidence again on every pass for up to an hour after it recorded the dispute; other disputes wait during that time. After an hour, or at once after a refusal or a server error (status 500), only that Payment's stream is blocked in `payments-dispute-evidence-submission` and the [Durable Stream Alert](./projection-operations.md#durable-stream-alert) fires. When the processor answered, the poison event gives its status and code. The native `dispute-submit` group gives the fixed text `payments dispute evidence submission rejected` instead; look at the dispute in the processor's dashboard then. When several Payments are blocked there at once, check the key and account the worker was given for the processor first: the fixed text does not say that it was refused.
- For such a blocked stream, look at the dispute in the processor's dashboard first, then at the status in the poison event:
  - The dashboard already shows submitted evidence: retry the blocked stream. When the processor answers status 400 or 500 again, Payments looks the dispute up and records the evidence as submitted, including evidence an operator submitted.
  - No status, or status 409, 429, 502, 503 or 504: the processor did not answer, was busy or was unavailable for the whole hour. Retry the blocked stream once it is available again. Submit the evidence in the dashboard if the deadline does not allow the wait.
  - Status 401, 403 or 404: the key is wrong, lacks a permission, or belongs to another account or mode. Fix it, then retry the blocked stream.
  - Any other status: Stripe can repeat the same answer for at least 24 hours. Submit the evidence in the dashboard, then retry the blocked stream.
  - The dispute closed and no evidence was submitted: nothing can be sent any more. Retry the blocked stream. When the processor answers status 400 or 500 again, Payments looks the dispute up, sees that it closed and ends the work. The Payment's history then shows no submitted evidence, and the `dispute-evidence-submit` operation is `failed` with the reason. No money depends on this record.
- If the processor dispute is won, confirm Settlement posted the matching dispute release. If it is open or lost, confirm pending holds or clawbacks remain in place.

### When Settlement Releases a Hold

`settlement_support_holds` has one row per reason to hold a sale. A row holds the sale's funds while it is `active` and neither release table ends it: `settlement_support_hold_releases` has no row with the same `support_request_id`, and `settlement_support_hold_operator_releases` has none with that id and the row's `last_stream_version`. An order waits for every one of its holds, and releasing one never releases another. A released sale still waits for its delivery and clearance window.

- An early fraud warning is released (`stripe-dispute-won`) when a dispute on the same sale is decided for the seller, whichever arrived first. An inquiry that closes without a chargeback decides nothing, so the warning stays.
- A dispute that is reopened, and any second dispute, holds the sale by its own row. The processor's first `created` fact arriving after the win looks the same as a reopened dispute, and holds the sale too.
- A support hold is released when its own refund is in the wallet: `support-refund-posted` for a refund the seller paid, `coverage-reconciled` for a remedy the platform shared or paid. After a partial refund the rest of the sale is released with it. Another refund of the same order releases nothing.
- These holds stay until an operator releases them: a warning with no dispute, a warning whose inquiry only closed, a lost dispute, a refund made outside the platform or without a refund id, and a refund that posted no debit to the wallet.

#### Releasing One Hold

A platform admin releases a hold in Admin > Commerce > Wallet Workbench, under "Holds on sales", or with the `settlement.release-support-hold` tool after `settlement.list-support-holds`. Both need `payout-review-holds.manage`. Never edit the hold or release tables.

1. Check the payment in the processor: its warning, every dispute and its outcome, and every refund. For a support request, check that the seller's part of the refund was charged or that none is due.
2. Release the hold with a reason that says what you checked. It is kept with your user id in the `settlement.support-hold-operator-release-<support_request_id>` stream. A release cannot be undone.

An operator can't release a hold on a sale when any account they belong to is the buyer or the seller, whichever account they are signed in to. Another operator has to do it. If the page says that it could not check your accounts, the hold stays as it was: Identity's memberships were not readable, are being rebuilt, or one of yours is stopped at an event. Try again in a few minutes, and if it repeats, look at Identity's membership projection ([Projection Operations](projection-operations.md)).

The same rule and the same answer apply to placing or releasing a Payout Review Hold, from the wallet workbench or from a risk alert. A risk alert whose review was refused has no action recorded.

What a release does and does not do:

- It ends one hold, as it stood when you read it. The sale still waits for its other holds, its delivery and its clearance window, and nothing is paid out by the release.
- If the hold's dispute or request changes afterwards, for example a lost dispute that reopens, the sale is held again and needs a new decision. A release of a hold that changed since you read it is refused; read it again.
- A dispute can be released only once it is lost, and a support request's hold only once the request is closed. A resolved request closes by itself. Until then the dispute or request decides.
- A processor review (`stripe-radar-review`) can never be released this way. Its hold ends when the review is approved. The row reads the same while a review is open and after it closed without approval, so escalate that one to Settlement.
- An account that is the buyer or the seller of the sale cannot release its hold.
- The release takes effect when the release group below has read it. If the hold is still listed after a few minutes, check that group first.

A previous version of the workers does not read operator releases, so after a rollback those sales are held again until the newer version runs. Nothing is lost.

#### Checking the Release Group

The releases have a projection group of their own, `settlement-support-hold-release-projection`. While it is behind the group that places the holds, `settlement-support-hold-projection`, or while a release from before it existed is running after a rollback, new holds are still placed and sales stay held for longer. When it runs again, it catches up by itself.

The other way round, a sale can be released early. If the release group has read a warning, a won dispute and then a reopened or second dispute, while the hold group has read the warning but not that later dispute, neither of them holds the sale until the hold group catches up. It makes no difference whether the hold group has read the win. If the sale is delivered and past its clearance window, the seller funds release job can make its proceeds available in that time. Once the new dispute's hold is placed, the seller cannot request any payout, not even of other proceeds, while it holds available proceeds. It does not stop a payout requested in between.

When a sale looks released too early or held too long, open Admin > Operations > Projection Operations and check both groups:

- Both should be caught up, with no blocked stream.
- A blocked stream in the release group fails safe, but it can delay other sellers. The group reads payments, then wallets and coverage, then support requests, and stops after the first of these that has a blocked stream. A blocked payment stream therefore stops every support refund release and every operator release until it is retried. Won disputes on other payments are still released. The group reads `degraded`, not `error`. Fix the cause and retry the stream. A rebuild does not help while the cause remains, because it replays the same event and blocks again.
- A blocked stream in the hold group does not fail safe. Later holds from that payment or support request are not placed. If the blocked stream is a payment or a coverage settlement, no new support request places a hold for any seller until it is retried. Fraud holds on other payments are still placed. Repair it first, as in [Poison Events](projection-operations.md#poison-events).

Before the first release with this group, count the holds its first catch-up will end. Both queries only read, and return totals. Run each in a `READ ONLY` transaction. A sale whose hold ends still waits for its other holds, its delivery and its clearance window.

In the Payments database, the fraud warnings whose dispute the seller won:

```sql
WITH sale AS (
  SELECT event.event_type,
         event.payload,
         payout ->> 'orderId' AS order_id,
         payout ->> 'sellerAccountId' AS seller_account_id
  FROM event_store_events event
  CROSS JOIN LATERAL jsonb_array_elements(event.payload -> 'sellerPayouts') payout
  WHERE event.event_type IN ('payments.payment-fraud-warning-received', 'payments.payment-disputed')
    AND event.payload -> 'orderIds' ? (payout ->> 'orderId')
)
SELECT count(DISTINCT (warning.payload ->> 'earlyFraudWarningId', warning.order_id, warning.seller_account_id))
         AS warning_holds
FROM sale warning
JOIN sale won USING (order_id, seller_account_id)
WHERE warning.event_type = 'payments.payment-fraud-warning-received'
  AND won.event_type = 'payments.payment-disputed'
  AND won.payload ->> 'disputeLifecycleState' = 'won'
  AND won.payload ->> 'disputeMessage' = 'won';
```

In the Settlement database, the support holds whose refund is settled:

```sql
SELECT count(*) FILTER (WHERE coverage_settled) AS coverage_settled,
       count(*) FILTER (WHERE refund_posted AND NOT coverage_settled) AS refund_posted_at_most
FROM (
  SELECT EXISTS (
           SELECT 1
           FROM settlement_protection_coverage coverage
           WHERE coverage.support_request_id = hold.support_request_id
             AND coverage.status = 'settled'
         ) AS coverage_settled,
         EXISTS (
           SELECT 1
           FROM settlement_ledger_entry_pages entry
           WHERE entry.order_id = hold.order_id
             AND entry.direction = 'debit'
             AND entry.kind = 'refund'
         ) AS refund_posted
  FROM settlement_support_holds hold
  WHERE hold.active
    AND hold.resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order')
) refunded;
```

`refund_posted_at_most` can be too high, because Settlement's tables do not say which refund a debit belongs to: a refund of the same order for another reason counts here but ends no hold.

## Shipping and Return Evidence

Fulfillment owns shipment truth used by Payments and Settlement.

- Package plans carry the committed Shipping Evidence Tier: `letter-untracked`, `tracked-parcel`, `signature-confirmed`, or `carrier-insured`.
- Current postage policy uses untracked letter mail only for low-risk orders whose every line is flagged bendable and stays within the letter limits, requires parcel service above the letter declared-value cap, requires signature confirmation for priority shipping or declared value at `250.00 USD` or more, and requires carrier insurance at `500.00 USD` or more.
- Fulfillment records label purchase, carrier, tracking identifier, delivery, return-to-sender, carrier exceptions, label refunds, signature, and insurance facts.
- Returned shipments, fulfillment exceptions, active support holds, manual payout review, untrusted account state, and high-dollar seller exposure can extend or prevent payout release.

Operator response:

- For buyer non-delivery or not-as-described contacts, start with the shipment detail and package plan, then compare tracking and carrier events to the order and payment timeline.
- Treat untracked letter mail as lower evidence, not as proof of delivery.
- For return-to-sender or carrier exception cases, record the support decision against the shipment/order evidence before changing payment or wallet state.

## Negative Balance Lifecycle

Settlement owns negative balance truth in the Wallet ledger and lifecycle state. Ledger entries remain immutable; the lifecycle is derived from wallet events.

- `in-good-standing`: available balance is zero or positive.
- `negative`: available balance is below zero. Payout requests are paused. New sales remain allowed because sale proceeds are the primary recovery path.
- `collections`: available balance is negative at or beyond the configured threshold for at least the configured grace period. Marketplace pauses seller listing availability with the platform `operations` reason, and operators review the account from the Settlement negative-balance queue.

Default collections policy:

- Threshold: `100.00 USD`
- Grace period: `14 days`

The threshold and grace period are Settlement runtime configuration (`negativeBalancePolicy`) and should be changed only with Trust & Safety and Finance approval.

Sale-credit recovery:

- New sale proceeds and shipping allowances first offset the negative available balance.
- Only sale-credit amounts remaining after the offset stay pending for normal delivery, support, and risk release.
- When an order is refunded in full at the seller's cost, the seller funds release job clears that order's own pending proceeds, whatever its delivery, clearance window or holds. It does so on its next run that finds the support hold projection current; until then it releases nothing for any seller. The refund debit and the proceeds then cancel out. Before that, the wallet shows both, so do not post a Wallet Adjustment for the difference. If an earlier adjustment already made up for it, the seller would be credited twice, because the job does not take adjustments into account.
- A refund that fails after it was reported as succeeded gets no automatic correction, neither of its debit nor of the proceeds this rule cleared. An operator's correcting credit is spendable at once, so confirm with the payment processor that the refund really failed before posting it.
- Recovery to zero or positive returns the wallet to `in-good-standing` and clears the collections state.

Manual repayment:

- Manual repayment through a Stripe payment against the balance is not part of the current runtime path.
- Until that follow-up exists, operators should direct recovery through continued sales or Finance-approved manual ledger adjustment with audit notes.

## Dispute Notices To Sellers

Notifications tells each seller of a disputed payment about an inquiry, its end, a dispute, and a win or a loss, once for each dispute and order. The projection group is `notifications-payment-dispute-outbox-projection`.

Reports can arrive out of order. A notice is left out when a later one for the same dispute and order is already in `notification_outbox`: nothing follows a win or a loss, and no inquiry notice follows the dispute. A dispute that follows a closed inquiry is still told.

The outbox keeps a finished notice for 30 days, so after that the later notice is no longer found:

- A replay, or a group that catches up, writes the earlier notice again, but never sends it when its event is 30 days old or older. The row ends as `failed` with `not sent: created after the outbox retention horizon`.
- A report that Payments records for the first time that late has a new event, so its notice is sent. This is not expected: Stripe sends a missed report again for three days, and the hourly lookup reads the last 30. If a seller asks about such a notice, the order's `payment_dispute_state` says how the dispute ended.

## Payment Disputes In Fulfillment

Fulfillment keeps the disputes of payments in `fulfillment_payment_dispute_holds`, one row for each dispute. The projection group is `fulfillment-payment-dispute-source-projection`. While a dispute of its payment is open, or was lost and none is open, a shipment that has not left is held:

- The seller can't pack it, buy a label for it, mark it shipped or record a delivery. Each step answers 409 `payment_disputed`. The shipment reads show the hold in `payment_hold` (`open` or `lost`).
- Voiding a label, reporting a problem and cancelling stay possible. A carrier's scan is always recorded.
- An inquiry holds nothing, and neither does a dispute of a parcel that has left.
- The seller's time to answer a "never arrived" case stops, and goes on with what was left when the dispute is won.
- The time to ship starts again when the dispute is won. A cancellation by the seller during the hold does not count against them.

When this group has a blocked stream, new disputes hold nothing and a won one keeps its order held. The [Durable Stream Alert](./projection-operations.md#durable-stream-alert) covers the group. Until the stream is repaired, tell the sellers of newly disputed, unshipped orders not to ship.

A rebuild replays the reports over the rows and does not empty the table first.

To check the table, compare it with Payments. Both queries only read, and return totals and a fingerprint. Run each in a `READ ONLY` transaction while the group is caught up with no blocked stream. The two rows must be the same.

In the Payments database, the disputes as last reported:

```sql
WITH report AS (
  SELECT COALESCE(payload ->> 'providerDisputeId', (payload ->> 'paymentId') || '-dispute') AS dispute_id,
         payload ->> 'paymentId' AS payment_id,
         payload -> 'orderIds' AS order_ids,
         (payload ->> 'amount')::numeric(12, 2) AS amount,
         (payload ->> 'disputedAt')::timestamptz AS reported_at,
         CASE
           WHEN COALESCE(payload ->> 'disputeLifecycleState', payload ->> 'disputeMessage')
             IN ('won', 'warning_closed') THEN 'won'
           WHEN COALESCE(payload ->> 'disputeLifecycleState', payload ->> 'disputeMessage') = 'lost' THEN 'lost'
           WHEN payload ->> 'disputeMessage' LIKE 'warning\_%' THEN 'inquiry'
           ELSE 'open'
         END AS state,
         global_position
  FROM event_store_events
  WHERE event_type = 'payments.payment-disputed'
),
dispute AS (
  SELECT DISTINCT ON (dispute_id)
         dispute_id,
         payment_id,
         state,
         amount,
         (SELECT string_agg(order_id, ',' ORDER BY order_id COLLATE "C")
          FROM jsonb_array_elements_text(order_ids) AS order_id) AS orders
  FROM report
  ORDER BY dispute_id,
           reported_at DESC,
           CASE state WHEN 'inquiry' THEN 0 WHEN 'open' THEN 1 ELSE 2 END DESC,
           global_position DESC
)
SELECT count(*)::int AS disputes,
       count(*) FILTER (WHERE state = 'open')::int AS open,
       count(*) FILTER (WHERE state = 'lost')::int AS lost,
       md5(string_agg(concat_ws('|', dispute_id, payment_id, state, amount, orders), E'\n'
         ORDER BY dispute_id COLLATE "C")) AS fingerprint
FROM dispute;
```

In the Fulfillment database, the disputes it holds:

```sql
SELECT count(*)::int AS disputes,
       count(*) FILTER (WHERE state = 'open')::int AS open,
       count(*) FILTER (WHERE state = 'lost')::int AS lost,
       md5(string_agg(concat_ws('|', provider_dispute_id, payment_id, state, amount,
         (SELECT string_agg(order_id, ',' ORDER BY order_id COLLATE "C") FROM unnest(order_ids) AS order_id)), E'\n'
         ORDER BY provider_dispute_id COLLATE "C")) AS fingerprint
FROM fulfillment_payment_dispute_holds;
```

In the Fulfillment database, the shipments that have not left while a dispute of their payment is open or lost. These are the orders the hold keeps here:

```sql
SELECT count(DISTINCT shipment.shipment_id) FILTER (WHERE dispute.state = 'open')::int AS open,
       count(DISTINCT shipment.shipment_id) FILTER (WHERE dispute.state = 'lost')::int AS lost
FROM fulfillment_payment_dispute_holds dispute
JOIN fulfillment_shipment_pages shipment ON shipment.order_id = ANY (dispute.order_ids)
WHERE dispute.state IN ('open', 'lost')
  AND shipment.dispatched_at IS NULL
  AND shipment.status IN ('awaiting-package', 'packing', 'awaiting-label', 'label-attached', 'exception');
```

## Unshipped Orders With a Lost Dispute

Such an order is never shipped, and its stock stays reserved until it is cancelled. The job `ordering.payment-dispute-lost` does that every five minutes when it is switched on:

- It takes disputes that ended at or after its start time and at least five minutes ago, of paid orders whose shipment has not left.
- It cancels an order only when the bank returned the whole payment, balance used included. No refund follows, because the buyer already has the money.
- When packing had begun, the seller confirms what goes back on sale. Otherwise the stock is free at once.
- It keeps every other order for staff: one whose payment was returned only in part, one with a reported problem, and one whose dispute ended before the start time.

**What staff see.** Operations Attention lists each unshipped order whose dispute was lost more than an hour ago as "Lost dispute", also when the job is off. Look up in the processor's dashboard how much was returned. Then have the order cancelled. Before packing starts, the seller can do that on the sale. After that, a support case for the order has to end with the outcome "cancel order". That puts the stock back on sale at once, so check first that the seller still has the items. Payments decides what is still to be refunded.

**Switching it on.** The job is off while `LOST_DISPUTE_CANCELLATION_FROM` is unset.

1. Every worker and API in the environment runs a release that has the job. An older worker puts the stock of a packed order back on sale without asking the seller.
2. An operator runs the comparison above in that environment and both rows are the same.
3. Staff settle the orders that Operations Attention lists as "Lost dispute". The job never takes a dispute from before its start time.
4. In `infrastructure/helm/platform/values.staging.yaml`, and later in `values.production.yaml`, add this to the environment of the `platform-worker`, with the time of the change:

   ```yaml
   - name: "LOST_DISPUTE_CANCELLATION_FROM"
     value: "2027-01-15T00:00:00.000Z"
   ```

   This is its own pull request, because it needs a cluster preview. The value is a UTC time in exactly this form. With any other value the worker does not start.
5. After the release, the worker logs "Orders lost in a payment dispute were checked." every five minutes, with how many orders it cancelled, kept for staff and left for the next pass. Where `WORKER_NATIVE_JOBS` lists the job, the native host reports each pass instead and names up to eight of the orders that stay ([Projection Operations](./projection-operations.md)).

Later changes of the setting keep the first time, or disputes in between are left to staff. To switch the job off, remove the setting. Orders it cancelled stay cancelled.
