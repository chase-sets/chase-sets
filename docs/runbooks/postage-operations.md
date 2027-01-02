# Postage Operations Runbook

This runbook covers postage label provider configuration and operational checks for Fulfillment.

## System Boundaries

- Fulfillment owns shipment state, package assembly, label references, tracking identifiers, and delivery outcomes.
- Ordering owns postage policy authoring, active policy resolution, package-plan evaluation, and immutable order snapshots.
- `@chase-sets/postage-labels` defines the provider-neutral postage label port.
- EasyPost is the first USPS-compatible provider adapter.
- Local development and tests use the sandbox adapter unless EasyPost configuration is supplied.
- Deployables compose the configured provider into Fulfillment through the `postageLabelProvider` host port.

## Admin Policy Changes

Use Admin Web > Postage Policies to create and revise draft policies. Review parcel-required options, letter thresholds, physical flags, signature requirements, and insurance requirements before activation.

Activation affects new checkout and accepted-offer orders only. Existing orders and shipments keep their committed package-plan snapshot. Do not mutate existing orders to simulate a policy rollback.

To roll back an active policy, create or revise a draft that matches the previous policy version and activate it. Fulfillment must continue using the shipment snapshot it received from Ordering.

## EasyPost Configuration

Platform API settings:

- `EASYPOST_API_KEY`: server-side EasyPost key. Use a test key for sandbox label purchase flow testing.
- `EASYPOST_WEBHOOK_SECRET`: EasyPost webhook HMAC secret. Required in production whenever EasyPost postage is configured.
- `EASYPOST_MODE`: `test` or `production`; defaults to `test`.
- `EASYPOST_API_BASE_URL`: optional override for non-default environments.

EasyPost webhook destination:

- Production: `https://api.<environment-host>/api/fulfillment/provider/postage/webhooks`
- Local or staging: use the matching platform API origin with the same `/api/fulfillment/provider/postage/webhooks` path.

Fulfillment verifies EasyPost HMAC headers before normalizing provider payloads. The provider event id is idempotent in `fulfillment_postage_provider_events`; duplicates should return as duplicates without replaying shipment domain commands.

### Events Without A Shipment

An event is matched by the label's purchase or void in `fulfillment_postage_label_operations`, or by the shipment's page, and is applied to what the shipment's own history holds. An event that finds nothing is stored with `handoff_state` `unmatched`. The usual reasons are a label that is still being attached, or a return whose page is not there yet. `fulfillment.carrier-event-retry` runs every five minutes and tries each such tracking or refund event again, twelve times in about two and a half days: after 5, 15, 35 and 75 minutes, then at growing intervals. It also finishes an event whose request stopped halfway, which stays `reserved`. It reads only stored events and never asks EasyPost.

The job logs `A carrier event needs attention.` with the event's id and one of these problems:

- `failed`: the try stopped on an error. It is tried again unless `lastTry` is true.
- `no-subject-found`: the last try found no shipment or return. The event stays `unmatched` until retention deletes it 90 days after it arrived.

A worker whose `WORKER_NATIVE_JOBS` lists the job hands it to its native host, which names each such event among the pass's items with a code in place of these problems: `given-up-` stands before the code on the last try, and `given-up-no-subject-found` is the second problem. The [runner's README](../../bounded-contexts/fulfillment/features/shipments/api/carrier-event-retry-runner/README.md) lists the codes.

Use this query to list the events that nothing was found for. `provider-event` rows carry no tracking number and are never tried again.

```sql
SELECT provider_event_id,
       provider_mode,
       event_kind,
       status,
       handoff_state,
       claim_generation AS tries,
       occurred_at,
       received_at
FROM fulfillment_postage_provider_events
WHERE handoff_state IN ('unmatched', 'reserved')
  AND event_kind IN ('tracking-status', 'refund-status')
ORDER BY received_at DESC
LIMIT 50;
```

Look the event up in the EasyPost console by its id. A label that was bought outside Chase Sets, or that its shipment no longer uses, needs nothing.

## Package Plan Defaults

Ordering commits a package plan when an order is created. Fulfillment projects that plan onto the shipment and uses it as the default source of package dimensions and weight for USPS label purchase.

Manual package fields are an override path. Operators should only use them when the physical package differs from the committed plan; normal seller fulfillment follows the shared marketplace packaging policy.

Letter mailpieces are not parcel labels. If an order is planned as a letter, Fulfillment should use the letter preparation path instead of buying a USPS parcel label.

