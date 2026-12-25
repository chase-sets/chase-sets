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

A seller's page finishes each label purchase it starts, so a seller who closes it can leave one unfinished. The worker job `fulfillment.channel-label-purchase-reconciliation` follows those every five minutes, at most 50 a pass, the longest untouched first. It comes back to a purchase every five minutes in its first day and every six hours after that. A label the carrier sold is charged to the seller's wallet once and its purchase is closed. A purchase whose outcome is unknown is only asked about, on its one shipment: the job never buys, so a label the carrier never sold waits for the seller's Check. A label found there that the carrier has already refunded is not charged: its purchase closes as not bought and its hold goes back. While the carrier is still deciding a refund, nothing is charged and the purchase stays open, because a charge made then would only come back through a void the seller asks for; if the carrier refuses the refund, the label stands and is charged then. The seller's Check treats both the same way. A purchase already recorded as bought is charged from that record without asking the carrier again. A purchase that closes without a charge records why first, then returns its hold, then closes. If that stops part-way, for example because the wallet does not answer, the order can get no other label meanwhile, and the job finishes closing it, trying every five minutes however old it is. Each pass logs `Channel order label purchases followed up.` with its counts, and `A channel order label purchase needs attention.` at warning level, with the purchase's operation, seller and order record, for each of these:

- `error`, `confirmation-unreadable`, `label-not-recorded` or `carrier-not-askable`: the pass could not finish it. An `error` is tried again on a later pass; the others need someone to look at the purchase.
- `outcome-unknown`: the carrier still shows no label a day after the purchase started. It is named each time it is asked about from then on.
- `refund-undecided`: the carrier has a label for the purchase and has not decided a refund of it a day after the purchase started. Nothing is charged meanwhile. It is named each time it is asked about from then on. Nobody can ask for that refund through Chase Sets before the label is charged, so find out who asked EasyPost for it.
- `label-refunded`: the carrier had already refunded the label, so it was not charged. Its hold has gone back and its purchase is closed as not bought. The seller can buy a new label for the order.
- `close-unfinished`: the purchase is closing without a charge, because its label was refunded or was never bought, but this pass did not see it close. Its hold may not have gone back yet. A later pass finishes it, or the seller's own page does. If it keeps being named, check that the seller's wallet can be written to.
- `charged-after-hold-ended`: the label was charged after its day-long wallet hold had ended and its money had gone back. The charge is made anyway, as it is when the seller finishes the purchase themselves, and can take the wallet below zero. It is logged by every pass that charges the label or finds it charged that way before the purchase closes, so a pass that stopped right after charging does not hide it, and it can appear more than once for one purchase. A purchase the seller's own request closes is not logged.

A seller can buy one more label for a TCGplayer or eBay order that already has one: a replacement, or on TCGplayer a label for a second box. It is a purchase of its own in `fulfillment_postage_label_operations`, with a label target that ends in `:another:` and a digest of the labels the order had, and the job above follows it as it follows a first label: it charges what the carrier sold once, closes a purchase that bought nothing, and never buys. From the moment a replacement's purchase is recorded until it closes without buying or its label is voided, the label it replaces cannot be marked shipped. After a rollback to a release that cannot read such a purchase's confirmation, each pass names it `confirmation-unreadable` and leaves it open. The release that reads it finishes it, so do not close it by hand.

Rebuy after void must use the original Fulfillment shipment `shipping_plan_snapshot`; do not re-evaluate the active Ordering postage policy for the shipment. If the original snapshot required parcel, signature, or insurance, the rebuy path must continue enforcing those requirements even after operators activate a newer Admin postage policy.

EasyPost can complete USPS refunds asynchronously after the void request. EasyPost's [shipping refund](https://docs.easypost.com/docs/shipments/shipping-refund) and [event](https://docs.easypost.com/docs/events) docs describe USPS refund processing as delayed and `refund.successful` as the Event created when a non-instantaneous refund completes. Fulfillment launch proof therefore needs both the synchronous void result and the later EasyPost refund lifecycle callback. The EasyPost adapter normalizes `refund.*` webhook events, including `refund.successful`, into `refund-status` rows in `fulfillment_postage_provider_events`; the launch gate is not satisfied by `label_refund_status` alone.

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
5. A purchase the provider refused before buying, such as a bad address or a service without a rate, closes as `failed-safe` with `refused-before-buying`, and the shipment shows the provider's reason. The seller corrects it and buys again. A purchase whose answer never came stays `ambiguous` while the reconciliation job looks for its label. It closes with `provider-not-purchased` when there is none after 30 minutes. When it finds a label but the shipment was cancelled or already has another one, the purchase closes with `label-voided` and an `orphan-label-void` operation asks the provider for the refund. That operation ends as `effect-applied`, or as `failed-safe` with `provider-refund-rejected` when the provider refuses, and the seller's shipment page says which. The label was never attached, so the seller was not charged and the platform bears a refused refund. One that stays `reserved` or `ambiguous` is settled on a later pass, which reads how the refund stands before asking for it. A label bought with another provider account or mode than the configured one waits 48 hours for that account to come back, so a deploy, a rollback or a wrong setting closes nothing. Then it closes with `postage-account-changed`: check in the console of the account that bought it whether the refund was requested, and request it if not. It closes with `label-in-use` when the shipment uses the label after all, and nothing is refunded.
6. If the operation failed with another provider error, use the provider-neutral shipment id, label id, tracking identifier, provider event id, and redacted provider status fields to investigate in the provider console.
7. Do not expose `request_json` address contents or `payload_json` provider payloads in tickets, logs, launch evidence, or GitHub issues. Redact provider account internals and private address data.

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

Production cannot buy, void or look up labels yet. Its chart override keeps `EASYPOST_API_BASE_URL=https://api.easypost.com`, where EasyPost answers `404`; staging and previews use `https://api.easypost.com/v2`. The approval variable is a launch gate and does not stop a purchase at runtime, and production has a live key. Once the address is right, a member who can buy labels and the return-label worker for resolved support cases can both spend money. Remove `EASYPOST_API_BASE_URL` from `productionEnvOverrides` in `infrastructure/helm/platform/runtime-values.json` only after live postage, starting with the rehearsal below, is approved. Before that release, check production for postage operations still waiting, because the worker buys the ones that never reached EasyPost.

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
