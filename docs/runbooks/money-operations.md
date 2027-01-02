# Money Operations Runbook

This runbook covers checkout, wallet, Stripe payments, Connect payouts, transfers, provider webhooks, launch checks, and smoke tests. Settlement remains the wallet source of truth; Payments owns payment and refund state for purchasing accounts; Stripe owns payment method handling, embedded payout setup components, external account collection, transfers, payouts, and provider risk controls.

## System Boundaries

- `@chase-sets/payment-processing` defines the provider-neutral payment processor port.
- `@chase-sets/money-movement` defines the provider-neutral payout and Connect money movement port.
- Fake adapters are local/test only. Production must use the Stripe payment and Stripe Connect money-movement adapters.
- Stripe adapters live in infrastructure packages. Deployables compose adapters into bounded-context runtimes.
- Bounded contexts store provider references, statuses, and support-safe failure messages, not bank account numbers, tax identity details, card data, secrets, webhook signatures, raw provider payloads, processor client secrets, Account Session client secrets after response, or internal auth context.
- Provider webhooks use raw-body signature verification and idempotent provider event recording before state transitions.

## Charge And Funds Strategy

- Checkout creates one embedded provider-managed payment session per internal payment, with wallet balance credit applied before the external payment amount is sent to the processor.
- Platform-held funds are intentional for v1: purchase payments settle to the platform balance, settlement records sale wallet credit, and money moves to the connected payout account only when the account requests an on-demand payout.
- Sale and shipping allowance credits are pending first. Settlement releases them only after the payment is captured, Fulfillment has recorded delivery, no active support hold exists, and the applicable risk hold has elapsed. The exception is an order refunded in full at the seller's cost: its pending proceeds are released to cover the refund debit, whatever its delivery, holds or release window, on the next run that is not held back as described below.
- The release job reads the holds that `settlement-support-hold-projection` writes, so a pass releases nothing for any seller while that projection has a blocked stream, an event it has not applied, a pending rebuild, or a source that cannot be read. It logs `Seller funds release held: the support hold projection is not current.` with the reason under `result.held`, as a warning from the third held pass in a row, and the first pass after the projection catches up releases what is due. A worker that runs the job natively logs `Native scheduled job completed.` for `settlement.seller-funds-release` with `ran` 0 and in `due` the number of reasons, and from the third held pass in a row an error for each, `Native scheduled job item failed; the job runs again when it is next due.`, with `item` `support-holds.<source>` and `errorCode` `blocked-streams`, `events-unapplied` or `source-unreadable`, or `item` `support-holds` and `errorCode` `rebuild-due`. A short wait after a new dispute, fraud warning or review, coverage settlement or support request event is normal. If the message repeats, follow [Projection Operations](projection-operations.md): retry a blocked stream once its cause is fixed; if events stay unapplied with no blocked stream, find out why nothing is applying the group. Do not release funds by hand.
- A worker that runs `settlement.seller-funds-release` or `settlement.spend-hold-sweep` natively goes on past an entry or a hold it cannot release. That one stays due, nothing of it is written, and each pass logs `Native scheduled job item failed; the job runs again when it is next due.` with its id in `item`. It names at most eight; `due` less `ran` on `Native scheduled job completed.` counts all that are still due, with those the pass had no time for. `errorCode` `record-unavailable` once is normal: the Wallet moved meanwhile. If it repeats, or says `record-refused`, compare the Wallet's events with the row that is due: the Wallet refuses the release, or it has an event the runner does not read, which needs a fix of the runner. Do not release funds by hand.
- Standard release is the later of capture plus two days and delivery plus two days. New, unrated, untrusted, high-dollar, or manual-review accounts use delivery plus seven days. Returned shipments, fulfillment exceptions, and open support requests keep proceeds pending.
- A partial refund at the seller's cost comes out of that order's pending proceeds first, as a `refund` debit with funds status `pending`. Only what they do not cover is debited from available balance. A refund that needs both is two entries: `led_refund_<payment>_<order>_<version>` for the available part and the same id with `_pending`. When the order clears, its pending credits and its pending refund debits clear in one write. A pending refund debit never clears by itself, so do not look for a way to release one.
- Rollback floor: once an environment has run the release that posts pending refund debits, no API, worker or native runner there may go back to a release before `2d87960d07b83cd5ed16cb405a7709d28142e2a2` ([#15251 Let a partial refund wait with the sale it belongs to](https://github.com/chase-sets/chase-sets/pull/15251)). An older one pays out the whole sale and leaves the refund pending. Before choosing a Helm revision by hand, check its commit with `git merge-base --is-ancestor 2d87960d07b83cd5ed16cb405a7709d28142e2a2 <commit>`; only exit code 0 allows it. Restoring a database does not lift the floor unless the restored Wallet streams have no pending refund debit.
- Do not mix direct connected-account charges, destination charges, and platform-held charges in the same account wallet flow. A future charge strategy change should be a migration with explicit ledger and reconciliation rules.
- A payout request records the payout and takes its net amount and its fee from the Wallet in one commit. The Wallet refuses it when available balance less what active Spend Holds reserve does not cover both; then nothing is recorded, a request over HTTP can use the same idempotency key again, and no transfer or payout is requested from Stripe. A `requested` payout without its debits therefore comes only from a request made before this rule, and reconciliation fails it. One that only its net amount was taken for is also from before, and reconciliation sends it; its fee is not taken afterwards.
- When the database does not answer whether a payout request was stored, the request looks the payout up. If it is there, the request goes on with it; if it can no longer be stored, the request is refused. If neither can be told within five seconds, `POST /api/settlement/payouts` answers 503 `payout_request_unconfirmed` and keeps the idempotency key. The payout may exist, and reconciliation then sends it, so look at the account's payouts before asking again. Over HTTP the request can also be sent again with the same key. The same 503 answers a repeated request whose payout could not be read, and any other request that failed for a reason of ours; only a written refusal is a 400. A request takes its key before anything is checked. When it stops before it stores a payout, a repeat with the same key and amount is checked again and pays that same payout, and a repeat with another amount answers 503. See [Servers that share a payout's key](#servers-that-share-a-payouts-key) before this is deployed. An agent tool call keeps its own key: after an unknown outcome `settlement.request-payout` does not run again with that key. Recover an unknown outcome through the original key, with the same amount: over HTTP, send the request again. An answer with a payout means that it exists. A written refusal (400) means that this request paid nothing and gave the key back; a duplicate that was waiting for the key can still be paid. A 503 means that nothing is known yet. Nobody should ask under a new key before the payout has ended: the request was refused under its own key, or the payout failed and its money is back in the Wallet. Nothing else allows a new key. An empty payout list does not, because the list can lag. An empty stream `settlement.payout-<payout_id>` does not either, with or without a lock on the key's row in `settlement_payout_request_idempotency`, because a repeat can still store that payout at any time. Do not delete the row; events in the stream mean that the payout exists. An agent tool does not bring its key to Settlement a second time, but the same key and amount sent over HTTP for the same account does. A refused agent call also keeps its refusal, so the next try needs a new key. A failure after the payout is stored is logged as `[settlement] a requested payout was left to reconciliation`, and the request answers with the payout.
- Payout requests transfer from the platform balance to the connected account first, then create the connected-account payout. The account-facing source of truth remains the settlement wallet ledger.

## Servers that share a payout's key

A repeated payout request carries on with the payout its key already names, also when another server took the key. That is safe only beside servers that lock the key's row when they store a payout and when they give a key back. The oldest release with that lock is `c17228db2f`, in TypeScript and in the native API, which runs in the same pod. **Deploy it to an environment only when every API pod there runs `c17228db2f` or a later release.** A finished deploy workflow is not enough: read the pods.

Check that `kubectl config current-context` names the environment's cluster ([DOKS platform operations](./doks-platform-operations.md) shows how to select it). Then run this read-only check in Bash from a checkout of this repository:

```bash
git fetch origin main
OLDEST_RELEASE=c17228db2f
kubectl --namespace chase-sets-platform get pods \
  --selector 'app.kubernetes.io/instance=chase-sets-platform,app.kubernetes.io/component=platform-api' \
  --output json \
  | jq -r '.items[] | [.metadata.name,
      ([.spec.containers[].env[]? | select(.name == "CHASE_SETS_IMPLEMENTATION_SHA") | .value] | first // "unknown")] | @tsv' \
  | while IFS=$'\t' read -r pod commit; do
      if git merge-base --is-ancestor "$OLDEST_RELEASE" "$commit"; then answer=ready; else answer=WAIT; fi
      printf '%s\t%s\t%s\n' "$answer" "$pod" "$commit"
    done
```

Go on only when the list has at least one pod and every line says `ready`. A pod that is still shutting down counts. On any `WAIT`, an error or an empty list, do not deploy: finish or abort the rollout, then run the check again. Then check in `pg_stat_activity` of the Settlement database that no transaction is left from before the last older pod stopped.

Once a release that carries on with a repeated request has run in an environment, do not roll the API back past `c17228db2f` there, also not by hand with Helm. This rule alone allows `c17228db2f` itself and every later release. Once the environment has also run the release that posts pending refund debits, the [Wallet's rollback floor](#charge-and-funds-strategy) `2d87960d07` is later and covers both rules. Before a rollback, take the commit of its target: for the production workflow's own rollback that is the `production` marker, and for a Helm revision it is `global.image.tag` in `helm get values chase-sets-platform --namespace chase-sets-platform --revision <revision> --all --output json`. Then check it:

```bash
TARGET_COMMIT="<commit of the rollback target>"
ROLLBACK_FLOOR=2d87960d07 # c17228db2f only where no release that posts pending refund debits has run
if git merge-base --is-ancestor "$ROLLBACK_FLOOR" "$TARGET_COMMIT"; then echo allowed; else echo "NOT ALLOWED"; fi
```

On `NOT ALLOWED` or an error, choose a later target or deploy a fix forward. After the rollback run the pod check above again: every line must say `ready`.

## Wallet Funding

Do not rebuild `identity-consent-projection` from an empty table while balance payments are open. A withdrawn agreement can look current until the rebuild reaches its withdrawal.

### Enabling US bank debits

The default is card only. This procedure does not authorize a policy change, a provider test
or a production charge. Keep all existing production, environment, account and terms gates.

1. Leave `allowedMethods` and the stored spend waits unchanged. Apply the additive Payments
   reservation migration first. Existing rows and writes from older images default to card.
2. Deploy the bank-aware API, worker, policy readers and marketplace, including every enabled
   native mirror. Wait for old replicas to drain. Older images reject either a bank method in
   `payments.wallet-funding-limits` or a bank entry in `payments.wallet-funding-account-limits`.
   Do not resave even the new default account document during a mixed deployment.
3. Check the checkout bank schedule (50 basis points of gross, no fixed fee), the existing
   Prepaid Balance gates, and the platform Stripe account's ACH Direct Debit and Financial
   Connections setup. The account policy accepts `"bank-account":{"newAccount":72,"established":0}`
   under `spendWaitHours`; omit it to take those defaults. Do not copy the card wait to the bank.
4. Only with approval, first in test mode, add `"bank-account"` to the limits policy's
   `allowedMethods`. Verify a real test-mode mandate, processing across a reconciliation run,
   success, failure, a return after success and a refund before requesting any production opening.
   Also demonstrate an unauthorized return **after a completed refund** in Stripe test mode
   before enabling bank funding outside the test. Record the refund and return separately and
   verify one clawback, any dispute fee and the resulting Wallet balance. If this cannot be
   demonstrated, leave the method off.
   The Payment Element takes the mandate. Verification is instant-only; there is no manual
   small-deposit step. A debit can take up to four business days. Never credit processing money.
5. To stop new bank starts, remove only `"bank-account"` from `allowedMethods`. Keep bank-aware
   reconciliation, webhooks, refunds and reads running. Do not roll back to a card-only image
   after bank starts: it can cancel processing debits, misstate wait times or miss the bank refund
   cutoff even after restoring both old policy documents.

A failed bank debit is closed before its limit reservation is released. A timeout keeps it
counted. A lost bank dispute is final; do not contest or debit it manually. The Wallet takes the
gross charge from that lot, other free lots, then available balance (possibly below zero), and
debits the dispute fee separately. A bank refund goes only to the original payment. A new request
at or after 180 days from its confirmed quote is refused as `funding_bank_refund_expired`; the
lot stays intact. Refer the person to support, never pay it as earnings. There is no local card
cutoff. All methods use the same failed-refund release or credit and unresolved-refund holds.

A cleared bank debit can be refunded immediately, even if the account must wait to spend it.
This is intentional. A later unauthorized return can cost Chase Sets the amount twice. The
clawback can put available balance below zero after the refund; account limits bound the
exposure. Do not issue a second manual refund or remove the clawback. Payments gives the
exclusive cutoff as `refundBefore`. Withdraw excludes passed cutoffs from its offer, not from
the spendable balance. A failed debit remains on Money for 14 days from `bankFailedAt`.

### Starting and checking a funding

Wallet Funding is separate from order Payments. `POST /api/marketplace/account/wallet-fundings` first returns a fee quote for that method and funding id. Confirm that id with the exact `quoteFingerprint`; `fee_quote_stale` requires a new quote. Confirm the returned processor client secret using Stripe's Payment Element. Quotes and new payments are refused as `funding_prepaid_balance_off` while Settlement's Prepaid Balance setting is off. An id whose payment was started always answers with that payment, whatever changed since. Agents are refused every write (`funding_agent_forbidden`). A processor or database failure in these requests is logged as `[payments]` with the funding id where known, the error's name and code, and never its message. `GET .../availability` answers whether an account can add funds, and `POST .../{fundingId}/check` asks the processor about one payment and records what it says; neither creates a payment. When the request that creates a payment gets no answer, reconciliation looks the payment up by funding id. Until it is found the job lists the funding as `funding-provider-outcome-unknown`. Once the request is more than 24 hours old and the processor answers that it holds no payment for it, the job ends the funding (`payments.wallet-funding-failed` with the reason `never_created`): it stops counting toward the account's limit and its page says that the person was not charged. A processor that cannot be reached or read ends nothing, and the job lists the funding as `funding-reconciliation-required`. A payment the processor reports later is still recorded. The gross charge is requested prepaid value plus the checkout processing fee; only requested value is owed to Settlement as prepaid credit. The fee is non-refundable. No order, checkout outcome or order email is emitted.

The default limits are USD/card only, 5.00 minimum, 500.00 per funding and 2000.00 per rolling 30 days. The closed `payments.wallet-funding-limits/v1` policy owns these values. A second policy, `payments.wallet-funding-account-limits/v1`, owns what depends on the account: it may hold at most 2000.00 of added money (`maximumBalanceAmount`), and for the first 30 days after it was created (`newAccountDays`) it may add at most 100.00 per funding and 200.00 per rolling 30 days, and what it adds waits 72 hours after the recorded capture before it can be spent (`spendWaitHours.card.newAccount`; `established` is 0). The account's age when the payment was started decides whether it waits. A member a stored document leaves out has its default, an unknown one is refused, and the lower of the two policies always applies. Revise either in the platform policy console; no release is needed. A change of the wait applies at once to money already added. The refusals are `funding_balance_limit_exceeded`, and `funding_balance_unavailable` where what the account holds is not known: Settlement's record is not bound, could not be read or took more than five seconds (both logged as `[payments] what an account holds could not be read, so it cannot add funds now`), the account's limits stayed locked for that long, or the request stalled before its payment was made. The person was not charged, and a new request can be made. A funding fact Settlement keeps and has not applied counts in full toward the cap, so an account with a held fact can be refused although its balance looks lower; settle the fact first. Waiting money shows in `prepaid_waiting` of `GET /api/settlement/wallet`, and can still be refunded to the original payment method. If Identity's account-age read fails, only payments whose wait still depends on that age are held back. Look for `[payments] account age could not be read, so payments that need it must wait` with the account ID and error name. If the entire Payments spend-wait read fails instead, Settlement logs `[settlement] when added money can be spent could not be read, so none of it can be for now` and treats all added money as waiting; earnings and holds already placed keep working, and nothing needs repair once the read works again. Account standing and an active Payments Terms authority are checked before provider work; when that authority has not been activated, acceptance is not evaluated. Production additionally requires `PRODUCTION_WALLET_FUNDING_APPROVED=true` and a nonempty `PRODUCTION_WALLET_FUNDING_REFERENCE`. A nonempty `PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST` restricts eligible accounts. Production's API and its native host get these three values from `productionWalletFundingEnv` in `infrastructure/helm/platform/runtime-values.json`, filled in at a release from the repository variables of the same names, so a changed variable counts from the next release. Set the allowlist before or together with the approval: an approval without one lets every eligible account add money. These flags do not replace counsel, consent publication, production proof or canary obligations.

Refund requests use `POST /api/marketplace/account/wallet-fundings/{fundingId}/refunds` with a stable `wfr_` refund id and exact amount. Account refunds return to the original payment method subject to its processor refund window; operator initiation never bypasses provider acceptance or money authority. Payments persists intent, obtains an exact Settlement reservation, persists its submission claim and then calls the provider. Only confirmed success emits a refund fact. Commit retries and fact consumption must converge on the same Settlement debit. Definitive failed/cancelled outcomes release the reservation; timeouts, missing projections and transport errors never do. Recovery uses the original correlated refund, not a new idempotency key. Unresolved outcomes and authority failures remain classified reconciliation work.

A refund creation the processor refuses for good (an invalid-request 400 with the processor's request id, other than an idempotency fault) is recorded with its closed fields and never sent again. Its reservation is released only after the processor's complete list of the payment's refunds holds no refund for it. Until then the refund shows in the reconciliation job's attention as `create-rejected-proof-indeterminate` (the list could not be read to its end; the next run reads it again) or `create-rejected-unknown-live-refund` (the payment holds a live refund this funding did not make; a person must look before anything is released). A refund that was paid and that the processor then fails or cancels is returned to the Prepaid Balance once: Payments publishes `payments.wallet-funding-refund-failed`, and Settlement credits the lot and writes a `wallet-funding-refund-failure` ledger row. The processing fee is not returned. Deployed webhook endpoints must have `refund.failed` enabled for this; a failure report that never arrives is found by the daily check below. A failure report that matches no exact committed reservation credits nothing and shows as a Refund Exception whose reason starts with `failure-`.

A success report that arrives after a recorded failure is not ignored. Payments keeps it with the refund, reads that refund from the processor, and acts only on the processor's answer: still failed or cancelled closes the question; succeeded is recorded once as `refund_terminal_outcome_conflict`; anything else leaves the question open (`refund-success-after-failure-unverified`) and the reconciliation job reads again. The same conflict is recorded when a refund reports as paid for a creation that was refused and released, and when the complete list read for one refused creation shows another released refund of the funding as paid. While a report is unchecked, and from then on while a conflict is on record for a refund, that refund's money is neither released nor credited: Payments does not ask Settlement for it, and Settlement asks Payments before it credits from the `payments.wallet-funding-refund-failed` fact alone. With a conflict on record that fact is held (`held_reason` `refund-failure-contradicted`); while a report is unchecked, or on a host where Payments cannot be asked, the fact waits and is tried again, with that account's later facts behind it. This holds whenever the failure was recorded, also while Settlement could not act or the setting was off. A release or credit made before the report arrived stands, and then the money may have gone both to the original payment method and back to the balance. Either way a person must compare the processor's refund with the Wallet. Nothing corrects it automatically, and in this release no operator action lifts the hold.

The `payments.wallet-funding-reconciliation` job also asks the processor about captured fundings again, so that a dispute, or a paid refund that failed, is recorded when its report never arrives. It reads the payment's disputes and, where the funding has paid refunds, those refunds. Each funding is asked about once a day until 540 days after its last recorded change, at most 25 in a pass, longest due first. What it finds is recorded the way the report would have been, once, whether the report comes before, later or never: only a lost dispute or a failed refund moves money. The job lists a funding as `funding-returned-money-unknown` and asks again after an hour when the processor does not answer, or answers with something that cannot be acted on: a dispute without its amount, fee or currency, a status that is not known here, or a refund whose amount or currency is not the recorded one. What the same answer does say clearly is still recorded. Three such fundings end the check for that pass. After six hours without a clear answer the funding also shows in the operator read below as a `waiting` item with that reason and no `refund_id`, and the job warns. Look the payment up at the processor then; the item goes away by itself once the answer is clear, and cannot be acknowledged. A refund with another amount is on record at once as `refund_observation_conflict`. The job result gives `returnedMoney` with `checked`, `unanswered` and `found`, each found item with its funding id and `report` (`dispute-opened`, `dispute-won`, `dispute-lost`, `refund-failed` or `refund-cancelled`). A found item means that a report was missing or late: if it happens more than once, check the webhook endpoint's deliveries and its enabled events. Two things are not found this way: a refund made outside Payments, and an early fraud warning. A dispute whose recorded outcome the processor later changes is listed as `funding_dispute_outcome_conflict` and is not corrected. The native job makes the same check and logs the same reasons with hyphens, one for each funding, but does not log what it found: look for dispute and refund facts recorded by `usr_identity_system`.

Operators read all of this in `GET /api/settlement/wallet/prepaid/attention` (`payouts.reconcile`) under `wallet_funding_refund_attention`: `recorded` items are the conflicts and unidentified refund reports on record, each with its `attention_index`, and `waiting` items are refunds that cannot go on by themselves and fundings the processor does not answer for. A refused creation held beside other refunds of the payment carries `foreign_refunds` (the id, amount, currency and status of each live refund the funding did not make, as the processor's last complete list showed them) and `live_refund_total`; only this operator read and the recheck answer show them, and the settlement answer the ones it settled, never the account's own responses. `total`, `recorded_count` and `acknowledged_count` count across all accounts. `wallet_funding_refund_attention_status` is `ok`, `unbound` on a host without Payments, or `unavailable` when the Payments read failed; in the last two cases `wallet_funding_refund_attention` is `null` and Settlement's own items are still returned. A recorded matter is taken on with `POST /api/settlement/wallet/prepaid/funding-refund-attention/{fundingId}/{index}/acknowledge` (`payouts.reconcile`) and a `reason`: who, when and why are kept with it, the first acknowledgement stands, and the matter leaves `total` and `recorded_count`, moves to `acknowledged_count`, and is listed again with `include_acknowledged=true`. Acknowledging moves no money and lifts no hold. The `payments.wallet-funding-reconciliation` job returns `operatorAttentionCount` and `recordedAttentionCount`, which are that read's `total` and `recorded_count`, and `attentionCount`, which is what the pass itself could not finish, an ordinary pending refund included. It logs a warning of type `payments.wallet-funding-refund-attention` only when `operatorAttentionCount` is above zero or a refund creation was refused for good in the last 24 hours (`refusedCreations.total`, with `byCode` by the processor's code); pending refunds and acknowledged matters do not warn. On the native host the job warns with the same type and gives those two numbers as `operatorAttentionAmount` and `refusedCreationsAmount`, without the codes. Alert on that log type: a run of refusals such as `balance_insufficient` or `account_invalid` means refunds are being turned away for a reason on the platform's side, even though each one ended released.

A refused creation is released only when the processor's complete list shows no refund for that creation, no live refund the funding did not make, and live refunds that, with the refused amount, stay within what was added. Otherwise it is held as `create-rejected-unknown-live-refund`. `POST /api/settlement/wallet/prepaid/funding-refunds/{fundingId}/{refundId}/recheck` (`payouts.reconcile`) with a `reason` has Payments read the list again, now, by the same rules as the scheduled pass. The operator chooses no outcome and cannot set a listed refund aside; who asked, why and when are kept on the refund's operation record and returned as `recheck`, together with `foreign_refunds` and `live_refund_total`. A held creation that has been looked at since the list last changed is counted as acknowledged until the list shows something new. For a refund the funding did not make, work in this order: (1) read `foreign_refunds` and find at the processor who made each one and why; (2) if the processor has since failed or cancelled it, run the recheck, which then releases the reservation, and reverse any Wallet Adjustment posted for that refund; (3) if it stays paid, its money went to the original payment method and was never taken off the account's Prepaid Balance: settle it, as below.

`POST /api/settlement/wallet/prepaid/funding-refunds/{fundingId}/{refundId}/settle-outside-refund` (`payouts.reconcile`) takes refunds made outside Payments off the account's added funds and ends the refused refund they hold, both in one Wallet write or neither. The body is `{"reason": "Refunded in the processor's dashboard on 3 December.", "processor_refund_references": ["re_..."], "unrelated_adjustment_ids": []}`. Name every refund in `foreign_refunds`. Payments reads the processor's complete list again and refuses with 409, changing nothing, when the named refunds are not the whole difference (`refund_outside_settlement_list_differs`), one of them is not paid or is in another currency (`..._refund_not_paid`), the list holds one of the funding's own refunds that does not match its record (`..._list_unexplained`), or the refund is not a held refused creation (`..._not_held`). With several held creations on one funding, run the recheck on the others after settling one, so that `foreign_refunds` no longer lists what was settled. Settlement then refuses, changing nothing, with:

- `outside_refund_adjustment_review_required`: an operator posted a debit Wallet Adjustment after the funds were added, and it may already stand for the same refund. `adjustments` lists each one. Reverse the ones posted for an outside refund (`POST /api/settlement/wallet-adjustments/{id}/reverse`), name the others in `unrelated_adjustment_ids`, and send the request again. One with `adjustment_id` `null` has a page that has not caught up yet: wait and send it again.
- `outside_refund_insufficient_unspent`: what is left of the added funds, with this reservation given back, does not cover the outside refunds. Part of it was spent, is reserved for a purchase or another refund, or covers money the account owes. With several held creations on one funding, settle through one whose reservation makes up the difference. Otherwise wait for the other holds to end, and record on the support case what stays open.
- `outside_refund_unavailable`: a dispute on the funding was lost, or the lot is not there.
- `outside_refund_reservation_not_held` or `outside_refund_identity_conflict`: the reservation has ended, or one of the named refunds was settled before. If an earlier request on this funding, for this or another held creation, ended in a 503, send that request again first: until it is answered, Payments still lists the refunds it settled.

A 503 (`refund_outside_settlement_list_unavailable` or `..._unconfirmed`) means the processor or the Wallet did not answer. Send the same request again: Payments first asks the Wallet whether the settlement is already there, so nothing is taken off twice. If it keeps coming back, check in the attention read that `prepaid_balance_enabled` is `true`; with the setting off the Wallet answers nothing. Repeating a finished request answers with the same settlement. A 409 `refund_outside_settlement_already_settled` means another request ended this refund with other outside refunds. `outside_refunds` in that answer are the only ones taken off: any other one you named still has to be settled, as an outside refund with no creation held. Who asked, why, when and which refunds are kept on the refund's operation record. Example: 100.00 added, 30.00 refunded outside Payments, 80.00 asked for and refused. After settling, the account has 70.00, which it can spend or have refunded to the original payment method.

Limits. No bank payout is ever made from what the settlement gives back. If the processor later fails a settled outside refund, nothing returns its money to the added funds: refund the same amount to the original payment method again at the processor, note both refund ids on the support case, and do not settle the new one, because the balance already shows that money as gone. The new refund stays in the processor's list, so a refund of that funding the processor refuses later is held beside it with no way to end it here; record that on the support case. Never use a credit Wallet Adjustment for this. It would go to available balance, which can be paid out to a bank. With no creation held there is no reservation to end and this action does not apply; [ADR 0035](../adr/0035-prepaid-balance.md) says what to post then. If the outside refund was also recorded as an unidentified refund report, acknowledge that matter separately.

Settlement holds the funded money as Prepaid Balance ([ADR 0035](../adr/0035-prepaid-balance.md)) only where `SETTLEMENT_PREPAID_BALANCE_ENABLED` is exactly `true`. Staging sets it ([below](#prepaid-balance-in-staging)); production names it as `false` and previews do not name it. While it is off every reserve refuses as `unavailable`, no `settlement.wallet.prepaid-*` event is written, and each Wallet Funding fact from Payments is kept in `settlement_wallet_funding_kept_facts` instead of being applied. Do not install a positive test resolver, use captured/gross/available amounts as authorization, or manually credit a lot. No prepaid bank payout is implemented.

Turn the setting on in an environment only when all of these hold: order refunds that return balance credit to the buyer's Wallet are released there; every native runner that reads the Wallet stream or mirrors the changed SQL has its mirror deployed there, on staging and on production; Payments' funding gate for that environment opens in the same deployment as this setting; and the API and the worker get the setting together, which in production means `"true"` in `productionPrepaidBalanceEnv` of `infrastructure/helm/platform/runtime-values.json`, the one list for the API, its native host and the worker. Rollback: the release that added Prepaid Balance is the first that reads prepaid events, and it shipped with the setting off. Before the setting has ever been on, rolling back past it is clean. Once it has been on and a Wallet has a prepaid event, an older image cannot load that Wallet, and a native group cannot go back to a runner older than its mirror, so rollback stops at that release; turning the setting off does not change this. The release that returns a failed refund to the Prepaid Balance moves both lines: it is the earliest release on which the setting may be turned on, and it is the rollback floor from then on, because it adds `settlement.wallet.prepaid-refund-failure-credited.v1` to the Wallet stream, which no older image and no native runner older than its mirror of that release can load, and an older Settlement has no reader for `payments.wallet-funding-refund-failed`. Never turn the setting on while an older image can still be deployed or rolled back to. Kept facts are applied per account in the order they arrived: by a worker that starts with the setting on (up to 500 accounts, without holding up its start), at the start of each `settlement.payout-reconciliation` run (up to 100 accounts, every five minutes by default), and by each arriving fact (its own account, then up to 25 more). `GET /api/settlement/wallet/prepaid/attention` (`payouts.reconcile`) reports `prepaid_balance_enabled`, `kept_funding_fact_count`, `held_funding_fact_count`, the `held_funding_facts` oldest first (each with `held_reason` and, when an operator set its funding aside, `set_aside` with `by`, `reason` and `at`), `failing_funding_fact_count`, the `failing_funding_facts` that have failed most often first (each with `attempt_count`, `last_failure_reason`, `next_attempt_at` and `applying_until`), `kept_funding_fact_action_count`, the `kept_funding_fact_actions` newest first (every set-aside and return with `by`, `reason` and `at`, kept after the fact has been returned or applied), and the open Refund Reservations, Refund Exceptions and lost disputes; `limit` (at most 200) sizes all four lists and `offset`, `held_offset`, `failing_offset` and `actions_offset` page them; `GET /api/settlement/wallet/prepaid/accounts/{accountId}` reads one account's lots. The catch-up is done when the kept count equals the held count. An account whose oldest kept fact cannot be applied is tried again after one minute, then after twice as long each time, at most an hour apart, for as long as the fact is kept; accounts that have not failed are always taken first, and a fact that arrives for a failing account is kept behind the failing one. A `failing_funding_fact_count` above zero that does not fall means those accounts need a look: read `last_failure_reason` on the account's row in `failing_funding_facts`, and the worker's `settlement.prepaid_balance.kept_facts_account_failed`, `kept_facts_applied` and `kept_facts_failed` logs, before doing anything else. Where the native host runs `settlement.payout-reconciliation`, the scheduled pass logs an error with the account and `kept-funding-waits`, `kept-funding-held` or `kept-funding-unavailable` instead of those three. It logs only the first eight names of a pass, payouts first, so read the counts here and not the log to know how many accounts wait. The scheduled pass, a worker's start and an arriving fact each record the reason on the row; the first two also write that log each time they try the account. With `kept-funding-unavailable` nothing could be recorded: the next pass tries the account again, and if the same account keeps coming back, hand the job back to TypeScript. A failing fact also keeps its account's later fundings waiting, charged to the original payment method and not shown.

When the reason shows the fact can never be applied, set it aside. It moves no money, holds that fact and later facts of the same funding as `set-aside-by-operator`, and lets the account's other fundings apply on the next pass. Only a fact that has failed three times in a row can be set aside, which is at least three minutes after its first failure and about ten when only the five-minute job tries it. Every set-aside and return needs a reason of at most 500 characters; who acted, when and why is recorded with the change and stays in `kept_funding_fact_actions` for good. There is no admin page for these actions. Use the API with an operator session that holds `payouts.reconcile`, or the MCP tools, which call the same services under the same permission and answer with the same bodies:

- Read: `GET /api/settlement/wallet/prepaid/attention`, or `settlement.list-prepaid-attention` with optional `limit`, `offset`, `heldOffset`, `failingOffset` and `actionsOffset`. The MCP read answers with Settlement's own members only: `wallet_funding_refund_attention`, and the recheck, settlement and acknowledgement of Wallet Funding Refunds, are on the API only.
- Set aside: `POST /api/settlement/wallet/prepaid/kept-facts/{event_id}/set-aside` with the JSON body `{"reason": "Why this fact can never be applied."}`, or `settlement.set-aside-kept-funding-fact` with `eventId`, `reason`, a new UUID as `idempotencyKey`, `confirmed: true` and `confirmationText` equal to the tool's title, `Set Aside Kept Funding Fact`.
- Return: `POST /api/settlement/wallet/prepaid/kept-facts/{event_id}/return` with the JSON body `{"reason": "What changed, so it can be applied now."}`, or `settlement.return-kept-funding-facts` with the same arguments and its own title, `Return Kept Funding Facts`, as `confirmationText`.

`event_id` is the fact's `event_id` in the attention read. The API answers 400 without a usable reason, 404 when no kept fact has that id, and 409 with `outcome` `refused` and a `reason` when the fact is not in a state the action fits; the MCP tools return the same refusal as their answer. Set-aside refusals: `not-failing` (fewer than three failures), `already-held`, `being-applied` (a pass began applying it; ask again at `retry_at`, at most two minutes later), `already-applied` (the Wallet already shows the fact, so nothing is left to settle for it) and `changed` (read the list again). Return refusals: `not-set-aside`; a fact held as `refund-without-reservation` or `refund-failure-contradicted` is never returned.

After a set-aside, read the attention list again and settle by hand only a fact still listed in `held_funding_facts` as `set-aside-by-operator`. If `kept_funding_fact_actions` shows `applied` for it, a pass that was already under way applied it and nothing is left to settle. Then either settle that funding from Payments' record with a balance correction ([Wallet Adjustment Operations](#wallet-adjustment-operations)) and never return its facts, because returning would move the money a second time, or, once the cause is fixed and nothing was settled by hand, return its facts. A returned funding's lot is added after the lots of fundings applied in the meantime, so it is spent later than its capture time suggests; totals are unaffected.

What is at stake while a fact is set aside depends on the fact, and was already at stake while it kept failing:

- A captured funding: the person was charged and the Wallet shows nothing. The account is owed the requested amount.
- A lost dispute: the processor has already taken the disputed amount and the dispute fee from the platform. The funding's lot is still in the Wallet and can be spent, a refund of it can still be reserved, and the fee is not charged. The platform's exposure is the disputed amount plus the dispute fee. To end it, return the fact as soon as the cause is fixed: the whole amount is then taken back from that lot, other lots and available balance, below zero if need be. If it can never be returned, post a debit Wallet Adjustment for the disputed amount and the fee without delay; it comes off what the account can spend and withdraw.
- A paid refund: the money has gone back to the original payment method. Its Refund Reservation stays active, so that part of the lot cannot be spent or refunded again, but `prepaid_balance_amount` and the liability total stay too high by the refund amount until the fact is returned and applied. No command edits a lot. If the fact can never be returned, tell finance the amount the total is too high by, because every later liability run counts it too and can report a shortfall of that size; the money itself is right, because the reserved part cannot be spent.
- A failed refund: the money did not reach the original payment method and is not back in the Prepaid Balance either. The account is owed the refund amount. A fact that fails only because a report that the refund was paid is unchecked, or because Payments cannot be asked, is waiting and not broken: leave it. Setting it aside answers nothing, and a returned fact is still checked with Payments before any credit.

A held fact (`held_reason` `refund-without-reservation`) is a paid refund of a funding that was never credited here, with that funding's other facts. The funding is deliberately not credited and nothing applies a held fact later. Work out what the account is owed from Payments' record of that funding and its refunds, settle it with a balance correction, and leave the held rows as the record. A refund made at the processor outside Payments produces no refunded fact at all, with the setting on or off; Payments shows it to operators beside a refund creation the processor refuses for that payment (above). The lot still holds that money and no command edits a lot. When a refused creation of the same funding is held beside it, follow case (3) above and not this step, because the held reservation already keeps that money back. Otherwise post a debit Wallet Adjustment for the refunded amount: it comes off what the account can spend and withdraw. The adjustment comes from available balance, so where that is smaller the account shows a negative balance until earnings cover it: payouts are blocked, and a balance that stays past the collections threshold and grace period pauses its listings, although the lot still covers the amount. Agree with the account how it is settled before then. A refund request refused while the setting was off reserved nothing and sent nothing to the processor; that answer is final for that refund id, and the account asks again with a new id once the setting is on and its funding is credited.

Turning the setting off after it has been on hides nothing: existing lots still show, still count as liability and are still spent first, and a lost dispute already recorded is still taken back when its hold ends. New fundings, paid refunds and lost disputes are kept until it is on again, reserves are refused, and a Refund Reservation that was active stays set aside. Payments reads the same setting in its own process: while it is off it quotes and starts nothing, and Wallet Funding reconciliation closes idle payment forms but not a bank debit in processing. A payment form that was already open can still charge until that run. Such a capture is kept like any other and does not show in the Wallet until the setting is on again, so check `kept_funding_fact_count` after the next reconciliation run and refund or credit what arrived if the setting stays off.

### Prepaid Balance in staging

Staging has the setting on, so that adding money by card can be proven there with Stripe test cards. The API and the worker get it from one list, `stagingPrepaidBalanceEnv` in `infrastructure/helm/platform/runtime-values.json`, so they cannot differ within a release. Staging needs none of the `PRODUCTION_WALLET_FUNDING_*` variables. Previews leave the setting off: the page says that adding funds is not open.

Payments Terms do not have to be published for it. Do not activate the `payments-terms` consent in staging while its version is unpublished: every account would then be refused as `funding_payments_terms_required`, also one that accepted.

During the release that turns the setting on, pods from before and after it run side by side until it finishes. No money is lost in that time:

- An older API pod refuses a quote or a payment as `funding_prepaid_balance_off`. Try again later. A refund to the original payment method that it refuses is final for that refund id; ask again with a new one.
- A newer API pod starts the payment. If the older worker sees the capture, it keeps the fact, and the Wallet shows the money after a newer worker starts or after the next `settlement.payout-reconciliation` run.
- The older worker's Wallet Funding reconciliation cancels a payment that is not yet paid. There was no charge; start again.

Fundings that staging captured before the setting was on are kept facts too, and that release applies them, lost disputes included. An older test account can therefore gain a Prepaid Balance or go below zero. Before a proof, read `GET /api/settlement/wallet/prepaid/attention`: `prepaid_balance_enabled` is `true`, `kept_funding_fact_count` equals `held_funding_fact_count`, and `failing_funding_fact_count` is zero.

After the first funding in staging is credited, check that the three native jobs that read whole Wallets there still complete: `settlement.spend-hold-sweep`, `settlement.seller-funds-release` and `settlement.account-linkage-closer`, and that the first two log no `Native scheduled job item failed; the job runs again when it is next due.` for a hold or an entry. If one does not complete or logs that, stop new fundings as below. Once a staging Wallet holds a prepaid event, never deploy or roll staging back to an image older than the release that returns a failed refund to the Prepaid Balance ([#14121 Return a refused or failed wallet funding refund to the Prepaid Balance](https://github.com/chase-sets/chase-sets/pull/14121)).

To stop new fundings in staging, do not turn the setting off once a Wallet holds a Prepaid Balance: refunds to the original payment method would be refused, and captures, paid refunds and lost disputes would wait unapplied. Revise the `payments.wallet-funding-limits` policy in the platform policy console instead, with `"allowedMethods": []` and every other member unchanged. No release is needed. New quotes and payments are then refused as `funding_method_not_allowed`, while a payment already started can still be paid and is credited, refunds to the original payment method go on and disputes are still taken back. To open it again, revise the policy with `"allowedMethods": ["card"]`. Turning the setting off by a release is only for a fault in Settlement's own handling of these facts, and the facts then stay kept until it is on again.

`STAGING_SMOKE_WALLET_FUNDING_AMOUNT` optionally adds a test-mode application quote/create leg to the existing money smoke. Leave it unset where Prepaid Balance is off: the quote is refused as `funding_prepaid_balance_off` there, and the leg fails the smoke. On staging set it only after the release that turned the setting on has finished, because that release's smoke can still reach an older API pod, and clear it before stopping new fundings. Its redacted output is not capture/dispute proof. The host attaches `walletFundingStagingProof` on the deployed head after observing create, capture and dispute; #7813 AC8 separately owes the successful integrated partial-refund proof with its real lot and reservation. Do not claim direct provider operations or synthetic tests as that integration proof.

## Fraud And Payout Controls

- Marketplace blocks high-dollar listing publication for accounts without listing photo evidence and trusted seller status or established reputation. High-dollar drafts can exist, but they cannot become active buyer-visible listings until the publication policy clears.
- Identity owns the `trusted-seller` Account Badge. Use it only after operational review. Settlement owns Payout Review Holds when Stripe, support, fulfillment, or operations finds seller-risk signals that should extend payout review clearance.
- Payments sends non-PII marketplace risk metadata to Stripe Checkout Sessions and PaymentIntents: internal payment/order ids, buyer account id, seller account ids/count, max seller order amount, high-dollar flag, platform-held funds strategy, fulfillment-required flag, and whether client IP/user-agent were collected.
- Checkout uses explicit fee-category selection for launch (`card`, `us_bank_account`, or platform credit) so Marketplace Checkout Fee quotes match the provider request. Card-category sessions dynamically offer card-rail methods (cards, Apple Pay, and Google Pay). The marketplace's payment forms turn Link off, because Stripe pre-ticks its save option and then asks for a phone number before paying. Bank-category sessions remain `us_bank_account` only. Do not enable methods with different fee or settlement semantics without adding a matching category and quote policy first.
- In Stripe Dashboard, enable [Radar](https://docs.stripe.com/radar), [Radar rules](https://docs.stripe.com/radar/rules), and [metadata-backed Radar rules](https://docs.stripe.com/metadata) for high-dollar orders, repeated failed attempts, risky payment methods, and suspicious account/order patterns. Keep automatic 3DS enabled for card payments.
- For Connect risk, use [Radar with Connect](https://docs.stripe.com/connect/radar) and enable [Radar for Platforms](https://docs.stripe.com/radar/radar-for-platforms) when available. Use connected-account rules and reviews to pause payouts, request identity document/selfie verification, set reserves, or reject accounts that show card-cashing, no-intent-to-fulfill, or related-account fraud patterns.
- Stripe Radar checks external charges and can block or review payments, but it does not prove possession, carrier handoff, delivery, or buyer satisfaction. Settlement release gates remain mandatory even when Stripe reports normal payment risk.

## Closed Accounts With Money

An account can't be closed while its Wallet holds or owes money, while a purchase, a refund to a card or a lost dispute still has money set aside, or while a payout is under way (`requested` or `in-transit`) or failed and its money is not back in the Wallet yet. The refusal (409 `account_close_wallet_not_empty`) says what is in the way. A 503 `account_close_wallet_unavailable` means that the Wallet couldn't be read and nothing was closed: try again. A platform operator can still close an account for `policy-violation`, `fulfillment-failure`, `payment-risk` or `identity-verification`, whatever its Wallet holds.

Closing can't be undone, and nobody can sign in to a closed account, so an operator settles what is left. Money Health lists those accounts: `closed_account_balances` in `GET /api/settlement/money-health`, at most 25, the longest unchanged first, with the full count in `closed_account_balances_total`. Only a caller with `payouts.platform.view` gets these fields. A `closed_account_balances_status` of `unavailable` or `unbound` means that the list couldn't be read, not that it is empty. An account can also appear here after it closed with an empty Wallet, for example when a bank returns a completed payout.

Settle each one on a support case, with a Wallet Adjustment as the record ([Wallet Adjustment Operations](#wallet-adjustment-operations)):

1. From sales: agree with the owner and Finance how it is paid. After it is paid, post a debit Wallet Adjustment for the amount.
2. Not available yet: wait until it is available, then settle it as sales money.
3. Added by card: refund it to the card at the processor, then post a debit Wallet Adjustment for the same amount. The added funds keep showing, with the adjustment against them, so the account stays on the list. The card fee is not returned.
4. Owed: when the owner has paid, post a credit Wallet Adjustment for what they paid.

An account leaves the list when its available, pending and added amounts are all zero. One whose amounts only add up to zero stays, after all the others. That can be an account settled by step 3, or one with a debt next to money that is still pending, so check its support case before you leave it.

## Launch Readiness

- Required environment: `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`, and `STRIPE_CONNECT_ACCOUNTS_API`.
- Production marketplace launch additionally requires `PRODUCTION_MARKETPLACE_PROMOTION_APPROVED=true`, a `PRODUCTION_MARKETPLACE_PROMOTION_REFERENCE` pointing to the final launch review record, `PRODUCTION_MARKETPLACE_CHECKOUT_FEE_APPROVED=true`, a `PRODUCTION_MARKETPLACE_CHECKOUT_FEE_REFERENCE` pointing to the Payments fee approval record, `PRODUCTION_PAYOUT_FEE_APPROVED=true`, a `PRODUCTION_PAYOUT_FEE_REFERENCE` pointing to the Settlement payout-fee launch record, `PRODUCTION_CHECKOUT_LAUNCH_EVIDENCE_APPROVED=true`, a `PRODUCTION_CHECKOUT_LAUNCH_EVIDENCE_REFERENCE` pointing to the Checkout readiness record, `PRODUCTION_STRIPE_MONEY_OPERATIONS_APPROVED=true`, a `PRODUCTION_STRIPE_MONEY_OPERATIONS_REFERENCE` pointing to the live Stripe money operations record, approved launch supply measurement evidence, `PRODUCTION_MARKETPLACE_PUBLIC_ENABLED=true`, approved Tax readiness evidence, Stripe live-mode keys, embedded dashboard-none Connect payout setup proof on `https://marketplace.chasesets.com/account/payouts/setup`, EasyPost production mode, and complete Amazon SES transactional email configuration. The payout-fee pair is launch attestation only and is not a runtime switch. Tax readiness may approve a no-provider launch only while state-by-state nexus tracking shows no jurisdiction requires collection; set `TAX_PROVIDER_BACKED_QUOTES_REQUIRED=true` before collecting sales tax in any jurisdiction. Keep the public switch off while production remains landing-profile only.
- `STRIPE_API_BASE_URL` is optional and should normally be unset outside adapter tests or controlled sandbox endpoints.
- Money Health must show provider diagnostics, platform balance forecast, payout issues, and reconciliation history.
- Payout Operations must show recent provider idempotency keys.
- Payment webhooks must cover checkout completion, async failure, expiration, refunds, and disputes.
- Stored-payment webhooks must cover setup success, setup failure, payment-method detach, and saved-during-payment capture facts. Reconciliation must compare Payments-owned Saved Checkout Instruments with Stripe PaymentMethod state and mark stale methods `setup-required` or `removed` without deleting historical payment references.
- Connect webhooks must cover account/readiness updates, `payout.paid`, and `payout.failed`.
- Support must be able to open structured buyer and seller order issues before production marketplace launch, because support holds can block settlement release and support resolutions can produce refunds.
- Run `pnpm run verify` before deployment. DB-backed rollout checks belong in `pnpm run verify:db` when database compatibility is in scope.

## Local Stripe Runtime

The platform API can run with either the real Stripe gateway or the fake local payment gateway.

Stripe mode uses:

- `STRIPE_SECRET_KEY`: server-side Stripe API key used to create and update payment intents.
- `STRIPE_PUBLISHABLE_KEY`: buyer-facing Stripe key returned with payment intent client data.
- `STRIPE_WEBHOOK_SECRET`: signing secret used to verify inbound Stripe Payments webhook payloads.
- `STRIPE_CONNECT_WEBHOOK_SECRET`: distinct signing secret used to verify inbound Stripe Connect money-movement webhook payloads. Staging startup fails if this variable is missing; it must not silently reuse `STRIPE_WEBHOOK_SECRET`.
- `STRIPE_WEBHOOK_SECRET_PREVIOUS`: optional comma-separated prior Payments webhook secrets accepted during rotation overlap.
- `STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS`: optional comma-separated prior Connect webhook secrets accepted during rotation overlap.
- `STRIPE_CONNECT_ACCOUNTS_API`: which Stripe Accounts API connected payout accounts use, `v1` or `v2`. Production uses `v2`. [Stripe Connect Accounts v2](./stripe-connect-accounts-v2-migration.md) has the differences and the steps for moving an environment.
- `STRIPE_API_BASE_URL`: optional override for Stripe API calls in non-default environments or tests.

For local development, keep real Stripe values in `deployables/platform-api/.env.local` when you want to exercise real Stripe flows. If any required Stripe value is missing, the platform API falls back to the fake payment gateway so local startup works without webhook forwarding.

Webhook callbacks are mounted by the platform API at `/api/payments/provider/webhooks`. The account payment routes stay under `/api/marketplace/account/payments`.

### Rotate Stripe webhook secrets

Rotate Payments and Connect endpoint secrets independently. Before changing a current secret, copy it into the matching comma-separated `*_WEBHOOK_SECRET_PREVIOUS` variable and deploy. Roll the endpoint secret in Stripe, promote the new value into the current variable, and deploy again while retaining the prior value. Confirm signed deliveries succeed, then clear the previous-secret variable and deploy once more. Never log or paste webhook secrets or raw `Stripe-Signature` headers into deployment evidence.

### Replace the Payments endpoint API version

Stripe endpoint API versions cannot be updated in place. Verification checks
the registry's exact API version, including when `create-canonical` reuses an
existing endpoint. Do not manually edit or replace shared endpoints.

Use `stripe:webhook-endpoint -- replace-version --environment <environment>
--phase prepare` through the protected deployment entry point. Production
also requires the existing exact creation confirmation. The production
creation workflow offers `replace-version` with `prepare` and `complete` phases;
both remain main-only and environment-approved.

Just before an authorized production `create-canonical` or `replace-version`
`prepare` run, create a one-day fine-grained GitHub personal access token for
`chase-sets/chase-sets` only, with **Environments: Read and write** and no other
optional permission. Store it as `ENVIRONMENT_SECRETS_TOKEN` only in the
protected `production` environment. Once the run ends, even on failure or
cancellation, delete the environment secret and revoke the token. If recovery
requires another writing run, use a fresh token. `complete` does not use it.

Preparation retains the old enabled endpoint, writes its current secret plus existing overlap keys to
`STRIPE_WEBHOOK_SECRET_PREVIOUS`, then writes the new key to
`STRIPE_WEBHOOK_SECRET` through the write-only destination. It never prints
either key. A failed handoff removes only the new endpoint. A prepared retry
reuses the new endpoint; an interrupted unprepared create is replaced rather
than multiplying endpoints.

Deploy both current and previous keys and confirm that the API rollout has
consumed them before running `--phase complete --delivery-event <event-id>`.
Use the protected deployment's force-deploy option if redeploying the same
release; the deploy refreshes the API pods even when the image is unchanged.
With only an event ID, completion retrieves the Event from Stripe. It rejects
mismatched identity, mode or API version, then replays with the new key through
the canonical deployed verifier. It retires the old endpoint only on success
or the verifier's exact acknowledgement that the event ID is already in the
Payments inbox. That acknowledgement is not a second domain write or evidence
that the original event's domain processing succeeded. Confirm Stripe-originated
delivery to the new endpoint separately before clearing previous keys.
Failed replay retains both endpoints and is safe to retry. Do not clear prior
keys until old in-flight deliveries have drained. Keep deployment approvals
and use isolated test mode for implementation evidence, never shared staging
or production from an implementation seat.
The same script supports `--environment sandbox --base-url <isolated-https-origin>`
for that evidence. It refuses live keys and shared Chase Sets origins in sandbox
mode. Use an isolated write-only secret sink when exercising the exported
operation from the test-mode verifier.

If the stored Stripe Event has the account's older API version, use the
production creation workflow's `use_signed_delivery_capture` switch on
`replace-version` / `complete`, with the same `delivery_event` ID. In the
approved rotation window, the production operator obtains the exact request
body and `Stripe-Signature` header of a fresh delivery to the new endpoint
through approved private capture. Do not reconstruct the body from a JSON
viewer. If exact bytes and header cannot be obtained privately, stop and retain
the old endpoint. Do not change Workbench defaults or rewrite the Event.

Write a private temporary JSON file with string fields `rawBody` (the
unmodified body) and `signatureHeader` (the complete header), at most 48 KiB
in UTF-8. From that file, set the write-only `STRIPE_WEBHOOK_DELIVERY_CAPTURE`
secret in the GitHub `production` Environment (for example, with
`gh secret set STRIPE_WEBHOOK_DELIVERY_CAPTURE --env production < "$capture_file"`
from a trusted Bash terminal). Never use a dispatch string, log, or artifact for
the capture. Coordinate Environment approval and a fresh delivery so replay
starts within the five-minute signature window. The runner passes a private
temporary file as `--delivery-file`, removes it on exit, and authenticates the
original bytes with the target key before accepting the capture's event facts.
Delete the Environment secret and the local capture promptly after the run,
including on failure, timeout, or cancellation. Use a new capture for retry.

When the dev stack includes `platform-api`, `pnpm run dev` starts the Dockerized Stripe listener automatically if `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` are present in `deployables/platform-api/.env.local`. The dev system waits for that listener to emit its session-specific webhook signing secret, writes `STRIPE_WEBHOOK_SECRET` and `STRIPE_CONNECT_WEBHOOK_SECRET` into the current worktree's `.env.sandbox.local`, and then starts `platform-api` so the API comes up on the real Stripe gateway. You can still run `pnpm run stripe:listen` manually if you want the listener in a separate terminal; it forwards payment events to `/api/payments/provider/webhooks` and Connect events to `/api/settlement/provider/money-movement/webhooks` by default.

## Stripe Connect Notes

- The target account experience is documented in [ADR 0006: Stripe Connect Custom Account Experience](../adr/0006-stripe-connect-custom-account-experience.md). The Accounts API boundary is documented in [ADR 0014: Stripe Connect Accounts API Boundary](../adr/0014-stripe-connect-accounts-api-boundary.md). Chase Sets uses embedded payout setup and payout account management for launch.
- Target connected accounts use dashboard-none, application-collected payout setup. With `STRIPE_CONNECT_ACCOUNTS_API=v1`, proof must show `controller[stripe_dashboard][type]=none`, `controller[losses][payments]=application`, `controller[fees][payer]=application`, and `controller[requirement_collection]=application`. With `v2`, the equivalent proof is Accounts v2 recipient configuration with `dashboard: "none"` and `defaults.responsibilities.* = "application"`.
- The Stripe Connect adapter creates payout accounts with `dashboard: "none"` and returns embedded Account Session client secrets for payout setup and payout account management.
- Payout setup and payout account management should be Chase Sets-hosted pages that create Stripe Account Sessions and render Connect embedded components. Account Session client secrets are response-only browser credentials and must not be persisted.
- Configure platform API with `STRIPE_SECRET_KEY`, `STRIPE_CONNECT_WEBHOOK_SECRET`, and `STRIPE_CONNECT_ACCOUNTS_API` for Stripe Connect money movement; production startup fails without the separate Payments and Connect webhook secrets, and invalid Accounts API values fail closed.
- Hosted Account Links and Express login links are not launch-supported payout setup or account-management paths.
- Existing connected accounts whose provider posture reports `dashboard: "express"` or `dashboard: "full"` are launch blockers until Support and Operations either clean them up or approve a fresh dashboard-none connected payout account outside checkout.
- Settlement records provider-neutral account posture from Stripe readiness refreshes and account webhooks: dashboard access, losses collector, fees collector, and requirements collector. Target custom accounts report `dashboard: "none"` and all collectors as `application`. `express`, `full`, and `unknown` are migration/manual-review signals.
- Settlement never collects or stores payout destination account numbers, tax identity details, verification documents, Account Session client secrets after response, webhook signatures, raw provider payloads, or provider dashboard credentials.
- Stripe-connected accounts are configured for manual payout schedules by the Stripe adapter so marketplace payouts remain account-requested and settlement-triggered.
- Buyer payments remain platform-held: payment creation must not set Stripe `transfer_data`, `on_behalf_of`, direct connected-account charge headers, or destination-charge behavior. On-demand payouts move funds later through a platform-balance transfer to the connected account followed by a connected-account payout in that account context.
- Public account payout APIs can create embedded setup/account-management sessions, refresh readiness, preview payouts, and request payouts. Provider readiness cannot be manually overwritten through public account routes.
- Payout requests use a preview/confirmation step, enforce USD-only amount policy, and keep payout destination details inside Stripe embedded components.
- Provider webhook signatures are verified with a timestamp tolerance to reduce replay risk.
- Processed provider webhook event ids are stored so duplicate provider events are ignored and auditable.
- Stripe stays behind the money movement adapter. Settlement owns wallet debits, payout requests, failure reversals, read models, and reconciliation decisions; Stripe owns embedded payout setup components, external payout destination collection, transfer execution, connected-account payout execution, and webhook signing.
- Register the Connect webhook endpoint for `account.updated`, `account.external_account.created`, `account.external_account.updated`, `account.external_account.deleted`, `payout.paid` and `payout.failed`, whichever Accounts API is selected. The `v2.core.account` events need a destination of their own; see [Stripe Connect Accounts v2](./stripe-connect-accounts-v2-migration.md). Settlement consumes them through the unauthenticated provider webhook mount and maps them into provider-neutral payout/readiness events.
- Existing payout readiness and payout read models backfill provider fields with nullable references and conservative setup defaults, so old rows remain readable.

### Fresh Launch Provider Posture

Default policy: launch only with embedded dashboard-none connected payout accounts. Chase Sets is unreleased, so there is no customer-visible hosted account base to preserve.

Do not replace or mutate a provider account automatically during checkout or payout setup. If a connected account reports `dashboard: "express"`, `dashboard: "full"`, or responsibility collectors outside the target `application` posture, treat it as launch cleanup outside checkout. Support and Operations can either retire the test account, create a fresh dashboard-none connected payout account for the account, or block production money operations approval until the posture is resolved.

Operator flow:

1. Refresh payout readiness or replay recent Connect account webhooks so provider posture facts are current.
2. Review any non-dashboard-none or responsibility-mismatch posture in the private money operations evidence workspace.
3. Keep checkout, cart, Sell List, and payout setup from becoming a migration surface; provider cleanup happens before launch approval, not during customer checkout.

## Shared Stripe Sandbox Environments

Staging is the complete Stripe sandbox proof environment. PR previews and remote
dev sessions are useful for API, browser, Connect setup-session, and synthetic
webhook-signature checks, but they are not complete Stripe-delivered webhook
proof unless their dynamic webhook endpoint lifecycle is automated.

Staging Stripe webhook endpoints:

- Payments: `https://marketplace.staging.chasesets.com/api/payments/provider/webhooks`
- Connect money movement: `https://marketplace.staging.chasesets.com/api/settlement/provider/money-movement/webhooks`

Stripe Dashboard owns the persistent shared-environment destinations; Terraform
does not create them. Use the repository probe before editing a destination:

```bash
STRIPE_SECRET_KEY=sk_test_... pnpm run ops stripe:webhook-endpoint -- verify --environment staging
STRIPE_SECRET_KEY=sk_live_... pnpm run ops stripe:webhook-endpoint -- verify --environment production
```

The probe is mode-bound and read-only. It requires one enabled canonical
Payments destination and reports legacy matches plus missing events from the
repository registry. Under `connect` it reports the Connect destination the same
way, against the event list for connected accounts, and whether it receives events from
connected accounts. It answers `unknown`, and fails, when Stripe's event
destination list does not show that; check the destination in the Stripe
Dashboard then. In production it looks for the Connect destination on both
`marketplace.chasesets.com` and `chasesets.com`. Production is always
verify-only. To migrate the one known dash-form staging destination, run:

```bash
STRIPE_SECRET_KEY=sk_test_... pnpm run ops stripe:webhook-endpoint -- repoint-staging --environment staging
```

That command accepts only a test-mode key, mutates only the exact
`marketplace-staging.chasesets.com` Payments destination, sends only Stripe's
`url` update field, and refuses missing, duplicate, or ambiguous matches. It
therefore preserves the destination id, signing secret, status, and enabled
events. If the canonical URL already exists, it is an idempotent verification.

Endpoint event coverage should follow
`infrastructure/stripe-config/webhook-events.json` where the Stripe account has
the corresponding capability. Do not remove existing subscriptions to make an
update pass. Stripe can reject an entire endpoint update when a feature-gated
event such as Shared Payment Token events is not enabled for the account; add
the remaining supported events without treating unavailable feature-gated
events as proof of URL drift. Saved-payment setup verification requires
`setup_intent.succeeded`, `setup_intent.setup_failed`, and
`payment_method.detached`.

GitHub environment configuration:

| Environment | Required Stripe secrets | Required Stripe variables | Webhook proof expectation |
| --- | --- | --- | --- |
| `preview` | `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET` using Stripe test-mode values | none | Signed webhook probes and seller-flow smoke only. No Stripe Dashboard endpoint is created for dynamic PR domains. |
| `staging` | `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET` using a dedicated Stripe test-mode sandbox configuration | Optional `STAGING_SMOKE_ORDER_IDS`, `STAGING_SMOKE_BALANCE_CREDIT_AMOUNT`, `STAGING_SMOKE_PAYMENT_METHOD_CATEGORY`, `STAGING_SMOKE_CREATE_PAYMENT`, `STAGING_SMOKE_PAYOUT_AMOUNT`, `STAGING_SMOKE_REQUEST_PAYOUT` | The staging deploy validates runtime Stripe configuration and seller-flow smoke only. Stripe Dashboard-delivered webhook proof is launch evidence, not deploy configuration. |
| `production` | Stripe live-mode secrets only when production marketplace proof or public marketplace traffic is enabled | Production launch evidence and Stripe money operations approval variables | Live proof only under the production proof controls below. |

For staging, create or confirm the two Stripe Dashboard test-mode webhook
destinations above, trigger one representative Payments event and one Connect
money-movement event, confirm the matching provider event rows in Chase Sets,
then store the Stripe `evt_...` ids, destination configuration, provider row
query output, checked-at timestamp, operator, and commit/run reference in the
private evidence store and reference that record from the staging sandbox smoke
or launch readiness records. Do not store raw Stripe event ids or one-time webhook
delivery references as GitHub Environment variables; they are evidence facts,
not deploy configuration. For a private evidence-only smoke run, set
`STRIPE_MONEY_SMOKE_REQUIRE_DELIVERED_WEBHOOKS=true` and pass the record through
the ephemeral `STRIPE_WEBHOOK_DELIVERY_EVIDENCE_REFERENCE` process environment.
The smoke test records the reference under `webhookChecks.stripeDelivered`; its
`webhookChecks.signedProbe` object is only a local signature and routing probe.

For a Payments destination change, use a fresh Stripe-created test object tied
to a Payments-owned target; do not use manual redelivery as the acceptance
probe. Wait for Stripe to report zero pending webhooks, then query only the
support-safe inbox columns for the fresh event:

```sql
SELECT provider_event_id, event_kind, received_at
FROM payments_provider_webhook_events
WHERE provider_event_id = '<private evt reference>';
```

Do not select `payload_json`. Store the event id, the sanitized query row,
checked-at timestamp, endpoint configuration, operator, and commit/run reference
in the private evidence record. A synthetic Stripe event with no Payments-owned
target can exercise routing but can fail the handler; it does not replace a
successful inbox-row proof.

## Stripe Money Smoke Test

Use the executable smoke test before enabling Stripe money movement in a shared or production-like environment. It runs with Stripe test keys by default. Live-key runs are allowed only for approved production proof collection and require an explicit launch evidence reference.

Required environment:

- `PLATFORM_API_BASE_URL`
- `STRIPE_SECRET_KEY` using a `sk_test` key, or a `sk_live` key only when `STRIPE_MONEY_SMOKE_ALLOW_LIVE=true`
- `STRIPE_PUBLISHABLE_KEY` using a matching `pk_test` key, or a `pk_live` key only when `STRIPE_MONEY_SMOKE_ALLOW_LIVE=true`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_CONNECT_WEBHOOK_SECRET`

Optional shared-environment proof variables:

- `STRIPE_MONEY_SMOKE_ENVIRONMENT`: `preview`, `staging`, `production-proof`, or another operator label printed in the smoke output.
- `STRIPE_MONEY_SMOKE_REQUIRE_DELIVERED_WEBHOOKS=true`: requires recorded Stripe-delivered webhook proof before the smoke run proceeds.
- `STRIPE_WEBHOOK_DELIVERY_EVIDENCE_REFERENCE`: private evidence record that ties the delivered Stripe `evt_...` ids to the Stripe Dashboard destination configuration and Chase Sets provider event rows.

For live production smoke, set `STRIPE_MONEY_SMOKE_ALLOW_LIVE=true`, point `PLATFORM_API_BASE_URL` and `MARKETPLACE_WEB_BASE_URL` at the approved production host, authenticate with an operator-controlled seller session, run `pnpm run stripe:money-smoke -- --check-env`, then run the approved live smoke command. Final launch evidence uses the embedded payout setup page.

The authenticated seller-flow smoke creates an embedded payout setup Account
Session and then refreshes provider-neutral payout readiness. The smoke fails
unless the refreshed readiness matches the Account Session provider reference,
reports `payout_account_dashboard: "none"`, and reports
`losses_collector`, `fees_collector`, and `requirements_collector` as
`application`. Passing output includes `sellerFlow.embeddedDashboardNone` as
the sandbox proof summary for embedded dashboard-none setup over
hosted setup. The smoke still redacts Account Session client secrets
and reports only `clientSecretPresent: true`.

For authenticated payout-flow checks, set one of:

- `PLATFORM_API_AUTHORIZATION`
- `PLATFORM_API_COOKIE`

If a bearer token or cookie is not already available, the smoke test can sign in
with `SMOKE_SELLER_EMAIL`, `SMOKE_SELLER_PASSWORD`, and
`PLATFORM_AUTH_BASE_URL`. To create a throwaway owner account before
running payout checks instead, set `SMOKE_REGISTER_SELLER=true` with
`SMOKE_SELLER_EMAIL` and `PLATFORM_AUTH_BASE_URL`. The smoke gives that
account a random password that it neither prints nor keeps. The legacy
`PLATFORM_ADMIN_EMAIL` and `PLATFORM_ADMIN_PASSWORD` fallback is only useful
when that account has payout permissions.

Optional authenticated preview checks:

- `STRIPE_MONEY_SMOKE_ALLOW_LIVE=true`: permits a live-key production proof run only when `PLATFORM_API_BASE_URL` is `https://chasesets.com` or `https://admin.chasesets.com` and `PRODUCTION_STRIPE_MONEY_OPERATIONS_REFERENCE` or `PRODUCTION_MARKETPLACE_PROOF_REFERENCE` is set.
- `SMOKE_REGISTER_SELLER=true`: legacy smoke variable name; registers a new owner account before checking payout flows. With `STRIPE_MONEY_SMOKE_ENVIRONMENT=staging`, the platform admin session of the smoke suspends that user at the end of the run, also of a failed one. The same three conditions as for `SMOKE_SELLER_CHANGES` apply. If the suspension fails, the run warns "Staging smoke seller not suspended" and keeps its outcome; suspend the user in the admin then. A run that is cancelled, or that fails while it registers, suspends nobody and says nothing about it.
- `SMOKE_SELLER_CHANGES=warn`: staging only, and only for a seller the smoke registered. Pauses an offer that does not exist, then sets the seller's open order limit, reads it back and clears it. A seller may change that only with a confirmed email, so the platform admin session of the smoke first confirms the address of that seller, and only if this run registered the seller, the address ends in `.test` and the host is `https://marketplace.staging.chasesets.com`. A failure is a warning, and the release goes on.
- `SMOKE_SELLER_CHANGES_STOP=true`: a failure of these changes stops the release. Before that another new seller, with `-again` in the address, tries them all once more, so a single failed request is only a warning. What is told names the step of each try and the status it got. All requests of one try have five minutes together. Both sellers are suspended. Releases to staging have this setting. Take it out of `platform-production.yml` to go back to warnings. The smoke of a commit from before the setting does not read it and only warns.
- `SMOKE_ACCOUNT_CHANGES=warn` or `true`: staging only, at the same host and only for an account the smoke registered. Turns product alerts off, repeats that and puts them back, marks notifications as read, makes a saved list with a card that somebody sells, adds more of it, puts on the list what it kept as a guest, and changes the language and time zone to rare ones and back. The setting, the new list, the guest's card and the language are each asked for twice, as after a lost answer. Saved lists can't be deleted yet, so the list stays with the account, whose user is suspended at the end of the run. A failure ends the area it happened in, but the smoke still tries the others and tells the first failure of each at once. `warn` reports a failure and goes on; `true` stops the release. The release then says how many of these changes each API host answered.
- `SMOKE_LISTING_CHANGES=warn` or `true`: staging only, at the same host and only for a seller the smoke registered whose email `SMOKE_SELLER_CHANGES` confirmed in the same run. Plans an absence a month ahead and drops the plan, sets the seller's shop to away, opens it, sets it to away again, adds two units of a card that somebody sells, has a price proposed for them and sets another, lists one, adds a photo, loads its pictures from staging's picture address and from the bucket itself and takes the photo away, puts the listing on sale, changes the price, asks for the fee at that price, changes the quantity, limits the units of one Order, pauses it, puts it back on sale, changes the price and pauses it once more as somebody does with many listings, and withdraws it. The shop is away from before the stock is added and stays so, and the smoke stocks nothing until Discovery has read that too. So buyers don't see the listing in search, alerts or a checkout; only its own address shows it while it is on sale, as not for sale now. At the end, also after a failure, the listing is withdrawn and the stock emptied, each tried up to five times under the same name. Then the platform admin stores a small picture of a returned parcel, which is evidence, and the smoke checks that nobody can load it at those two addresses without signing in. It can't show that the picture is in the bucket: an address without a picture answers the same. Where evidence is kept follows from the API's settings. No route deletes it, so one such picture stays for each release. If "withdrawing the listing" is among what failed, or the run was cancelled or killed, the listing may still be on sale in the shop that is away. After a cancelled or killed run also suspend the user in the admin. If "adding stock" failed, two units may be left that nobody sees. `warn` reports a failure and goes on; `true` stops the release. The release then says how many of these changes each API host answered.
- `SMOKE_MARKETPLACE_READS=warn` or `true`: staging only, at the same host and only for a seller the smoke registered. Asks for what the pages of a seller, a buyer and the evidence policy read from Marketplace and the other steps don't ask for. It changes nothing. The seller has no offers, orders or reviews, so where a read needs one the smoke asks for a missing one and expects the refusal that a page gets. That shows that one of the API hosts answers the read, not that it tells a stored one rightly. The release then lists the Marketplace routes that the TypeScript API answered. Every read is tried and all failures are told at once. `warn` reports them and goes on; `true` stops the release.
- `SMOKE_AGENT_TOOLS=warn` or `true`: staging only, at the same host and only for an account the smoke registered. Links an agent to that account as its owner would, calls one reading tool of each context as that agent, puts a card in the account's cart, sends that request a second time under the same key, takes the card out again and ends the link. A call after that has to be refused. One tool each is called by the seller and by the operator, because no account's agent may use it. The link can read, and change the cart and checkouts; the smoke begins no checkout, and nothing it calls moves money, asks for a payout, buys a label or reaches a provider. The name under which the agent registered stays, since nothing removes one. The release then says how many of these calls each API host answered. Every step is tried and all failures are told at once. The link is ended by the agent and then by the account's owner, so one whose token never arrived ends too. If it says that ending what is left of the link failed, end it on the staging account's page of connected agents, or let it run out. The calls take three minutes at the most and the ending two and a half more, which the release waits for. `warn` reports failures and goes on; `true` stops the release.
- `SMOKE_SELLER_EMAIL`: legacy smoke variable name for the preview account email used for sign-in or registration.
- `SMOKE_SELLER_PASSWORD`: legacy smoke variable name for the account password used for sign-in. Registering does not use it.
- `SMOKE_SELLER_ACCOUNT_ID`: legacy smoke variable name for the account to select when the user has multiple memberships.
- `SMOKE_PAYOUT_READINESS_ATTEMPTS`: number of payout setup readiness refresh attempts after embedded Account Session creation. Defaults to `12`.
- `SMOKE_PAYOUT_READINESS_RETRY_DELAY_MS`: delay between payout setup readiness refresh attempts. Defaults to `5000`.
- `SMOKE_ORDER_IDS`: comma-separated pending-payment order ids to probe checkout payment status.
- `SMOKE_BALANCE_CREDIT_AMOUNT`: wallet credit amount to apply in checkout status and optional payment creation.
- `SMOKE_PAYMENT_METHOD_CATEGORY`: `card`, `bank-account`, or `platform-credit`.
- `SMOKE_CREATE_PAYMENT=true`: creates a payment from `SMOKE_ORDER_IDS` using the returned Marketplace Checkout Fee fingerprint.
- `SMOKE_PAYOUT_AMOUNT`: payout amount for preview and optional request checks. Defaults to `1.00`.
- `SMOKE_REQUEST_PAYOUT=true`: requests a test-mode payout only when payout preview returns `can_request: true`.

Commands:

```bash
pnpm run stripe:money-smoke -- --check-env
pnpm run stripe:money-smoke -- --edge-check
pnpm run stripe:money-smoke -- --seller-flow
```

For live-key proof, the `--check-env` output must show `"ok": true` and an empty `readinessErrors` array before running `--edge-check` or `--seller-flow`. The preflight reports readiness errors for mismatched Stripe key modes, missing live-proof references, missing `STRIPE_MONEY_SMOKE_ALLOW_LIVE=true`, and non-production live API origins.

The smoke JSON distinguishes webhook coverage:

- `webhookChecks.signedProbe`: the script posted signed and unsigned probe payloads directly to Chase Sets endpoints. This proves route reachability and signature validation only.
- `webhookChecks.stripeDelivered`: operator-supplied evidence that Stripe delivered real test-mode or live-mode events to the configured webhook destinations. Staging requires this proof; PR previews do not.

For live-key proof, create any `SMOKE_ORDER_IDS` through the normal controlled checkout path. Do not use deferred-payment or helper-only checkout payloads; final confirmation must use the same payment quote and confirmation behavior as the product flow.

`--seller-flow` is the existing command name for the authenticated payout-readiness smoke path; it does not create a separate seller account identity.

Expected results:

- `/health` returns `200`.
- Unsigned payment and money movement webhooks return `400`.
- Settlement provider health reports Stripe.
- Payout provider idempotency surfaces return successfully.
- Settlement account status reports whether wallet balance credit can be used.
- Marketplace Checkout Fee policy returns successfully.
- When `SMOKE_ORDER_IDS` is set, checkout status returns wallet credit and Marketplace Checkout Fee details.
- When `SMOKE_CREATE_PAYMENT=true`, payment creation returns `201`.
- Payout readiness returns `200` for an authenticated account with payout permissions.
- Embedded payout setup returns a short-lived Account Session client secret for dashboard-none accounts.
- Payout setup refresh returns the provider-neutral readiness shape.
- Payout preview returns either `200` with `can_request` details or a validation `400` with a user-safe reason.
- When `SMOKE_REQUEST_PAYOUT=true`, payout request returns `201` after a successful `can_request` preview.

Stripe Dashboard checks:

- Confirm the platform account is pinned to the shared `STRIPE_API_VERSION` from `infrastructure/stripe-config`.
- Confirm Connect is enabled for the selected Accounts API posture and embedded recipient onboarding. For v1 launch proof, capture the dashboard-none controller-property evidence; for v2 migration proof, capture the recipient configuration evidence.
- Configure payment webhook delivery for the events in `STRIPE_PAYMENT_WEBHOOK_EVENTS` from `infrastructure/stripe-config`.
- Configure Connect webhook delivery for `payout.paid`, `payout.failed`, `account.updated` and the three `account.external_account` events. Accounts made through Accounts v2 send them as well.
- An account-readiness event only says that an account changed. Settlement then asks Stripe for the account's state, so the events may arrive in any order. A changed payout destination is stored together with the notice to the seller, and the 24-hour wait counts from when Settlement saw the change. A payout request asks Stripe for the destination before it reserves or debits anything, so a change that no event reported yet is caught there. If Stripe can't say, the request is refused with `payout_destination_unavailable` (503) and can be sent again as it is; a run of `payout-request-blocked-by-setup` with `destination_unavailable` means that Stripe can't be read, or that Settlement couldn't store what it said. A payout that was already requested isn't checked again, also when a stopped one is finished later: Stripe pays it to the destination the account has by then.
- Create a test checkout and confirm the internal payment id appears in Stripe Checkout Session and PaymentIntent metadata.
- Request a payout and confirm Stripe shows a transfer with transfer group `payout:<internal payout id>` followed by a connected-account payout.
- Replay the same webhook event from the Stripe Dashboard and confirm the API reports it as ignored without duplicate ledger entries.

## Stripe Embed Confirmation UAT

The Node money smoke never mounts Stripe's Payment Element or submits a card. The manual Corten marketplace UAT signs in, starts payment with no wallet credit, fills the real Stripe Payment Element with the 4242 test card, confirms, and polls the buyer's payment until it reaches `captured`. It does not cover 3-D Secure.

Run this **only against staging in Stripe test mode**. Prepare a fresh, unclaimed, pending-payment order through the normal staging checkout for one non-canary raw single with letter shipping. Use a dedicated staging buyer authorized to pay that order. The operator attests that the order is for a non-canary raw single with letter shipping; the spec's buyer-facing order read checks only pending-payment status and a single unit. The run consumes that order; use a new one for a repeat.

Set the following in the operator's environment (do not put credentials on the command line):

- `STRIPE_EMBED_UAT=true` opts in; the spec skips otherwise.
- `MARKETPLACE_WEB_URL`: the staging marketplace HTTPS origin, for example `https://marketplace.staging.chasesets.com`.
- `MARKETPLACE_E2E_EMAIL` and `MARKETPLACE_E2E_PASSWORD`: the staging buyer's credentials.
- `STRIPE_PUBLISHABLE_KEY`: the staging marketplace's matching Stripe test publishable key (`pk_test_`). No Stripe secret key is needed.
- `STRIPE_EMBED_UAT_ORDER_ID`: the one prepared pending-payment order.

```sh
STRIPE_EMBED_UAT=true pnpm exec playwright test \
  --config=playwright.stripe-embed-uat.config.ts --project=stripe-embed-uat
```

Before any browser launches, the manual config's global setup refuses a non-test publishable key, any production hostname in the environment host registry, or an unknown or non-staging origin. Before sign-in or payment creation, the application must report a real Stripe processor in staging test mode. Before Continue, the submitting form must name exactly the authorized order. Before card entry or confirmation, the buyer's payment must cover exactly that same order and report the same publishable key. The manual config has no web server, retries, traces, screenshots, or video; the shared projects and PR browser jobs do not run this spec.

If a card confirms client-side but the payment never reaches `captured`, that is a webhook delivery or ingestion problem, not a UI problem: triage it with the Stripe Webhook Ingestion section below.

### Staging Evidence-Window Authority

Run the read-only staging authority command with every value explicit. It performs the checks in this order: executed bytes, provider mode, deploy generation, runtime compatibility, web readiness, backend readiness, and final password sign-in. The password sign-in is the sole write: it persists a staging session and may rehash a credential; the command makes no provider call. Only an `ok` result is persisted to `PROBE_OUT_FILE`. The append-only NDJSON log uses mode `0600` and should be retained for 7 days.

Required inputs and environment-only credentials:

- `PROBE_BASE_URL=https://marketplace.staging.chasesets.com`
- `PROBE_ENVIRONMENT=staging`
- `PROBE_HEAD=<40-hex reviewed head>`
- `PROBE_WORKTREE=<absolute clean checkout>`
- `PROBE_GOVERNED_PATHS=<comma-separated 1-32 repository paths>`
- `PROBE_OUT_FILE=<absolute absent receipt path>` and `PROBE_LOG_FILE=<absolute log path>` (their parents must exist)
- `DEPLOY_MAX_AGE_SECONDS=1..604800`, `PROBE_REQUEST_TIMEOUT_MS=1000..60000`, and `PROBE_TOTAL_BUDGET_MS=5000..600000`
- `PROBE_RUNNER_PATH=scripts/staging-evidence-authority.mjs`
- `GITHUB_TOKEN`, `MARKETPLACE_E2E_EMAIL`, and `MARKETPLACE_E2E_PASSWORD` are read from the environment only and are never printed

```powershell
pnpm run uat:staging-evidence-authority
```

## Custom Connect Release Hardening

Before approving production Stripe money operations, run a private release-hardening pass against the release commit and record the outcome in the external Stripe money operations evidence record. The record must show `connectReleaseHardeningOpenP0P2FindingCount: 0`, `connectReleaseHardeningFindingsResolved: true`, `stagingCustomConnectSandboxSmokeProven: true`, and `connectRollbackRehearsalProven: true`.

Use staging with Stripe test-mode keys as the complete sandbox proof environment. PR previews can prove routing, auth, embedded session creation, signed webhook probes, and UI behavior, but staging is the required environment for Stripe-delivered Payments and Connect webhook evidence.

| Stress case | Expected production behavior | Evidence to attach |
| --- | --- | --- |
| New account starts setup and abandons it | Readiness remains pending/restricted, no sensitive provider data is stored, and a later setup visit creates a fresh embedded Account Session. | Payout setup page output, readiness row, and setup session telemetry. |
| Account refreshes expired embedded session | Browser/session refresh requests a new Account Session; no stored client secret is reused. | Two fresh setup sessions for the same account and no persisted client secret evidence. |
| Provider webhook arrives before UI refresh | Provider event inbox records the webhook and payout readiness reflects provider-neutral status before the user reloads. | Settlement provider event row and payout readiness snapshot. |
| Duplicate webhook arrives | Duplicate event id is ignored without duplicate ledger entries, reversals, or readiness transitions. | Webhook replay output plus event inbox/idempotency query. |
| Provider requirement remains pending | Payout preview/request stay blocked with support-safe requirement groups; no raw requirement ids appear in account copy. | Payout readiness panel or operations screenshot/redacted output. |
| Connected-account payout fails after transfer | Payout failure is recorded, the transfer is returned to the platform, the wallet debit is then reversed exactly once, and support directs the account back to payout setup/account management. | Payout timeline, Stripe transfer reversal, reversal ledger entry, and `payout.failed` webhook evidence. |
| Platform balance is insufficient | Payout request fails before wallet debit when possible; operators see platform balance forecast and funding evidence. | Money Health platform balance forecast and blocked request output. |
| User loses `payouts.setup` permission mid-flow | Setup APIs reject the action and no new Account Session is issued for the unauthorized actor. | Authz failure output from the setup route/API. |
| Provider posture is not dashboard-none or responsibility collectors are not application-owned | Launch approval stays blocked until Support and Operations resolve the provider account outside checkout. | Readiness refresh output plus cleanup decision in the private money operations evidence record. |
| Stripe outage during setup/session creation | Setup/session creation returns a user-safe recovery path; webhooks and readiness refresh remain safe to retry after recovery. | Provider outage drill notes plus setup failure telemetry category. |
| PR preview passes but staging webhook delivery proof fails | Production approval remains blocked until staging Stripe-delivered webhook proof is restored in the private evidence workspace. | Failed evidence-only smoke output or provider/dashboard observation, plus a follow-up passing webhook delivery record. |

Treat any P0-P2 finding from this pass as a release blocker. Fix the behavior, rerun the relevant focused test or smoke path, and update the hardening evidence record before setting `PRODUCTION_STRIPE_MONEY_OPERATIONS_APPROVED=true`.

## Production Stripe Money Operations Proof

Set `PRODUCTION_STRIPE_MONEY_OPERATIONS_APPROVED=true` only after the production GitHub Environment has live-mode Stripe keys, production Connect URLs, and a non-empty `PRODUCTION_STRIPE_MONEY_OPERATIONS_REFERENCE` pointing to the approved launch evidence record. Keep `PRODUCTION_MARKETPLACE_PUBLIC_ENABLED=false` until this record and every other production gate are complete.

The evidence record must include `connectAccountsApi: "v1"` or `"v2"`. Production uses `v2`, so its record says `v2`.

The evidence record must include:

- Stripe account and Dashboard posture: the shared `STRIPE_API_VERSION`, live-mode keys scoped to production, `STRIPE_CONNECT_ACCOUNTS_API` selected intentionally, Connect enabled for the selected Accounts API posture, manual payout schedules, payment webhooks registered at `/api/payments/provider/webhooks`, Connect money-movement webhooks registered at `/api/settlement/provider/money-movement/webhooks`, Radar/Radar for Platforms rules reviewed, and no `STRIPE_API_BASE_URL` override in production.
- Verify the Stripe Dashboard account-level statement descriptor prefix before launch; Payments sends the configured `CHASESETS` suffix on every card payment.
- Live checkout proof: a controlled production checkout or provider-approved live-mode rehearsal showing internal payment id metadata on the Checkout Session and PaymentIntent, successful authorization/capture mapping into Payments, correct Marketplace Checkout Fee allocation, and no raw card data stored in Chase Sets.
- Refund and dispute proof: at least one controlled refund path, replay-safe refund webhook handling, `charge.dispute.created` and `charge.dispute.closed` coverage, seller refund debit evidence in Settlement, seller dispute hold evidence, dispute hold release evidence for a won dispute, and Finance-owned accounting notes for partial refunds, lost disputes, and recovered disputes.
- Connect account proof: embedded dashboard-none payout setup and payout account management on `https://marketplace.chasesets.com`, short-lived Account Session creation, Connect.js/component rendering, requirement/readiness refresh, account/readiness webhook handling, and provider-neutral readiness status shown to the account.
- Payout proof: payout preview, platform balance forecast, transfer with transfer group `payout:<internal payout id>`, connected-account payout creation, `payout.paid`, `payout.failed`, failure reversal, and idempotent retry evidence.
- Reconciliation proof: payment reconciliation, payout reconciliation, duplicate provider webhook replay, provider event inbox idempotency, at least five redacted `payments_provider_webhook_events` rows covering checkout completion/failure/expiration/refund/dispute, at least two redacted `settlement_money_movement_webhook_events` rows covering readiness and payout failure or completion, and ledger entries matching provider balances and wallet timelines.
- Operations proof: Money Health, Payout Operations, support escalation, platform balance funding, custom Connect stress-case hardening with zero open P0-P2 findings, staging Stripe sandbox smoke, provider outage rollback, and disabled/frozen payout actions rehearsed with named operators.

Do not commit live payment IDs tied to private buyers, connected-account IDs tied to real sellers, card/bank details, webhook signatures, Stripe payload bodies, Dashboard screenshots with sensitive account data, or secret values. Store redacted evidence in the external launch record referenced by `PRODUCTION_STRIPE_MONEY_OPERATIONS_REFERENCE`.

Before assembling or refreshing the Stripe money operations record, run the read-only provider proof status report against the target bounded-context databases and attach the redacted output to the private evidence record:

```powershell
pnpm run marketplace:provider-proof-status -- --environment production --payments-database-url "$env:PAYMENTS_DATABASE_URL" --settlement-database-url "$env:SETTLEMENT_DATABASE_URL" --fulfillment-database-url "$env:FULFILLMENT_DATABASE_URL"
```

The report summarizes Payments provider webhook rows, Settlement money-movement rows, payout readiness posture, payout rows, and provider operations. It is status evidence only; it does not approve `PRODUCTION_STRIPE_MONEY_OPERATIONS_APPROVED=true` and does not replace the live Stripe money operations proof command.

Use `pnpm run ops marketplace:stripe-money-operations-evidence` with the redacted live proof record before setting `PRODUCTION_STRIPE_MONEY_OPERATIONS_APPROVED=true`. The proof record must include `proofCompletedAt`, `connectCustomAccountProofCompletedAt`, and `connectAccountsApi`; rerun the live Stripe or custom Connect proof when either timestamp is older than 30 days at launch review. The command fails unless Stripe proof is live-mode, current, uses the shared `STRIPE_API_VERSION`, identifies `connectAccountsApi` as `v1` or `v2`, includes separate production Chase Sets payment and Connect webhook destinations, proves the production embedded payout setup page at `/account/payouts/setup` with a screenshot or redacted run output, has at least one live connected account and at least one live `dashboard: "none"` connected account, proves dashboard access `none`, fees/losses/requirement collection all owned by `application`, includes at least two fresh embedded setup sessions for the same account, confirms no raw sensitive provider data is stored, includes zero open P0-P2 custom Connect release-hardening findings, proves staging custom Connect sandbox smoke, proves custom Connect rollback rehearsal, includes concrete live Stripe object IDs for the PaymentIntent, Checkout Session, refund, dispute, connected account, payout-failure payout, payout-failure balance transaction, and platform-funding balance transaction, includes at least five Payments `evt_` IDs and at least two Settlement money-movement `evt_` IDs matched to the provider webhook rows, includes concrete evidence references for checkout, refund, dispute, embedded custom Connect proof, setup sessions, payout setup page, readiness refresh, account webhook rows, sensitive-data review, custom Connect release hardening, staging custom Connect sandbox smoke, custom Connect rollback rehearsal, payout readiness, payout preview/request, transfer plus connected-account payout, payout failure reversal, reconciliation, platform balance funding, webhook replay, Payments provider event query, Settlement money-movement provider event query, and Radar/risk posture, includes the required provider webhook row counts from both bounded contexts, and proves every required money workflow.

When `PRODUCTION_MARKETPLACE_PROOF_ENABLED=true` and `PRODUCTION_MARKETPLACE_PUBLIC_ENABLED=false`, broad marketplace traffic stays closed, but production root/admin domains route the narrow authenticated Checkout, Ordering, Payments, and Settlement proof APIs needed for this record to `platform-api`. The same proof posture routes only `/account/payouts/setup` to marketplace-web so the live embedded dashboard-none Connect setup page can be proven before `marketplace.chasesets.com` is promoted. Use those private proof APIs and the proof payout setup page only with operator-controlled accounts and orders tied to the external evidence record; they are not public launch surfaces. Live `SMOKE_ORDER_IDS` must come from a controlled normal checkout path, and `SMOKE_CREATE_PAYMENT=true` should be used only when the approved live payment rehearsal is ready.

## Staging Proof Credit

This is a separate staging exception for #9051, a prerequisite for #7806 AC6, not execution or proof of AC6. [Todd's ruling](https://github.com/chase-sets/chase-sets/issues/7806#issuecomment-6041721954) selects a governed staging-only credit to the named founder Wallet; [ADR 0020](../adr/0020-wallet-adjustment-authority-and-balance-types.md#staging-only-operator-proof-credit-exception) defines the one-use USD25 engineering limit. Neither source authorizes production credit, external-funds claims, provider proof or a counsel conclusion.

Todd owns the following operator window. Implementation lanes must not execute it.

1. Confirm the deployed SHA is the reviewed #9051 build and the host configuration is explicitly `staging`. Sign in to staging as the platform administrator and reauthenticate. Use the existing browser session, never a copied token, SQL, seed, bootstrap, import or new credential. Both `wallet-adjustments.create` and `wallet-adjustments.approve` are required; policy editing also requires the existing `platform-policy.manage` permission.
2. Verify the founder AccountId from Identity, then record it in the operator evidence. In the existing Platform policy console select `settlement.staging-proof-credit`, enter `{"enabled":true,"proofAccountId":"<verified AccountId>"}` and an effective-now window. Do not schedule a replacement document. The fixed document is `settlement-staging-proof-credit-7806-ac6`; the first pin is immutable. Disabling or expiring it must retain the same AccountId, not null. Stop on any pin mismatch.
3. From the same signed-in staging origin, inspect the dedicated receipt first with the GET below. Inspect Wallet available/pending amounts, holds and Negative Balance separately. A receipt means the one-use credit is already consumed even if its funds were spent. Confirm no receipt exists before the single POST. Decide the required amount, canonical USD cents from `0.01` through `25.00`; currency is fixed server-side. The sample below requests the maximum, not a requirement to use it.

```javascript
const targetAccountId = "<verified AccountId>";
const proofPath = "/api/settlement/wallet/staging-proof-credits";
const receiptResponse = await fetch(`${proofPath}/${encodeURIComponent(targetAccountId)}`, {
  credentials: "same-origin", cache: "no-store"
});
const before = await receiptResponse.json();
if (!receiptResponse.ok || before.receipt !== null) throw new Error("Stop: inspect the existing receipt or refusal.");
const proofRequest = { targetAccountId, amount: "25.00" };
const posted = await fetch(proofPath, {
  method: "POST", credentials: "same-origin",
  headers: { "Content-Type": "application/json", "X-Chase-Sets-CSRF": "1" },
  body: JSON.stringify(proofRequest)
});
const result = await posted.json();
if (!posted.ok) throw new Error(`Credit refused: ${result.error?.code}`);
result.receipt;
```

4. On a lost response, GET the receipt before retrying. An identical target/amount retry returns the original receipt without another credit; never change amount, account or credentials to evade a refusal. `proof_history_invalid`, pin, policy, auth, environment and halt refusals are stop conditions for operator inspection, not reasons to use another path. Reauthenticate through the existing sign-in flow for stale auth; no copied sessions.
5. Capture the receipt, account, deployed SHA, trusted environment, balances/holds and UTC time in the approved proof record. The receipt binds actor, policy document/version, reason/ruling, cap, recent authentication, amount and ledger identity. The statement intentionally shows **Wallet adjustment** with no adjustment-lifecycle action; it is not the proof-path identity. The audit has no second balance effect. Available credit offsets negative balance; holds and payout rules may leave nothing spendable.
6. Disable in the same policy console with `{"enabled":false,"proofAccountId":"<same verified AccountId>"}` after the window. Authorized receipt reads remain available. Re-enable, expiry, new documents, operator/key changes, spend and refunds never replenish the allowance. Do not self-approve an ordinary adjustment, fake sales/clearance, reverse via this endpoint or expand the account set. #7806 separately owns EasyPost test-mode purchase/void/refund and its webhook-secret prerequisite; this receipt proves none of those operations.

### Staging Proof Credit Rollback Compatibility

Before the first credit, a pre-event Wallet reader rollback is possible because no proof audit exists. After the first credit, do not roll back to a pre-event Wallet reader: any rollback or forward-fix build must retain decoding and evolution of `settlement.wallet.staging-proof-credit-posted` alongside the existing ledger event. Disabling is a stop-write action, not event compatibility or credit reversal. The immutable audit and consumed allowance remain through disable/re-enable; never delete or rewrite them to make an older reader work. Corrections retain ordinary Wallet Adjustment governance.

## Wallet Adjustment Operations

Wallet Adjustments are Settlement's governed request/approve/reject/post/reverse
lifecycle for operator-directed wallet corrections, ratified by
[ADR 0020](../adr/0020-wallet-adjustment-authority-and-balance-types.md). This
section covers investigation, recovery, the money-operations kill switch,
volume limits, and reconciliation for that lifecycle specifically. Every
procedure below assumes the invariant the ADR and the domain decider already
enforce: a posted Wallet Adjustment is never edited or deleted, and a
correction is always a new, linked, opposite-direction Wallet Adjustment.

**No procedure in this section ever recommends a manual SQL balance edit,
ledger-row deletion, or event mutation.** If a finding cannot be resolved by
retrying a command, approving/rejecting a request, or posting a reversal,
escalate to Engineering with the adjustment id and finding code rather than
touching the database directly.

### Reconciliation

`GET /api/settlement/wallet-adjustments/reconciliation` (`wallet-adjustments.view`)
returns a bounded, paginated report of stable-coded findings computed by
`runWalletAdjustmentReconciliation`
(`bounded-contexts/settlement/features/wallets/read-model/wallet-adjustment-reconciliation.ts`).
It is pure `SELECT`-only against the durable read model -- no locks, safe to
run at any time, safe under concurrent posting -- and stays available even
while the kill switch is engaged. Page with `limit`/`offset` until `hasMore`
is `false` for a full sweep. Every finding carries a `code`, `severity`
(`critical` / `high` / `medium`), and a fixed `remediation` string:

| Code | Meaning | Remediation |
| --- | --- | --- |
| `approved-not-posted` | Approved more than 30 minutes ago but still not posted. Only an earlier release could leave this: an approval and its posting are now stored together. | Any person who may approve the adjustment finishes it with `POST /wallet-adjustments/:id/approve`; its requester can't. `listIncompleteAdjustments` lists them. |
| `posted-without-ledger-entry` | A posted/reversed adjustment's `posted_ledger_entry_id` has no matching wallet ledger row. | Escalate immediately; investigate the posting path before any further action on this adjustment. |
| `duplicate-ledger-linkage` | More than one adjustment references the same ledger entry. | Escalate immediately; investigate before acting on either adjustment. |
| `unexpected-balance-delta` | The recorded before/after balance does not match the posted direction and amount. | Escalate immediately; investigate the posting path, never hand-correct the balance. |
| `stale-pending-approval` | Requested more than 48 hours ago, still awaiting approval or rejection. | Ask an authorized approver to approve or reject it. If it already has a first approval, another person has to give the second. |
| `reversal-mismatch` | A reversed adjustment's linked reversal is missing, mismatched, or claimed by more than one adjustment. | Investigate the linkage before posting any further reversal. |
| `notification-delivery-gap` | Reserved: not currently emitted. Settlement does not yet resolve a target account's notification email for a Wallet Adjustment (the target is never the acting operator, so there is no caller-supplied email to enqueue against, unlike a Payout request). Track customer-notice delivery as separate follow-up work; do not assume adjustments are notifying customers today. | Not applicable until that follow-up work lands. |

### Money-operations kill switch

The kill switch and volume limits live in the `settlement.wallet-adjustment-limits`
policy (`bounded-contexts/settlement/features/wallets/domain/wallet-adjustment-limits-policy.ts`)
-- distinct from ADR 0020's `settlement.wallet-adjustment-controls` policy,
which governs approval-matrix thresholds, not volume or availability. Both
resolve through the same `PolicyRuntime` machinery as every other Settlement
policy. Revise the limits policy through the platform policy console
(`platform-operations` policy console admin surface) like any other policy
document -- no deploy required, full audit history.

- `haltNewActions: true` blocks new `request`, `approve` (first and last
  approvals alike) and `reverse` decisions inside the runtime, whichever way
  they are called. It returns
  `wallet_adjustments_halted` at `503`.
- **Fails closed**: if the policy cannot be resolved at all (policy-runtime
  or database failure), the runtime treats that identically to an engaged
  kill switch rather than silently letting a write through.
- **Stays available while halted**: all reads (including the reconciliation
  report above), `reject` (it halts a bad request without moving money), and
  *resuming* an already-approved-before-the-halt posting (completing
  in-flight work is safe recovery, not a new decision). Only a genuinely new
  decision -- an adjustment still in `requested` status when `approve` is
  called, or a fresh `request`/`reverse` -- is gated.
- The compiled default is `haltNewActions: false` (normal operation). The
  safe-state guarantee is about failure behavior, not about starting halted.

To engage the kill switch during an incident: revise
`settlement.wallet-adjustment-limits` with `haltNewActions: true`. To recover:
confirm the underlying issue is fixed, then revise it back to `false`. Do not
restart or redeploy to "reset" the switch -- it is policy state, not process
state.

### Limits

The same `settlement.wallet-adjustment-limits` policy carries volume
ceilings, evaluated by `evaluateWalletAdjustmentLimits` when an adjustment or
a reversal is requested (never re-checked at approval, so a since-tightened
limit never blocks an idempotent retry of an already-recorded request):

- `perAdjustmentMaxAmount` -- a hard ceiling on any single Wallet Adjustment.
- `perAccountWindowMaxAmount` / `perAccountWindowMaxCount` -- rolling
  `windowHours`-hour ceilings on the target account. The amount counts what was
  posted in the window plus every request that can still be approved, however
  old; the count is the requests made in the window.
- `perOperatorWindowMaxAmount` / `perOperatorWindowMaxCount` -- the same two
  ceilings scoped to the requesting operator.

Both are counted from the stored events, not from the adjustment page, and
requests for one account or by one operator are counted one after the other. An
open request therefore uses up its amount until it is approved or rejected:
reject requests nobody will approve, or they keep the limit occupied.

A violation returns `wallet_adjustment_limit_exceeded` at `429` with every
violated limit in `error.details` (not just the first). These are server
enforced -- the client-facing UI cannot bypass them. When a limit is
operationally wrong (too tight during a legitimate large-scale correction,
too loose during abuse), revise the policy; do not work around it by issuing
many small adjustments to stay under a per-adjustment ceiling.

### Investigation

1. Look up the adjustment: `GET /wallet-adjustments/:adjustmentId`, or list by
   account: `GET /wallet-adjustments/accounts/:accountId/adjustments`.
2. Cross-reference the account's wallet ledger:
   `GET /wallet-adjustments/accounts/:accountId/ledger`.
3. Run the reconciliation report scoped to the same window and confirm no
   finding references this adjustment id.
4. Every `settlement.wallet-adjustment.*` event snapshots the policy values
   that governed that specific decision (thresholds, recent-auth outcome,
   elevation requirement) -- a later policy revision never reinterprets a
   historical adjustment's authorization basis, so read the stored
   `high_value_credit_threshold_amount` / `high_value_debit_threshold_amount`
   / `recent_auth_max_age_minutes` on the row itself, not the live policy.

### Approval recovery

An approval is always given by the person who is signed in, with
`POST /wallet-adjustments/:id/approve` from their own recently authenticated
session. A request that names an approver in its body is refused with
`approver_not_accepted`.

- A `requested` adjustment with no decision: ask a second person who holds
  `wallet-adjustments.approve` to approve or reject it. Requesters can't approve
  or reject their own adjustment, and nobody can request, approve, reject or ask
  to reverse one on an account they belong to, whichever account they are signed in to. There is no
  override. A `503` with `operator_accounts_unavailable` means the platform could
  not check which accounts that person belongs to and changed nothing: try again
  in a few minutes, and if it repeats, look at Identity's membership projection
  ([Projection Operations](projection-operations.md)).
- A high-value credit/debit, a negative-balance-creating debit, and every
  reversal need approvals from two people besides the requester. The first one
  is recorded and moves no money: the adjustment stays `requested`, with
  `approved_by` naming that person. The second person's approval posts it.
- With too few people to give the approvals, nothing can be posted. Give another
  person the platform administrator role; do not share a session.

### Deterministic retry

Every step is idempotent by deterministic identity: the adjustment id is
derived from `(operator, canonical request body, optional Idempotency-Key
header)`, and the ledger-entry id is derived from the adjustment id. Retrying
`request`, `approve` or `reverse` after a timeout or a `concurrency_conflict`
is always safe -- it converges on the same adjustment and never double-posts.
The last approval, the ledger entry and the posting (and, for a reversal, the
mark on the original) are stored together or not at all. Prefer retrying the same command over inventing a
compensating one.

### Linked reversal

`POST /wallet-adjustments/:id/reverse` requests a new, linked,
opposite-direction adjustment and moves no money; it never edits or deletes the
original. Two other people then approve that request like any elevated
adjustment. The original stays `posted` until the second approval, which posts
the reversal and marks the original `reversed`. A reversal can drive the
balance negative, so both approvers should look at what was already spent or
paid out. Asking again returns the open request and never posts a second one;
after a rejected reversal, asking again starts a new one.

### Customer notice

Settlement does not currently deliver a customer-facing notice for a posted
or reversed Wallet Adjustment (see `notification-delivery-gap` above). Until
that follow-up lands, use Support's existing case/communication tooling to
notify the affected account manually when a reason code (`refund-correction`,
`dispute-resolution`, `support-resolution`, `goodwill-cash-credit`, etc.)
warrants it. Do not promise automated notification in support scripts.

### Escalation

Escalate to Engineering immediately (do not attempt local recovery) for any
`critical`-severity reconciliation finding
(`posted-without-ledger-entry`, `duplicate-ledger-linkage`,
`unexpected-balance-delta`), a suspected self-dealing or self-benefiting
approval that was not blocked, or any case where the recommended retry does
not converge after two attempts. Include the adjustment id, finding code (if
applicable), and the reconciliation report window in the escalation.

### Rollout rollback

If a Wallet Adjustment lifecycle or controls/limits change needs to be rolled
back:

1. Engage the kill switch first (`haltNewActions: true`) to stop new
   money-movement decisions.
2. Leave reads, reconciliation, and reject available.
3. Roll back the deployable. No data migration is needed. A release that does
   not know `settlement.wallet-adjustment.first-approval-recorded.v1` answers an
   error for an adjustment that has its first approval and waits for its second.
   Its money has not moved; finish or reject it once the newer release is back.
4. Run the reconciliation report before disengaging the kill switch to
   confirm no findings were introduced during the incident.
5. Disengage the kill switch only after the underlying issue is confirmed
   fixed and reconciliation is clean.

### Retention and redaction

Wallet Adjustment `explanation` and `evidenceReferences` are operator-entered
free text and reference identifiers -- they may contain support-case detail.
Follow the same redaction posture as every other Settlement structured
evidence surface: never paste raw `explanation`/`evidenceReferences` content
into external tooling, dashboards, or incident channels; reference the
adjustment id and let an authorized viewer pull the field through
`wallet-adjustments.view` instead. Structured logs and metrics never carry
account, user, or adjustment ids as bounded labels -- see
[Observability](./observability.md).

## Ownership

- Product owns account-facing payout copy, natural-language status labels, and support escalation paths.
- Support owns first-response triage using account payment, payout, wallet, and money health views.
- Operations owns reconciliation runs, platform balance monitoring, and Stripe Dashboard checks.
- Engineering owns adapter behavior, webhook signature verification, idempotency, schema rollout, and incident fixes.
- Finance owns Stripe balance funding decisions, payout release policies, refunds, disputes, and accounting reconciliation.

## Triage Order

1. Identify the account, payment, payout, order, and provider references involved.
2. Check the provider-neutral timeline before opening Stripe payload details.
3. Check idempotency records before retrying any payment, transfer, payout, refund, or dispute action.
4. Use reconciliation before manual correction when provider state is already available.
5. Use wallet operator actions only with a target account, idempotency key, and audit reason.

## Stripe Webhook Ingestion

Both Stripe webhook mounts expose the same support-safe failure classes in the
response body, structured logs, and
`chase_sets_stripe_webhook_ingestion_total`:

- `signature-invalid`: signature or secret verification failed. This remains a
  retryable 400 so a secret rotation or destination configuration correction can
  recover delivery; sustained failures alert on the Stripe Webhook Alerts group.
- `unknown-event`: a valid Stripe envelope does not map to an owned event. The
  endpoint acknowledges it with 200 and does not ask Stripe to retry.
- `schema-mismatch`: the envelope is not valid Stripe webhook JSON. The
  endpoint acknowledges it with 200 because retrying the same malformed body
  cannot repair it.
- `handler-failure`: enrichment, projection readiness, wallet, or command
  processing failed after parsing. The endpoint returns 400 so Stripe retries;
  the log includes the provider event id and event kind when available.
  On the native host `cause_code=payment_webhook_unreadable_json` means a
  correctly signed report whose JSON that host cannot hold. Nothing was stored
  and Stripe sends it again, so look the event up in Stripe before it gives up.
  The metric says so as `invariant_code="unreadable_json"`; see
  [Native webhooks](#native-webhooks).
  One case is acknowledged with 200 instead: `outcome=ignored` with
  `cause_code=payment_webhook_reference_mismatch` means a refund, dispute, fraud
  review or fraud warning named a payment of ours but a payment intent that is
  not that payment's. Nothing was recorded. Compare the event with the payment
  in Stripe by its provider event id.
- `inbox-conflict`: the provider event was already recorded or won an insert
  race. The endpoint acknowledges it with 200 and no effect is replayed.

A dispute whose webhook never arrives is still recorded. Once an hour the
`payments.reconciliation` job lists Stripe's own dispute reports of the last 30
days, which is as long as Stripe keeps them, for all payments at once. It
leaves out reports of the last 15 minutes and those already recorded, and
handles the rest as the webhook would, under the same provider event id. If the
webhook still arrives, it is an `inbox-conflict`. One lookup handles at most 20
reports and reads at most 500; the next ones handle the rest. Early fraud
warnings and fraud reviews are not looked up.

Each lookup writes a `payments_reconciliation_runs` row of kind
`processor-dispute-reports`. `checked_count` says how many reports had been
missed, and `summary` lists the provider event ids that were `recorded` and
the `attention` items, the ids `waiting` because no payment of ours is known for
them yet, and those `left_out` for good. A recorded id means that a webhook did not arrive or came
late: if it happens more than once, check the deliveries and the enabled events
of the payment webhook destination in Stripe. The worker logs the same result
with `type=payments.missed-dispute-reports`, as a warning when there is
something to look at:

- `dispute-reports-not-listed`: Stripe did not answer, or its answer could not
  be read. No row is written and the next pass asks again. If it stays, check
  that the Stripe key may read events.
- `dispute-report-list-incomplete`: there were more than 500 reports. The oldest
  were not read. Compare the disputes in Stripe with the recorded ones.
- `dispute-of-another-payment`: the report names a payment intent that is not our
  payment's. Compare it with the payment in Stripe by its provider event id. It
  is listed once and not looked at again.
- `dispute-of-no-payment`: the report is a day old and no payment of ours belongs
  to its payment intent. Look the dispute up in Stripe by its provider event id
  and find out who charged the card. It is listed once and not looked at again.
  If its webhook is sent again, it is still handled.
- `dispute-report-not-recorded:<cause>`: handling failed. It is tried again every
  hour for as long as Stripe lists the report. If it stays, look the dispute up
  in Stripe by its provider event id and escalate to the Payments owner.

Open Grafana's **Platform API Overview** panel, then filter the **Stripe Webhook
Alerts** rules by `endpoint`. A signature-failure alert usually means a
destination secret mismatch or an incomplete rotation. A handler-failure spike
requires checking the provider event id in the correlated log before replaying
anything. Do not manually insert inbox rows; use Stripe replay or the existing
reconciliation path after the underlying issue is fixed.

### Native webhooks

Staging's native API host takes in what Stripe reports of payments and of
Connect accounts. It reads what the TypeScript API read, keeps the same inbox
and answers alike, so either of them takes up where the other stopped. Some
reports make it ask Stripe for something, as the TypeScript API does: to bring a
transfer back after a failed payout, to refund a payment and to detach a card.
Each of these goes out under the key on record, so a repeated report asks for
nothing twice.

After a release that changes which of the two answers, look at these for an hour:

1. `chase_sets_stripe_webhook_ingestion_total` by `endpoint`, `failure_class`
   and `outcome`. New `signature-invalid` counts mean that the host was given
   another secret than the TypeScript API.
2. `payments_provider_webhook_events` gains a row for each payment that is made
   or refunded, and the deliveries in Stripe are answered with 200.

The alert **Stripe report that the native API cannot read** means that a
correctly signed report holds JSON that this host cannot hold. Stripe sends such a
report again for up to three days in live mode, but in a sandbox, which staging
uses, only three times within a few hours. So don't wait for it:

1. Give the webhook back to the TypeScript API: add
   `POST /api/payments/provider/webhooks` or
   `POST /api/settlement/provider/money-movement/webhooks` to
   `nativeApiStagingExcept`, render the values, take the route out of `CHANGES`
   in `deployables/platform-api/native/tests/environments.rs`, and release.
2. Resend the event in Stripe's Dashboard, which works for 15 days after the
   event, and check that it was recorded.

The alert ends by itself after six hours. That does not mean that the report was
recorded.

Alert rules do not deploy with a release. This one is live only after the manual
[Shared Host Reconciliation](./observability.md#shared-host-reconciliation).
Until then, look at the metric.

To give back all that the host asks Stripe, take `asksStripe` away from
`nativeApiStagingHost`. The tests that hold what staging does then change too:
`CHANGES` and `only_staging_asks_stripe` in `environments.rs`, and
`scripts/platform-helm-native-api-host.test.mjs`.

## Failed Payout

1. Open the payout timeline and confirm whether failure came from transfer submission, connected-account payout submission, or a provider webhook.
2. If the payout has a Stripe transfer, confirm the transfer was reversed in full, then confirm the payout has exactly one reversal ledger entry. The wallet is credited only after Stripe returns the transfer.
3. Run payout reconciliation if the provider payout reference exists and the local status is stale. A bank can return a payout after Stripe reported it paid; `payout.failed` for that same Stripe payout then turns a completed payout into a failed one and refunds the wallet.
4. If Stripe reports an external account or requirement issue, ask the account operator to continue payout setup through the embedded payout setup page.
5. Retry only after readiness shows transfer capability, payout capability, and payout destination are ready.
6. If operations report `payout-review-required`, find the reason in Payout Reviews below before changing any balance. For most reasons a later run still sends the payout or credits the wallet by itself, and correcting the wallet as well would pay the seller twice. Each reason is reported once for a payout while its review is open, and kept with the payout's provider operations as a `payout-review-required` row. A reason that comes back after its review was answered is reported again.

### How A Reconciliation Run Works

- Every run takes the payouts no run has reached for longest, so each due payout has its turn however many are due. Half of a run is kept for payouts whose money is neither with the seller nor on its way (failed payouts that still hold wallet money or an unreturned transfer, and requested payouts not sent after 15 minutes), and a run works on these and the others in turn. When more of the first kind wait than half a run takes, the ones no run has reached yet come before payouts in transit that a run has already reached. A run that is slow leaves the rest to a later run, where they keep their place.
- A payout Stripe reported paid is asked about again once a day for 10 days, because a bank can return it without the report reaching us.
- One caller at a time sends or closes a payout. A run skips a payout that its own request or another run holds, and a failure recorded meanwhile is settled by a later run, not at once.
- A payout stays with the Stripe account its transfer named, also after the seller connects another account. Status reads, the bank payout and the transfer reversal all use that account.
- Every attempt to send a transfer or a bank payout first looks for what an earlier attempt created, and then sends with the key of the first attempt. Stripe repeats its first answer for a key for about a day, a server error included. A payout answered that way is therefore not sent again until the key has expired; it is reported after its first hour and sent once Stripe accepts the key again. Do not send it by hand: look in Stripe for a transfer in the group `payout:<payout id>` first, because Stripe may still complete the first request on its side.
- A failed payout whose transfer attempt left no answer is credited only after Stripe has been asked whether the transfer exists. A transfer that is found is returned first. "None found" counts only 15 minutes after the attempt.
- The worker log names each payout a run could not reconcile with a fixed code (`provider:<category>:<status>`, `provider:timeout`, `settlement-rule` or `internal`). The failure's own words are in the stored run on the payout operations page.

### Payout Reviews

List the open reviews with their reasons (read-only):

```sql
SELECT r.payout_id, r.account_id, p.status, r.request_json->>'reason' AS reason, r.created_at, r.updated_at
FROM settlement_provider_operations r
LEFT JOIN settlement_payout_pages p ON p.payout_id = r.payout_id
WHERE r.operation_kind = 'payout-review-required' AND r.status = 'pending'
ORDER BY r.created_at;
```

`updated_at` is later than `created_at` when an answered review was opened again. A review is marked `succeeded` when the payout settles, paid or failed, and that answers its question. A review that suspects the seller was paid twice stays open after that, and so can one about an earlier attempt when the payout is paid later: read the status next to it.

Look at the last column before anything else. **Where a run settles the payout, never correct the wallet**: a run does not see a Wallet Adjustment, so it credits the seller a second time or sends money the wallet already got back.

| Reason starts with | What it means | What to check or do | Who settles it |
| --- | --- | --- | --- |
| A payout has not been sent after repeated attempts. | An hour after its request the transfer or bank payout is still not made. Runs keep trying. | The stored run's error for the payout. If Stripe answers with a saved error, wait for the key to expire. If the earlier attempt cannot be looked up, check the connected account still exists. | A run sends it. Never correct the wallet. |
| A payout has no provider account to be sent to. / A payout has no provider account to be checked on. | The seller's payout setup names no Stripe account, and none is on record for the payout. Nothing more is sent or returned until there is an account. For "checked on", a transfer and a bank payout already exist. | Why the account is gone from payout setup. Have the seller finish payout setup again. | A run sends or checks it once there is an account. Never correct the wallet. |
| The provider has no payout by this reference / The provider refused to report on this payout | Stripe answers 404, or 401/403, for the bank payout on the account it was sent from (or on the seller's account when none is on record). Runs keep asking. | Whether the connected account was disconnected or deleted, and the payout's state in Stripe on that account. Restore access if it was lost. If Stripe can never answer again, hand the payout to engineering. | A run, once Stripe answers: a payout reported failed is returned and credited. Never correct the wallet. |
| A payout's transfer and provider payout name different provider accounts. | See Payouts Naming Two Accounts below. Nothing more is created. A run still reads a bank payout on record: a matching paid one completes the payout, a failed one credits nothing. | Both accounts in Stripe. | A person, for an open payout only. Follow the steps below. |
| Stripe's payout does not match this one. | Stripe reports the bank payout on record paid or failed, but its reference, amount, currency or `payout_id` metadata is not this payout's, or Stripe did not say the amount or currency. Nothing is settled, returned or credited, and runs keep asking. The reason is the same when Stripe sent the report itself (`payout.paid`, `payout.failed`), also when a failed bank payout is another one than the payout has on record. | The bank payout in Stripe against the payout's net amount, and which payout its metadata names. Establish which bank payout is this payout's, and whether the seller was paid. | A person, with engineering: the reference on record has to be put right. Never correct the wallet before that, because a run settles the payout once the records agree. |
| This payout is not what was asked of Stripe before. | The recorded request for the payout's transfer or bank payout has another payout, account, amount or currency than the payout. Nothing more is sent, returned or credited. A run still reads a bank payout on record: a matching paid one completes the payout, a failed one credits nothing. | The `platform-transfer-create` and `connected-account-payout-create` rows of the payout against its page, the transfer group `payout:<payout id>` and payouts with metadata `payout_id` in Stripe. | A person, with engineering: the record has to be put right first. Never correct the wallet before that. |
| An earlier transfer attempt could not be confirmed. / An earlier payout attempt could not be confirmed. The rest of the reason says "is incomplete". | Stripe returned only part of the list. Nothing is sent or credited on that answer, and runs ask again. | The transfer group `payout:<payout id>`, and payouts with metadata `payout_id` on the account. If the reason stays after several runs, hand it to engineering. | A run, as soon as an answer is complete: it sends an open payout and credits a failed one. Never correct the wallet. |
| The same two reasons, containing "more than one", "does not match" or "was returned". | Stripe holds something for this payout that a run must not guess about. Nothing is sent or credited while Stripe answers this. | The same places. Establish where the money is, and whether the seller was paid. | A person. Correct the wallet only when every transfer for the payout is confirmed returned in full and no bank payout was made. |
| A payout that must not be sent has a transfer on record. | A payout that failed, or whose amount the wallet never took, has a transfer or a bank payout attempt on record that its failure does not explain. The wallet is not credited. | Whether the transfer and a bank payout exist in Stripe. If the bank payout was paid, the seller has the money. If one exists and is not paid yet, change nothing and hand it to engineering: it can still be paid, or fail and be credited by a run. If one failed and no transfer is on record, hand it to engineering too. | A person, only when Stripe has no bank payout. The transfer must be returned in full first. Do not credit a payout the wallet was never debited for. |
| A failed payout has a transfer attempt on record and no provider account to check it against. / The provider could not be asked whether a failed payout's transfer was made. | The wallet is not credited because a transfer may be out. Runs keep asking. | The transfer group in Stripe, and why Stripe cannot be asked. Restore the account or the access. Do not return a transfer by hand: a run finds it, returns it and then credits. | A run, including when there is no transfer. Never correct the wallet. |
| The provider did not return a failed payout's transfer. | The reversal was refused. Each run asks again and credits the wallet once the transfer is back. | Why Stripe refuses the reversal (connected account balance). Returning the whole transfer in Stripe is safe: the next run sees it and credits. | A run. Never correct the wallet, also not after returning the transfer in Stripe. |
| A closed payout still has a transfer that was not returned. | The payout is closed and credited, or has no debit a run can match, while a transfer for it is still with the connected account. The seller may have the money twice. Runs stop taking the payout for this once it is on record; it stays on the list of payouts needing attention. | The transfer and its reversals in Stripe against the payout's ledger entries. | A person, with finance. |
| A failed payout still holds wallet money that could not be matched to its debit. | Everything a run can return has been returned and the wallet still shows a debit for the payout, stored under an entry the run does not know (older payouts). Runs stop taking the payout for that money once this is on record; it stays on the list of payouts needing attention. | The payout's ledger entries against what Stripe shows. | A person. The correction is a wallet adjustment. The payout stays on the list afterwards, because the adjustment does not name it. |
| The provider refused a payout that was already sent or has a provider payout on record. | A create was refused although a bank payout is on record. The payout stays open. | The bank payout on record in Stripe. | A run, from what Stripe reports about that bank payout. Never correct the wallet. |
| Provider reports another payout paid for this payout / Provider reports paid for a locally failed payout | Stripe paid something our records closed or tied to another bank payout. | Whether the seller was paid and credited; this is a possible double payment. | A person: finance and engineering. |

No operator command closes a payout or settles a review. Where the table says a person settles it, balance corrections go through Wallet Adjustment Operations after the Stripe side is confirmed. Name the payout in the adjustment's reason, and check the payout's ledger entries for a reversal first.

A failed payout can have been credited before runs asked Stripe about unanswered transfers. List those whose transfer attempt never got an answer (read-only), and look in Stripe for a transfer in the group `payout:<payout id>` for each. A transfer that exists there means the seller may have the money twice; hand it to finance and engineering.

```sql
SELECT p.payout_id, p.account_id, t.status, t.error_message, t.updated_at
FROM settlement_payout_pages p
JOIN settlement_provider_operations t
  ON t.payout_id = p.payout_id AND t.operation_kind = 'platform-transfer-create'
WHERE p.status = 'failed'
  AND p.provider_transfer_reference IS NULL
  AND t.provider_object_reference IS NULL
  AND EXISTS (
    SELECT 1 FROM settlement_ledger_entry_pages e
    WHERE e.payout_id = p.payout_id AND e.kind = 'payout-reversal'
  )
ORDER BY t.updated_at;
```

### Payouts Naming Two Accounts

Before payouts were kept with their transfer's account, a seller who connected another account while a payout was open could leave a transfer on the old account and a bank payout request naming the new one. Reconciliation reports these once and creates nothing more for them. Count them (read-only):

```sql
SELECT p.status, count(*)
FROM settlement_provider_operations t
JOIN settlement_provider_operations o
  ON o.payout_id = t.payout_id AND o.operation_kind = 'connected-account-payout-create'
JOIN settlement_payout_pages p ON p.payout_id = t.payout_id
WHERE t.operation_kind = 'platform-transfer-create'
  AND NULLIF(btrim(t.request_json->>'providerReference'), '') IS NOT NULL
  AND NULLIF(btrim(o.request_json->>'providerReference'), '') IS NOT NULL
  AND t.request_json->>'providerReference' <> o.request_json->>'providerReference'
GROUP BY p.status;
```

Replace the first line with `SELECT t.payout_id, p.account_id, p.status, t.provider_object_reference AS transfer, t.request_json->>'providerReference' AS transfer_account, o.provider_object_reference AS bank_payout, o.request_json->>'providerReference' AS payout_account` and drop `GROUP BY` to list them. Leave the ones whose status is `failed` and that have no bank payout reference to the runs: a run can still return the transfer and credit the wallet, so a correction would credit it twice. With a bank payout reference, a run returns and credits nothing: hand those to engineering, and do not correct the wallet first. For each one whose status is `requested` or `in-transit`:

1. In Stripe, open the transfer and confirm which account received it and whether it was reversed.
2. On both accounts, look for a payout with metadata `payout_id` equal to the payout.
3. If a bank payout exists and is paid, the seller has the money. A run completes the payout when that bank payout is the one on record; otherwise hand the payout to engineering to record it. Do not credit the wallet.
4. If a bank payout exists and is not paid yet, change nothing and hand the payout to engineering: it can still be paid or fail, and a failed one is not credited by a run.
5. If no bank payout exists on either account, the money is in the first account's Stripe balance and the wallet is still debited. Finance decides between paying it out from that account in Stripe and reversing the transfer; only after a reversal is confirmed may the wallet be corrected.
6. Record what was done where the team tracks payout reviews. Nothing in the app sends, returns or credits these open payouts by itself.

## Duplicate Webhook

1. Look up the provider event id.
2. Confirm the webhook event inbox table has only one processed row for that id.
3. Confirm no duplicate payout reversal or payment status transition was posted.
4. If a duplicate changed state, freeze payout retries for the affected account and escalate to engineering.

## Insufficient Platform Balance

1. Confirm the payout preview platform balance forecast.
2. Confirm the Stripe Dashboard available balance for the payout currency.
3. Do not debit the account wallet if platform balance is already insufficient.
4. If a payout failed after debit, confirm the fail-fast reversal restored wallet available balance.
5. Finance decides whether to fund Stripe balance or ask the account operator to retry later.

## Stuck Payout Setup

1. Refresh payout setup readiness.
2. If requirements remain missing, create a fresh embedded setup session.
3. If the embedded Account Session expired, send the account operator through the payout setup page again so a new session is generated after authentication.
4. Do not collect bank account, tax, identity, or other sensitive payout details in the app.
5. `provider_account_owner_unclear` in the failure signal means Stripe may already have an account for this seller, and Chase Sets has none on record. Nothing was created. In Stripe, look for connected accounts whose `chase_sets_account_id` is the seller's account. If there are two, find out which one the seller used, and close the other one only when it holds no money. Setup then uses the account that is left. If there is one or none, Stripe's list of accounts could not be read: have the seller try again, and if it stays, hand it to engineering.
6. `provider_account_lookup_incomplete` in a `payout-account-lookup-incomplete` signal is no failure. The seller has no payout account on record, Stripe's list of the accounts made since the seller joined took longer than 4 seconds, and none of those read was the seller's, so setup made one. Stripe may now have an older account with the same `chase_sets_account_id` that was never recorded and never paid by Chase Sets. The one on record is the seller's. The other may be closed when it holds no money.

## Stuck Checkout

1. Check checkout status for blocking reason codes.
2. Check the payment timeline and provider event record.
3. Use deterministic checkout recovery for duplicate or interrupted submits.
4. Run payment reconciliation for stale provider status.
5. Keep card, bank, and wallet payment details inside Stripe-hosted or Stripe-managed confirmation surfaces.

## Refunds And Disputes

1. Confirm the provider event and provider object reference.
2. Confirm the wallet timeline shows the expected seller refund debit, dispute hold, dispute release, or reversal.
3. Use operator wallet actions only when provider reconciliation cannot express the required adjustment.
4. Finance owns the final accounting decision for partial refunds, lost disputes, and recovered disputes.

## Provider Outage

1. Check Settlement provider health and Stripe status.
2. Disable payout submissions before disabling webhook processing.
3. Keep accepting webhooks if signature verification is healthy.
4. Run reconciliation after recovery.
5. Do not switch production to fake adapters.

## Rollback

- Disable new payout setup/session creation first by turning off the account-facing setup entry point or guarding the setup-session endpoints; leave existing payout-ready accounts readable and do not delete provider references.
- Keep Stripe Payments and Connect webhook ingestion online as long as signature verification is healthy, even while setup/session creation or payout submission is disabled.
- Keep payout readiness refresh and reconciliation available for support/operator use; refreshes must remain provider-neutral and must not collect bank, tax, identity, or document data in Chase Sets.
- Do not mutate dashboard access, responsibilities, or connected-account ids as a rollback shortcut; disable setup/session creation or payout submission first.
- Disable payout request/submission actions before disabling webhook processing, and confirm any wallet debit that already happened has either an in-transit provider payout or an exactly-once reversal.
- Do not remove read-model columns during rollback.
- Do not switch production to fake payment, fake money movement, noop email, or sandbox postage adapters.
- After recovery, rerun staging Stripe money smoke, refresh provider readiness for canary accounts, replay/verify the provider event ids involved in the incident, and attach the rollback rehearsal result to the Stripe money operations record.