Package plans created by new orders include `postagePolicySnapshot` with policy version, parcel-required result and reasons, signature-required result and reasons, insurance-required result and reasons, insured value, and Shipping Evidence Tier. Legacy package plans without that metadata remain fulfillable only through the explicit compatibility behavior covered by the milestone cleanup checklist.

Default value tiers are:

- Letter mailpiece refused above $50.
- Signature delivery confirmation required at $250 or more.
- Carrier insurance required at $500 or more.

## Fulfillment Enforcement

Fulfillment label purchase reads `shipping_plan_snapshot.postagePolicySnapshot`. If `signatureRequired` is true, the provider-neutral postage label request uses signature delivery confirmation. If `insuranceRequired` is true, the request includes the committed `insuredValueAmount`. EasyPost maps those facts to provider shipment options for signature confirmation and insurance.

Address and package overrides remain operational overrides. They do not remove signature or insurance requirements committed by Ordering, and they must not convert a parcel-required shipment into a non-compliant letter flow.

Validation failures are recorded as failed postage label operations before any provider call. Provider capability failures and generic provider errors are also recorded as failed operations and reflected on the shipment label status. The support-facing shipment detail page exposes only bounded diagnostic facts: buyer shipping option, committed policy version, parcel/signature/insurance requirements, requested mailpiece class, requested service level, delivery confirmation, insurance amount, Shipping Evidence Tier, label status, provider outcome, and redacted provider event status. Raw provider payloads, sender addresses, and recipient addresses must not be copied from operation tables into support diagnostics.

## Label Flow

The EasyPost adapter creates shipments from sender and recipient addresses plus package dimensions and weight, returns USPS rates, buys the selected rate, and provides the tracking number and label document URL.

USPS label refunds are modeled as label void requests. A voided label moves the shipment back to awaiting a label while preserving provider refund metadata on the shipment read model.

