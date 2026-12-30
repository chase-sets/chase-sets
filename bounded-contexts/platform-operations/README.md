# Platform Operations

## Purpose

Platform Operations owns internal operator workflows for cross-context platform runtime health.

## Owns

- Projection operation console journeys (`features/projection-operations`)
- Platform operation UI language
- Platform operation admin route modules
- Platform operation API clients
- Platform operation workflow tests
- Cross-context analytical KPI dashboard-read-model contracts and dashboard query language (`features/insights-dashboards`)
- Platform feedback submission, prompt dismissal, review queue status, reporting read models, and internal admin review surfaces (`features/platform-feedback`)
- Public Help Article policy-revision review queue, visible aging, and confirmation workflow inside Policy Console (`features/public-doc-reviews`)
- Reported content moderation queue read models and internal Trust & Safety surfaces (`features/reported-content`)
- Risk alert operator queue read models and internal Trust & Safety surfaces for account velocity signals (`features/risk-alerts`)
- Structured marketplace support requests, support flows, evidence, and resolutions (`features/support-requests`)

## Does Not Own

- Projection handlers, read models, or projection group declarations owned by business contexts
- Projection replay, retry, rebuild, lease, or fencing semantics
- Source-context event facts
- Bounded-context business repair policy
- Deployable runtime composition
- Business-context decisions about whether a released capability should exist
- Transactional decisions, order lifecycle invariants, or payment authorizations behind analytical reporting
- Account reviews, reputation summaries, or support tickets behind platform feedback

## Ubiquitous Language

Platform Operations terminology is defined in [GLOSSARY.md](./GLOSSARY.md).

## Core Aggregates and Process Managers

- Platform Feedback
- Support Request, driven by the `support-requests` flow catalog

## Incoming Dependencies

- Marketplace for report, listing, and review facts that feed the reported-content moderation queue and insights dashboards.
- Identity for account-creation facts that feed insights dashboards and risk alerts, and for Account Profile Report facts that feed the reported-content moderation queue.
- Payments for payment and dispute facts that feed insights dashboards and risk alerts.
- Ordering for order lifecycle facts that feed insights dashboards and guide support-request flows.
- Fulfillment for shipment lifecycle facts that feed insights dashboards and guide support-request flows.
- Commercial Terms for shared `platform-policy.document.revised` facts that reopen reviews for articles citing those policies. The source is optional and consumed only when Commercial Terms is mounted.
- Commercial Terms for shared policy-document created and revised facts that surface upcoming schedules and expiring account overrides in the operations attention queue. The source is optional and consumed only when Commercial Terms is mounted.
- The generated `@chase-sets/public-docs` citation contract published from Public Presence frontmatter; Platform Operations never imports Public Presence behavior.

## Outgoing Integration Events

- `support.support-request.opened`
- `support.support-request.escalated`
- `support.support-request.resolved`
- `support.support-request.closed`
- `support.support-request.cancelled`
- `platform-operations.public-doc-article-review.confirmed`

Marketplace, Ordering, Payments, and Settlement subscribe to these `support.*` facts. Fulfillment also consumes `support.support-request.affected-line-items-recorded` with the opened case and authorized remedy facts so a reverse shipment can prove its case, order, shipment, and affected-line linkage. Other `support.*` streams (`.evidence-submitted`, `.offer-accepted`, `.offer-declined`, `.response-recorded`) and the `platform-operations.reported-content.action-recorded` / `platform-operations.risk-alert.action-recorded` facts stay internal to Platform Operations today; only its own projections subscribe to them.

## Invariants

1. Platform feedback is immutable after submission; only admin review status (new/reviewed/archived) and operator notes may change afterward, and archived feedback cannot be reviewed again.
2. A support request can be opened only by a requester role its flow definition allows, and must include the order total at open time.
3. A return refund resolution requires completed return checklist evidence; a high-value return refund requires support-role review rather than buyer/seller self-resolution.
4. An offer or adjudication refund amount must be greater than zero and cannot exceed the selected affected line totals; an older case without the additive source fact retains the stamped order-total fallback.

## Tests

Run `pnpm --filter @chase-sets/platform-operations run test:watch` for the sub-second watch-mode inner loop. Run `pnpm --filter @chase-sets/platform-operations run test` before opening a PR.

## Platform Feedback

Platform Operations hosts the former Experience bounded context as the `platform-feedback` slice. Platform feedback is internal-only product signal: a user submission is immutable after it is sent, admin lifecycle state is limited to new/reviewed/archived, and follow-up consent records permission to use existing contact methods only. The feedback API stays mounted at `/api/experience`.

## Support Requests

Platform Operations hosts the former Support bounded context as the `support-requests` slice. Support requests keep order workflows inside guided, auditable steps so common issues can be resolved without direct account-to-account negotiation. The `support-requests` slice uses a flow catalog for issue-specific requirements; new support flows should add a catalog entry and tests before changing aggregate lifecycle behavior. The support API stays mounted at `/api/marketplace`, and durable `support.*` event streams keep their names.

An order has at most one open case. The stream `support.order-open-case-<orderId>` names the case opened last, and a new case and its claim there are stored together, so two opens at once cannot both succeed. Whether that case is still open is read from its own stream, not from the pages. The automatic case for a sale the seller cannot fulfill is opened and decided in one go and does not take part.

Support consumes Ordering's published line totals and Payments' payment currency through the local affected-line amount source projection. That contract gives offers and adjudications a canonical line-level cap; Payments and Settlement remain the owners of refund accounting and ledger effects.

Support is the source of the factual responsibility recorded when a request resolves. Every terminal resolution records the remedy independently from `seller`, `buyer`, `carrier`, `platform`, `shared`, or `undetermined` responsibility, together with a structured evidence basis and a flow-specific reason code. Accepted offers and automated decisions publish the same fact shape as operator findings; automated decisions also name the policy rule that established the result. A refund never implies seller responsibility, and legacy resolution events replay as explicitly `undetermined` with a legacy evidence basis.

A case's buyer and seller read a view of it made for them (`features/support-requests/read-model/party-request.ts`), in the marketplace API and over MCP. The remedy reaches them as `customerRemedyStatus`, projected for their side. Support notes, remedy approval and recovery, closure checks and operator accounts are for operators, who read the whole case. A new column stays with operators until that file names it.

When a return the refund waits for ends without the item (its label failed, it expired, or it was cancelled), the case reads carry `returnEnding` (`features/support-requests/domain/return-ending.ts`): why it ended and the buyer's one next step. That is to wait for a refund support is reviewing, follow a newer request for the order, report the problem again while its flow still allows it, or ask support about the refund. Operators also read what support can do. API, MCP and pages use this one answer. Nothing notifies the buyer or support when a return ends.

Support does not assign rating weights, review eligibility, or public reputation labels. Marketplace owns those consequences and decides which privacy-safe interpretation, if any, may be shown to customers. Evidence contents and internal notes remain Support-private; the published resolution fact carries only stable codes and audit references needed by authorized consumers.

Cross-context outcomes stay with the context that owns the consequence:

- Payments listens for refund-producing support resolutions and issues order-scoped refunds.
- Settlement listens for open support requests and keeps seller proceeds on hold so payouts cannot include disputed order funds.
- Marketplace removes review eligibility while an order is under support review and restores it only when the outcome does not change the transaction.
- Ordering and Fulfillment remain the source of truth for order and shipment state that support uses to guide available flows.

Buyer cancellation after Fulfillment records package preparation uses the `buyer-cancel-request` flow. Before package preparation, Ordering owns self-service purchase cancellation and support must not create a parallel workflow. Refund-style outcomes keep settlement funds held until the money movement and seller-ledger reconciliation have completed.

Support operations readiness lives in [Support operations readiness](docs/support-operations-readiness.md).

### Platform-Covered Resolutions