EasyPost does not refund USPS First-Class letters and flats ([USPS support and FAQs](https://support.easypost.com/hc/en-us/articles/17409498201869-USPS-Support-and-FAQs)), and a test label can only be refunded within a minute of buying it. On TCGplayer and eBay orders a seller can still give up a label the carrier refuses. The page first says its postage does not come back, the wallet is not credited, and the postage still counts in what the sale earned.

A seller can correct where a TCGplayer order ships before its label is bought. The marketplace's address is not changed: the correction is a row in `fulfillment_channel_ship_to_corrections`, deleted by an hourly sweep 90 days after the latest read of the marketplace address it stands beside was received (`original_received_at`, which moves to a newer read of the same address when a review sees one) or once the seller's account is closed, and each change is an event that names who made it and which parts changed, without the address. A purchase rereads the correction after it holds the order's label target, so a label is never bought to an address other than the one reviewed, and no correction is saved while a label for the order is bought, being bought or not yet known. If the marketplace's address changes after a correction, the order gets no label until the seller chooses one of the two; a choice made on a page that showed an address the marketplace has since replaced is refused, and when the marketplace's new address is the corrected one itself the order ships with nothing to choose. If a correction is deleted while the order still waits to ship, the order gets no label until the seller enters the address again or chooses the marketplace's, and a label already bought to it prints no address on its slip: the event stream `fulfillment.channel-ship-to-correction-<record id>` still says a correction was the seller's last choice. An eBay order's address is not stored here and is changed on eBay.

Real labels for TCGplayer and eBay orders are off unless the API has `CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED=true`. With a live EasyPost key and that off, a seller's review says real labels are not turned on, and nothing is quoted or bought. With it on, a label is paid for only from the seller's wallet: its full price is held before EasyPost is asked to sell it, and charged once it is bought. Production has it on, for its API only; staging and previews have it off. A seller whose wallet holds less than the price is refused before EasyPost is asked to sell, and sellers cannot yet add money in production, so there only a wallet with earnings or a credit can buy. To turn it off, set it to `"false"` in `productionApiEnvOverrides` in `scripts/render-platform-helm-values.mjs`, run `node scripts/render-platform-helm-values.mjs`, change the two expectations in `scripts/render-platform-helm-values.test.mjs` that name it, and release. New purchases stop once every API pod runs that release. Labels already bought can still be printed, shipped, checked and voided. A purchase whose answer was lost, and that the carrier never sold, stays in checking with its money held while the switch is off: a hold lasts 24 hours from when it was placed, a Check can place a new one when the last has expired or has less than an hour left, and turning the switch on again lets a Check finish the purchase. The seller pays the reviewed price, which counts insurance at 1% of the insured value and at least a dollar. EasyPost gives no price for insurance before a purchase, so if it changes that price, the platform pays the difference until `insuranceCents` in `infrastructure/easypost-postage/index.ts` follows. A return label for a TCGplayer or eBay order follows the same switch. It does not affect Chase Sets shipments or the return labels of support cases, which a live key always buys.

The price a seller reviews is EasyPost's rate plus, for an insured package, what EasyPost charges to insure it: 1% of the insured value, at least $1 ([EasyPost pricing](https://www.easypost.com/pricing)). EasyPost does not send that fee with its rates, so `infrastructure/easypost-postage/index.ts` works it out. If EasyPost changes its price, change it there, or sellers are charged the old one.

A seller's page finishes each label purchase it starts, so a seller who closes it can leave one unfinished. The worker job `fulfillment.channel-label-purchase-reconciliation` follows those every five minutes, at most 50 a pass, the longest untouched first. It comes back to a purchase every five minutes in its first day and every six hours after that. A label the carrier sold is charged to the seller's wallet once and its purchase is closed. A purchase whose outcome is unknown is only asked about, on its one shipment: the job never buys, so a label the carrier never sold waits for the seller's Check. A label found there that the carrier has already refunded is not charged: its purchase closes as not bought and its hold goes back. While the carrier is still deciding a refund, nothing is charged and the purchase stays open, because a charge made then would only come back through a void the seller asks for; if the carrier refuses the refund, the label stands and is charged then. The seller's Check treats both the same way. A purchase already recorded as bought is charged from that record without asking the carrier again. A purchase that closes without a charge records why first, then returns its hold, then closes. If that stops part-way, for example because the wallet does not answer, the order can get no other label meanwhile, and the job finishes closing it, trying every five minutes however old it is. Each pass logs `Channel order label purchases followed up.` with its counts, and `A channel order label purchase needs attention.` at warning level, with the purchase's operation, seller and order record, for each of these:

- `error`, `confirmation-unreadable`, `label-not-recorded` or `carrier-not-askable`: the pass could not finish it. An `error` is tried again on a later pass; the others need someone to look at the purchase.
- `outcome-unknown`: the carrier still shows no label a day after the purchase started. It is named each time it is asked about from then on.
- `refund-undecided`: the carrier has a label for the purchase and has not decided a refund of it a day after the purchase started. Nothing is charged meanwhile. It is named each time it is asked about from then on. Nobody can ask for that refund through Chase Sets before the label is charged, so find out who asked EasyPost for it.
- `label-refunded`: the carrier had already refunded the label, so it was not charged. Its hold has gone back and its purchase is closed as not bought. The seller can buy a new label for the order.
- `close-unfinished`: the purchase is closing without a charge, because its label was refunded, came without its insurance or was never bought, but this pass did not see it close. Its hold may not have gone back yet. A later pass finishes it, or the seller's own page does. If it keeps being named, check that the seller's wallet can be written to.
- `charged-after-hold-ended`: the label was charged after its day-long wallet hold had ended and its money had gone back. The charge is made anyway, as it is when the seller finishes the purchase themselves, and can take the wallet below zero. It is logged by every pass that charges the label or finds it charged that way before the purchase closes, so a pass that stopped right after charging does not hide it, and it can appear more than once for one purchase. A purchase the seller's own request closes is not logged.

A label for a TCGplayer or eBay order that EasyPost sold without the insurance the seller reviewed is never charged and never shown as theirs, whether EasyPost says so when it is bought or a Check or the job finds the label later. Its purchase closes as `failed-safe` with `label-uninsured` and its hold goes back, and a `void-label` operation asks EasyPost for the refund once. `fulfillment.postage-label-void-reconciliation` follows that void as it follows a seller's. The seller's page says that the label was given back, and the order can have another at once. The platform bears a refund the carrier refuses: the void then closes as `failed-safe` with `provider-refund-rejected`. Each one logs the warning `A label was sold without the insurance asked for.` with the order record, the operation and EasyPost's shipment id. If it repeats for an order, find out why EasyPost does not insure it before the seller buys again. A label recorded as bought by a release from before this rule is not looked at again.

A seller can buy one more label for a TCGplayer or eBay order that already has one: a replacement, or on TCGplayer a label for a second box. It is a purchase of its own in `fulfillment_postage_label_operations`, with a label target that ends in `:another:` and a digest of the labels the order had, and the job above follows it as it follows a first label: it charges what the carrier sold once, closes a purchase that bought nothing, and never buys. A purchase the seller confirmed and that never started is closed as `review-expired` once its price is more than 15 minutes old, or as `seller-dropped` when the seller drops it first; neither charged anything. From the moment a replacement's purchase is recorded until it closes without buying or its label is voided, the label it replaces cannot be marked shipped. After a rollback to a release that cannot read such a purchase's confirmation, each pass names it `confirmation-unreadable` and leaves it open. The release that reads it finishes it, so do not close it by hand.

A seller can also buy a return label for a TCGplayer or eBay order that is marked shipped. It is a row in the same ledger with `operation_kind` `purchase-return-label` and a label target that starts with `return:`. It has no batch and no package, and its tracking number is never sent to the marketplace. The job above follows these too, up to 50 more a pass and by the same rules: it charges once what the carrier sold, closes a purchase that bought nothing, and never buys. A void of one is a `void-label` row whose batch is `return:<purchase operation id>`. The buyer's address is not stored, only a hash of the reviewed shipment, so look an address up in the postage provider's console by the row's `provider_shipment_id`.

Rebuy after void must use the original Fulfillment shipment `shipping_plan_snapshot`; do not re-evaluate the active Ordering postage policy for the shipment. If the original snapshot required parcel, signature, or insurance, the rebuy path must continue enforcing those requirements even after operators activate a newer Admin postage policy.

EasyPost can complete USPS refunds asynchronously after the void request. EasyPost's [shipping refund](https://docs.easypost.com/docs/shipments/shipping-refund) and [event](https://docs.easypost.com/docs/events) docs describe USPS refund processing as delayed and `refund.successful` as the Event created when a non-instantaneous refund completes. Fulfillment launch proof therefore needs both the synchronous void result and the later EasyPost refund lifecycle callback. The EasyPost adapter normalizes `refund.*` webhook events, including `refund.successful`, into `refund-status` rows in `fulfillment_postage_provider_events`; the launch gate is not satisfied by `label_refund_status` alone.

`fulfillment.postage-label-void-reconciliation` covers a decision whose callback was missed. Three days after EasyPost accepted the void of a shipment's label, it reads at EasyPost how the refund stands, at most once a day for each void and 20 voids a pass. It never asks for another refund. A decision is applied as the callback would apply it, so the postage is credited once whichever comes first. It is stored in `fulfillment_postage_provider_events` with an id that starts with `refund-check:`; such a row is not callback evidence. `A shipment label's refund needs attention.` names a void with one of these problems:

- `undecided`: EasyPost has the request and has not decided it after 30 days. Ask EasyPost about the shipment.
- `no-refund-at-carrier`: EasyPost has no refund for the label after 30 days, although it accepted the request. A letter label is one reason. The job does not ask again; decide with EasyPost's answer what the seller is told.
- `other-postage-account`: the label was bought with another provider account or mode, so this one is not asked. It is named after 30 days. Look the refund up in that account.
- `not-applied`: EasyPost decided, but the decision could not be applied. `detail` is the `processing_result` of the stored event.
- `failed`: EasyPost could not be asked or its answer was not clear. The void is looked at again a day later. After three of these a pass ends.

## Operational Checks

Before enabling a real postage provider in a shared environment:

1. Confirm the platform API starts with the intended provider mode.
2. Purchase a test label through a seller shipment workflow.
3. Confirm the shipment timeline stores provider-neutral references only.
4. Void the label and confirm the shipment returns to awaiting-label state.
5. Configure the EasyPost webhook destination with the matching `EASYPOST_WEBHOOK_SECRET`.
6. Confirm `tracker.updated` callbacks create `fulfillment_postage_provider_events` rows and advance Fulfillment shipment state only.
7. Confirm tracking updates do not mutate Ordering, Payments, or Settlement state directly.

When diagnosing a failed label purchase:

1. Open the seller shipment detail page and inspect Postage diagnostics.
2. Compare buyer shipping option with the committed policy version, parcel-required result, signature-required result, insurance-required result, Shipping Evidence Tier, and policy reasons.
3. Check the latest postage label operation. A `postage_policy_validation_failed` shipment label error means Fulfillment rejected a non-compliant label request before the provider was called.
4. If the operation failed with `postage_provider_capability_failure`, confirm whether the provider mode supports the requested bounded capability, such as signature delivery confirmation.
5. A purchase the provider refused before buying, such as a bad address or a service without a rate, closes as `failed-safe` with `refused-before-buying`, and the shipment shows the provider's reason. The seller corrects it and buys again. "The shipment is not in this postage account's mode." is ours to correct: `EASYPOST_API_KEY` is a key of another mode than `EASYPOST_MODE`, and no label is bought until both agree. A purchase whose answer never came stays `ambiguous` while the reconciliation job looks for its label. It closes with `provider-not-purchased` when there is none after 30 minutes. When it finds a label but the shipment was cancelled or already has another one, the purchase closes with `label-voided` and an `orphan-label-void` operation asks the provider for the refund. That operation ends as `effect-applied`, or as `failed-safe` with `provider-refund-rejected` when the provider refuses, and the seller's shipment page says which. The label was never attached, so the seller was not charged and the platform bears a refused refund. One that stays `reserved` or `ambiguous` is settled on a later pass, which reads how the refund stands before asking for it. A label bought with another provider account or mode than the configured one waits for that account to come back until 48 hours after its last attempt, so a deploy, a rollback or a wrong setting closes nothing that was tried in the last two days. Then it closes with `postage-account-changed`: check in the console of the account that bought it whether the refund was requested, and request it if not. It closes with `label-in-use` when the shipment uses the label after all, and nothing is refunded.
6. A seller's void whose answer never came stays `ambiguous` until the reconciliation job reads at the provider how the refund stands. It asks for the refund only when none was asked for. The shipment then shows the refund as requested, made or refused, and the void ends as `effect-applied`. The provider's own refund message settles it the same way when it arrives first. When the shipment was marked shipped with the label meanwhile, the void closes with `shipment-refuses-postage-operation`, the provider is not asked, and a refund message is recorded on the void alone. A void made with another provider account or mode than the configured one waits 48 hours for that account to come back, as in step 5, and then closes with `postage-account-changed`. The shipment keeps the label, its page sends the seller to support before they use it, and another void is refused while the other account is configured. This happens to a shipment that already left with the label too, so read the shipment first: a label in use must not be refunded. Otherwise check in the console of the account that bought the label whether the refund was requested. If it was not, either request it there or tell the seller that they can use the label. If it was, tell the seller not to use the label. The shipment can take a new label only after the void is recorded, which the refund message of that account does. Without that message, configure that account again, so the seller can void the label and the job can read its refund.
7. A label the provider sold without confirming the insurance the purchase asked for is never attached. The purchase closes as `failed-safe` with `label-uninsured`, whether the provider says so when the label is bought or the reconciliation job finds the label later, and an `orphan-label-void` operation asks for the refund once, as in step 5. The shipment shows the reason with the label error code `postage_label_uninsured` and can have a new label at once. The seller was not charged, and the platform bears a refused refund. Each one logs the warning `A label was sold without the insurance asked for.` with the shipment, the operation and the provider's shipment id. Where the native host runs the reconciliation, the pass logs `Native scheduled job item failed; the job runs again when it is next due.` instead, with `errorCode` `label-uninsured` and the `item` `<shipment>.<operation>`. The provider's shipment id is then in the `orphan-label-void` row. If it repeats for the same shipment, check why the provider does not insure it before the seller buys again.
8. If the operation failed with another provider error, use the provider-neutral shipment id, label id, tracking identifier, provider event id, and redacted provider status fields to investigate in the provider console.
9. Do not expose `request_json` address contents or `payload_json` provider payloads in tickets, logs, launch evidence, or GitHub issues. Redact provider account internals and private address data.
10. A seller's label purchase or void that fails on our side before the provider was asked closes as `failed-safe` with `failed-before-carrier`, and the log has the error. Nothing was bought or voided, and the seller can start again. If the row could not be closed either, it stays `reserved` or `invoking`, the seller is told the request is pending, and the reconciliation job settles it.

Return labels keep their own ledger, `fulfillment_return_shipment_label_operations`, and `fulfillment.return-label-purchase-reconciliation` settles its unfinished purchases. A purchase whose answer was lost stays `pending` while the job looks for its label, and closes as `failed` when none turned up within 30 minutes of its start. `error_message` then has the provider's error code and HTTP status if it answered, never its text, which can repeat an address. Only the account that started a purchase can look its label up, so no other one is asked. When another provider account or mode is configured, the purchase waits until 48 hours after it was started, and so does one that names a label the provider no longer shows. Until then the case's label request stays open too: the buyer and the seller see `Creating label`, and a void for a case cancelled in the meantime waits behind it. The purchase then closes as `failed` and the support request asks operators to check: look in the console of the account named by the row's `provider_name` and `provider_mode` for a label with the row's `idempotency_key` as its reference, and request its refund if the return does not use it. When the job finds a label for a return that was cancelled, expired or already has another one, the purchase closes as `succeeded` and an `orphan-label-void` row asks the provider for the refund. `pending` means the provider has not answered and is asked again after five minutes, `provider-succeeded` that it is still deciding and is asked once a day, `succeeded` that it refunded the label, and `failed` that nothing more is asked, with the reason in `error_message`. Either the provider refused, so the label stands and the platform bears its postage, or the label was bought with another provider account or mode than the configured one, and that account had not touched the row for 48 hours. A shorter change of account closes nothing. For a label from another account, check the refund in the console of the account named by the row's `provider_name` and `provider_mode`, and request it if there is none. A row that was still `pending` when it closed may never have been requested.

The label a return does have is also refunded only by the account that bought it. While another provider account or mode is configured, nothing asks the provider: the void of a cancelled case is tried again at least once an hour, a lapsed return stays open, and both log `This return label was bought with another postage account, so its refund has to be requested there.` The `void-label` row names that account. If it is not coming back, request the refund in its console. The return does not close by itself then.

The support request shows operators, and nobody else, why a purchase or the refund of an unused label was given up. It does not name the account, so read that from the row. A return that has a label of its own, in use or voided, shows none of this. The job then logs each one once as `A return label purchase or refund was not settled.` with the return shipment and, as its detail, the reason and the account: `unused-label-refund-refused`, `unused-label-account-changed` or `label-purchase-unconfirmed`. This lists all of them:

```sql
SELECT unused.return_shipment_id,
       page.support_request_id,
       unused.provider_name,
       unused.provider_mode,
       unused.provider_shipment_id,
       unused.error_message,
       unused.completed_at
FROM fulfillment_return_shipment_label_operations AS unused
JOIN fulfillment_return_shipment_operator_pages AS page USING (return_shipment_id)
WHERE (unused.operation_kind = 'orphan-label-void'
    OR unused.error_message LIKE 'A label for this return may have been bought%')
  AND unused.status = 'failed'
  AND page.label_status IN ('ready', 'voided')
ORDER BY unused.completed_at DESC
LIMIT 25;
```

The job does not look at purchases that were already `succeeded` before it learned to do this.

Use this query shape for support diagnostics when a database check is necessary:

```sql
SELECT operation_kind,
       provider_name,
       provider_mode,
       status,
       request_json #>> '{serviceLevel}' AS requested_service_level,
       request_json #>> '{deliveryConfirmation}' AS requested_delivery_confirmation,
       request_json #>> '{insuranceAmount}' AS requested_insurance_amount,
       request_json #>> '{package,mailpieceClass}' AS requested_mailpiece_class,
       request_json #>> '{postagePolicySnapshot,policyVersion}' AS policy_version,
       request_json #>> '{postagePolicySnapshot,parcelRequired}' AS parcel_required,
       request_json #>> '{postagePolicySnapshot,signatureRequired}' AS signature_required,
       request_json #>> '{postagePolicySnapshot,insuranceRequired}' AS insurance_required,
       request_json #>> '{postagePolicySnapshot,insuredValueAmount}' AS insured_value_amount,
       request_json #>> '{postagePolicySnapshot,shippingEvidenceTier}' AS shipping_evidence_tier,
       error_message,
       created_at,
       completed_at
FROM fulfillment_postage_label_operations
WHERE subject_kind = 'shipment'
  AND subject_id = '<shipmentId>'
ORDER BY created_at DESC
LIMIT 25;
```

Provider event diagnostics should select bounded event columns only. Do not select `payload_json` for routine support work.

Before closing postage snapshot cleanup:

1. Confirm recent orders have `shipping_plan_snapshot.postagePolicySnapshot.policyVersion`.
2. Confirm checkout copy does not imply signature outside the evaluated policy result.
3. Confirm label operation requests include `deliveryConfirmation` only when the snapshot requires signature and `insuranceAmount` only when the snapshot requires insurance.
4. Confirm no production shipment awaiting label depends on missing policy metadata for a policy-required decision.
5. Confirm new label operation requests no longer persist sender or recipient address bodies in `request_json`; historical rows that predate this cleanup remain retained audit data and must not be exposed through support diagnostics.
6. Confirm temporary migration scripts and backfill flags are removed or documented as retained audit data.

Run the read-only cleanup evidence report against the target environment before closing the cleanup gate:

```powershell
pnpm run ops postage-policy:cleanup-evidence --environment=production --ordering-database-url=$env:ORDERING_DATABASE_URL --fulfillment-database-url=$env:FULFILLMENT_DATABASE_URL
```

The report must show `activeSnapshotCoverageComplete: true` before the cleanup gate is closed. Historical immutable snapshots remain retained audit data; the cleanup gate is about active rows, runtime decision paths, and temporary migration artifacts.

For production prelaunch proof, first deploy private proof mode with `PRODUCTION_MARKETPLACE_PROOF_ENABLED=true` and `PRODUCTION_MARKETPLACE_PUBLIC_ENABLED=false`; DigitalOcean then routes `https://chasesets.com/api/fulfillment/provider/postage/webhooks` to `platform-api` while normal public/admin `/api/*` traffic remains on the platform-api landing profile.

Use `https://chasesets.com/api/fulfillment/provider/postage/webhooks` as the EasyPost production webhook destination in this posture, store the signing secret as `EASYPOST_WEBHOOK_SECRET`, and back the Fulfillment launch evidence fields with the resulting EasyPost records. Do not hand-enter alternate callback URLs.

## Production EasyPost Proof

Before production marketplace promotion, Fulfillment must approve production postage readiness with `PRODUCTION_FULFILLMENT_POSTAGE_APPROVED=true` and a non-empty `PRODUCTION_FULFILLMENT_POSTAGE_REFERENCE` in the production GitHub Environment. The reference must point to the Fulfillment-owned rehearsal record. Keep approval unset while production remains landing-profile only or until every production-mode EasyPost proof below is complete.

Production buys real labels. It has a live key and calls `https://api.easypost.com/v2`, the same address as staging and previews. A member or connected agent who can buy labels, and the return-label worker for resolved support cases, can all spend money. Saving a shipping address also asks EasyPost to check it. Labels for TCGplayer and eBay orders, and their return labels, are paid from the seller's wallet and follow `CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED`, which is on. The approval variable is a launch gate and does not stop a purchase at runtime.

To stop live postage, add `"EASYPOST_API_BASE_URL": "https://api.easypost.com"` to `productionEnvOverrides` in `infrastructure/helm/platform/runtime-values.json`, regenerate the values and release. It takes a full release: the deploy refuses this name as a production GitHub variable. EasyPost answers `404` there, which has these effects until the override is removed:

- No label is bought. A purchase that comes due is closed as not bought and is not sent again, so the seller has to buy again, and a support case's return label is recorded as failed.
- Voids, and purchases whose outcome is unknown, stay open. The worker settles them once the address is right again.
- Shipping addresses are saved without being checked.

The rehearsal record must include:

1. EasyPost production mode is configured for production promotion with a live EasyPost key, `EASYPOST_MODE=production`, `EASYPOST_WEBHOOK_SECRET`, and no non-default `EASYPOST_API_BASE_URL` in production.
2. A low-risk parcel label is purchased through the seller shipment workflow, using the Ordering-committed Package Plan as the default dimensions and weight.
3. The shipment timeline and read model store provider-neutral label references, tracking identifiers, selected rate, label document URL, and provider metadata without leaking EasyPost internals into Ordering, Payments, or Settlement.
4. The purchased label is voided through the Fulfillment workflow, provider refund metadata is retained, and the shipment returns to awaiting-label state.
5. The production EasyPost dashboard has an active webhook destination pointing at `/api/fulfillment/provider/postage/webhooks`.
6. Tracking, delivery, and label lifecycle provider callbacks are processed and reflected only as Fulfillment-owned tracking state and integration facts, with redacted `fulfillment_postage_provider_events` query output showing at least four production EasyPost event rows matched to controlled shipments, at least three `tracking-status` rows, and at least one `refund-status` row attached.
7. At least one delivery exception scenario is rehearsed or provider-simulated so downstream Support, Payments, and Settlement owners know which Fulfillment facts they will receive.
8. A Letter Mailpiece order is rehearsed through the non-parcel preparation path. Fulfillment must not purchase a USPS parcel label for a shipment that Ordering planned as a letter.
9. A signature-required parcel label is rehearsed through the policy snapshot path. Fulfillment must pass provider-neutral signature delivery confirmation and keep provider-specific option names out of Ordering events.
10. Operator rollback is documented: if EasyPost production proof fails after marketplace promotion, set `PRODUCTION_MARKETPLACE_PUBLIC_ENABLED=false` and redeploy while preserving the Fulfillment evidence record and failed provider references for investigation.

Do not commit live EasyPost labels, addresses, API keys, tracking URLs with private account data, or provider account screenshots to the repository. Store the evidence in the approved launch record and reference it with `PRODUCTION_FULFILLMENT_POSTAGE_REFERENCE`.

Before assembling or refreshing the Fulfillment postage proof record, run the read-only provider proof status report and attach its redacted Fulfillment section to the private evidence record:

```powershell
pnpm run marketplace:provider-proof-status -- --environment production --payments-database-url "$env:PAYMENTS_DATABASE_URL" --settlement-database-url "$env:SETTLEMENT_DATABASE_URL" --fulfillment-database-url "$env:FULFILLMENT_DATABASE_URL"
```

The report summarizes `fulfillment_postage_provider_events`, postage label operations, and shipment label status rows so operators can see whether tracking, refund, purchase, and void evidence exists before running the launch gate command. It is status evidence only and does not replace `pnpm run ops marketplace:fulfillment-postage-evidence`.

Build the redacted Fulfillment postage approval record from the production EasyPost proof record. The proof record must include `proofCompletedAt`; rerun the production postage proof when the proof is older than 30 days at launch review.

```powershell
pnpm run ops marketplace:fulfillment-postage-evidence --proof .\secure\fulfillment-postage-2026-05-30.json --reference FULFILLMENT-POSTAGE-2026-05-30
```

The command fails unless the proof record is production, uses EasyPost production mode, points at the HTTPS `/api/fulfillment/provider/postage/webhooks` destination on a production Chase Sets host, includes the controlled parcel shipment id, EasyPost `shp_` shipment id, EasyPost `pl_` label id, EasyPost `trk_` tracker id, tracking identifier, delivery-exception evidence kind, label void/refund provider object reference, Letter Mailpiece shipment id, at least four `fulfillment_postage_provider_events` `evt_` ids matched to shipments, at least three `tracking-status` `evt_` ids, one `refund-status` `evt_` id, and proves every required parcel label, void/refund, tracking, delivery exception, and Letter Mailpiece rehearsal.

Delivery exception evidence can use `deliveryExceptionEvidenceKind: "provider-event"` with a concrete EasyPost `deliveryExceptionProviderEventId`, or `deliveryExceptionEvidenceKind: "fulfillment-rehearsal"` with a concrete `deliveryExceptionRehearsalShipmentId` from the authenticated Fulfillment exception workflow. This exception-path choice does not replace the EasyPost production provider-event requirements for tracking and refund status rows.

### Refund Status Provider Event Evidence

When the controlled parcel label has already been voided, do not purchase another production label just to satisfy the missing `refund-status` row. First use the existing controlled shipment, EasyPost shipment id, label id, tracking code, and refund/provider object reference from the void response.

1. In the EasyPost production dashboard or API, find the refund associated with the controlled EasyPost shipment or tracking code.
2. If the refund is still submitted, wait for EasyPost to complete it. EasyPost documents USPS refund processing as at least 15 days and carrier-dependent processing as no greater than 30 days before `refund_status` moves to `refunded`.
3. When an EasyPost Event with description `refund.successful` is available, redeliver or replay that Event to `https://chasesets.com/api/fulfillment/provider/postage/webhooks` using the configured production webhook destination.
4. Confirm Fulfillment recorded the provider lifecycle fact before updating the launch proof record:

```sql
SELECT provider_event_id,
       event_kind,
       subject_kind,
       subject_id,
       tracking_identifier,
       provider_object_reference,
       status,
       received_at
FROM fulfillment_postage_provider_events
WHERE event_kind = 'refund-status'
  AND subject_kind = 'shipment'
  AND (
    subject_id = '<controlledParcelShipmentId>'
    OR tracking_identifier = '<trackingIdentifier>'
    OR provider_object_reference = '<refundOrProviderObjectReference>'
  )
ORDER BY received_at DESC
LIMIT 25;
```

Attach the redacted EasyPost Event id and query output to the proof record fields that back `providerEventQueryReference`, `labelVoidRefundReference`, and the `refund-status` provider event id. Only buy and void another low-risk production label if the existing refund is confirmed never to emit the required EasyPost Event and Fulfillment approval is explicit.

The proof record must include concrete private evidence references for the EasyPost account, webhook destination, provider event query, parcel label purchase, label void/refund, tracking event, delivery exception, and Letter Mailpiece rehearsal. Do not use a single generic approval document as a substitute for these workflow-specific references.