For platform-covered resolutions (epic #5210), Support owns adjudication, the buyer
remedy, the coverage-authorization request, and the case-level remedy execution
lifecycle and closure policy. It owns `remedyId` and `supportRequestId`. Settlement owns
financial truth: liability allocation authority, protection-reserve consumption, and
`coverageId`. The ownership, stable ids, and versioned contracts are ratified in
[ADR 0022: Platform-Covered Resolution Ownership and Contracts](../../docs/adr/0022-platform-covered-resolution-contracts.md).

- **Publishes** — `support.support-request.remedy-authorized.v1`,
  `support.support-request.platform-coverage-requested.v1`,
  `support.support-request.refund-released.v1`,
  `support.support-request.remedy-completed.v1`.
- **Consumes** — `settlement.protection-coverage.reserved.v1`,
  `settlement.protection-coverage.rejected.v1`,
  `settlement.protection-coverage.settled.v1` (and, for return-gated triggers, the
  Fulfillment reverse-shipment intake facts from #5211).

Support never infers seller liability from a refund; the allocation and its closed
`fundingKind` travel on the facts. A case cannot auto-close until
`remedy-completed.v1`. Contract types and validators live in
`@chase-sets/event-core/platform-coverage-facts` and
`@chase-sets/primitives/platform-coverage`.

The remedy execution child is append-only. Authorization derives the required effects from the ratified allocation,
return directive, and refund trigger. The slice owns an exact-contract reaction adapter for Settlement coverage facts;
its manifest activation remains with the #5214 producer lane because the structure guard requires the source context to
publish its ubiquitous-language term at the same time. Physical and provider effects enter through the same slice-owned
correlated-fact command boundary until their owning contexts publish the contracts tracked by #5215 and
#5224/#5229/#5230. Duplicate idempotency keys are no-ops, and facts received before authorization are retained and
reconciled when the matching `remedyId` is authorized.

Payments makes one refund for a case. While a case of a return has a remedy, or a proposal someone can still approve,
the refund goes with the remedy: neither the inspection window nor support can release the return's own refund. A
proposal sent back for correction, rejected by the reservation or past its reservation expiry cannot be approved any
more, so it no longer holds the return refund back; after an expiry, support releases it by hand. Once the return refund
is released, no remedy can be proposed or approved for the case. A full or partial refund goes to Payments with the
decision, so those decisions take no remedy at all.

The support deadline sweep and the evidence cleanup serve one page of each list in a pass. After a full page they keep the
place in `support_sweep_positions` and go on from there, then start from the oldest again. A case that cannot move, or
meets an error, holds up no other; the pass logs the ids of those with an error. Deleting a row only makes the next pass
start from the oldest.

Legacy replay has one explicit compatibility default: a historical `support.support-request.resolved` event with no
subsequent `remedy-authorized.v1` has `remedy = null` and retains its stamped adjudication-era auto-close deadline. This
preserves existing seller-funded/no-return behavior without inventing financial facts during replay. The moment a new
remedy is authorized, that legacy deadline is cancelled; a replacement seven-day close deadline is projected only from
`remedy-completed.v1`.

The `platform-operations.platform-remedies` policy owns eligible reasons, capability amount/percentage limits,
split-funding rules, return thresholds, refund triggers, approval/dual-control thresholds, reservation expiry, and
exception/escalation reasons. Operators first append a proposal and request Settlement reservation. Support appends
authorization only after the reservation and required distinct approvals exist. Retry, non-financial waiver, and
correction requests preserve the original correlated intent and append human audit entries; owning-context facts remain
visibly system/service actions.

## Boundary Notes

Platform Operations gives staff a coherent way to inspect and act on platform runtime signals. Shared infrastructure still owns generic projection runtime behavior, while each bounded context owns the projections and read models it declares.

Software delivery is not modeled by this application. Release health, release locks, emergency releases, post-deploy production verification, feature rollout, and kill-switch behavior live in CI (`.github/workflows`), `scripts/`, and `infrastructure/`. See [Release Process Evolution](../../docs/runbooks/release-process-evolution.md). Platform Operations does not host release dashboards, release controls, or rollout-policy surfaces.

Deployables compose Platform Operations routes. They should not own page behavior, view models, workflow state, or route tests.
