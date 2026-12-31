import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  readGapSafeEventStoreHead,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { createProviderConnectionsRuntime } from "../../features/provider-connections/api/runtime";
import type { ProviderConnectionsCrossContextPort } from "../../features/provider-connections/api/contracts";
import type { NotificationOutbox } from "@chase-sets/outbound-messaging";
import { createPostgresNotificationOutbox } from "@chase-sets/notification-outbox";
import { createPolicyRuntime, type PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type { PolicyDefinition } from "@chase-sets/platform-policy/define-policy";
import type { JsonValue } from "@chase-sets/primitives/json";
import { createPlatformFeedbackRuntime } from "../../features/platform-feedback/api/runtime";
import { createPublicDocReviewRuntime } from "../../features/public-doc-reviews/api/runtime";
import { createCommercialTermsAttentionRuntime } from "../../features/commercial-terms-attention/api/runtime";
import { createDashboardQueryService } from "../../features/insights-dashboards/read-model/queries";
import { createOpsDashboardRuntime } from "../../features/insights-dashboards/api/ops-runtime";
import type { OpsMarketAnalyticsCrossContextPort } from "../../features/insights-dashboards/api/ops-contracts";
import { createOfferEconomicsRuntime } from "../../features/offer-economics/api/offer-economics-runtime";
import type { OfferEconomicsCrossContextPort } from "../../features/offer-economics/api/offer-economics-contracts";
import type { PayoutReviewHoldCrossContextPort } from "../../features/risk-alerts/api/cross-context";
import { rateLimitPolicy } from "../../features/rate-limit-policy/domain/rate-limit-policy";
import { sellerComplianceCohortPolicy } from "../../features/seller-compliance-cohorts/domain/seller-compliance-cohort-policy";
import { createCohortEvaluationRuntime } from "../../features/seller-compliance-cohorts/api/cohort-evaluation-runtime";
import { createPolicyHistoryReader } from "@chase-sets/platform-policy/policy-history-reader";
import { createReportedContentRuntime } from "../../features/reported-content/api/runtime";
import { createRiskAlertRuntime } from "../../features/risk-alerts/api/runtime";
import { riskAlertThresholdPolicy } from "../../features/risk-alerts/domain/risk-alert-threshold-policy";
import { supportDeadlinePolicy } from "../../features/support-requests/domain/support-deadline-policy";
import { platformRemedyPolicy } from "../../features/support-requests/domain/platform-remedy-policy";
import { createSupportRequestRuntime } from "../../features/support-requests/api/runtime";
import { createLegacyReferenceReconstruction } from "../../features/support-requests/api/legacy-reference-reconstruction";
import type { SupportEvidenceAttachmentStorage } from "../../features/support-requests/api/attachments";
import type { SupportEvidenceCanonicalizationQueue } from "../../features/support-requests/api/evidence-canonicalization";
import type { SupportEvidenceCleanupCapability } from "../../features/support-requests/api/attachment-cleanup";
import type { PolicyConsoleCrossContextPort, PolicyConsoleEntry } from "../../features/policy-console/api/contracts";
import { createSupportReferenceLookupRuntime } from "../../features/support-reference-lookup/api/runtime";
import type {
  SupportReferenceLookupCrossContextPort,
  SupportReferenceLookupSource,
} from "../../features/support-reference-lookup/api/contracts";
import {
  getSupportRequestByDisplayReference,
  getSupportRequestById,
} from "../../features/support-requests/read-model/queries";
import { createAccountAppealRuntime, type AccountAppealRuntime } from "../../features/account-appeals/api/runtime";
import type { ProjectionOperationsSnapshot } from "../../features/projection-operations/read-model/contracts";
import type { WakeStoreStatus } from "../../features/projection-operations/read-model/wake-status-contracts";
import { buildAccountAppealProjectionHandlerSet } from "../../features/account-appeals/read-model/projection";
import type { PaymentFraudSignalInput } from "../../features/operations-attention-queue/read-model/sources";
import { publishOperationsAttentionChanges, SUPPORT_REQUEST_QUEUE_PROJECTION } from "./operations-attention-realtime";

export type OperationsAttentionRuntimeReads = Readonly<{
  loadBlockedProjections: () => Promise<ProjectionOperationsSnapshot["blockedProjections"]>;
  loadWakeStatus: () => Promise<{ generatedAt: string; wakeStore: WakeStoreStatus } | null>;
}>;

export type ListOrdersPastPaymentDeadline = (params: Readonly<{ deadlineBefore: string; limit: number }>) => Promise<
  Readonly<{
    items: readonly Readonly<{ order_id: string; display_reference: string; payment_deadline_at: string }>[];
    total: number | "unknown";
  }>
>;

export type ListOrdersHeldAfterLostDispute = (params: Readonly<{ lostBefore: string; limit: number }>) => Promise<
  Readonly<{
    items: readonly Readonly<{ order_id: string; display_reference: string; dispute_lost_at: string }>[];
    total: number | "unknown";
  }>
>;

export type ListPaymentFraudSignals = (
  params: Readonly<{ receivedAfter: string; openReviewAfter: string; perKind: number }>,
) => Promise<Readonly<{ items: readonly PaymentFraudSignalInput[]; complete: boolean }>>;

export type PlatformOperationsHostPorts = Readonly<{
  providerConnectionsCrossContext?: ProviderConnectionsCrossContextPort;
  notificationOutbox?: NotificationOutbox;
  supportEvidenceAttachmentStorage?: SupportEvidenceAttachmentStorage;
  supportEvidenceCanonicalizer?: SupportEvidenceCanonicalizationQueue;
  /**
   * The platform-worker's Support Evidence Cleanup Binding capability. Only a
   * valid, active, instance-scoped binding supplies `available`; every other
   * host (and an omitted port) is `not-mounted`, so no cleanup runner exists.
   */
  supportEvidenceCleanup?: SupportEvidenceCleanupCapability;
  /**
   * Cross-context policy sources for the platform policy console: Settlement
   * and Commercial Terms' declared policies, assembled once in the
   * `platform-api` composition root so this context never imports those
   * contexts' domain code directly (see `allowedContextDependencies` in
   * `context.json`).
   */
  policyConsoleCrossContext?: PolicyConsoleCrossContextPort;
  /**
   * Cross-context sources for the unified support-reference lookup:
   * Ordering, Fulfillment, Settlement, and Checkout's own reference lookups,
   * assembled once in the `platform-api` composition root so this context
   * never imports those contexts' domain code directly.
   */
  supportReferenceLookupCrossContext?: SupportReferenceLookupCrossContextPort;
  /**
   * Pricing's platform-wide GMV/liquidity reads for the ops dashboard,
   * assembled once in the `platform-api` composition root from
   * pricing's own exported query functions bound to pricing's pool -- this
   * context never queries `pricing_market_trades` or the rollup tables
   * directly (see `allowedContextDependencies` in `context.json`).
   */
  opsMarketAnalyticsCrossContext?: OpsMarketAnalyticsCrossContextPort;
  /** Offer Economics assembles this port only when the host supplies all four producer reads. */
  offerEconomicsCrossContext?: OfferEconomicsCrossContextPort;
  payoutReviewHoldCrossContext?: PayoutReviewHoldCrossContextPort;
  /** Host-runtime projection and wake reads for the operations attention API. */
  operationsAttentionRuntimeReads?: OperationsAttentionRuntimeReads;
  /** Ordering's read of unpaid orders held past their payment deadline, for the operations attention API. */
  listOrdersPastPaymentDeadline?: ListOrdersPastPaymentDeadline;
  /** Ordering's read of unshipped orders whose payment was lost in a dispute, for the operations attention API. */
  listOrdersHeldAfterLostDispute?: ListOrdersHeldAfterLostDispute;
  /** Payments' read of its processor fraud signals, for the operations attention API. */
  listPaymentFraudSignals?: ListPaymentFraudSignals;
}>;

export type PlatformOperationsServices = Readonly<{
  providerConnections: ReturnType<typeof createProviderConnectionsRuntime>;
  db: PgTransactionalPool;
  insightsDashboards: ReturnType<typeof createDashboardQueryService>;
  opsDashboard: ReturnType<typeof createOpsDashboardRuntime>;
  offerEconomics: ReturnType<typeof createOfferEconomicsRuntime>;
  platformFeedback: ReturnType<typeof createPlatformFeedbackRuntime>;
  publicDocReviews: ReturnType<typeof createPublicDocReviewRuntime>;
  commercialTermsAttention: ReturnType<typeof createCommercialTermsAttentionRuntime>;
  reportedContent: ReturnType<typeof createReportedContentRuntime>;
  riskAlerts: ReturnType<typeof createRiskAlertRuntime>;
  supportRequests: ReturnType<typeof createSupportRequestRuntime>;
  supportEvidenceLegacy: ReturnType<typeof createLegacyReferenceReconstruction>;
  /** The shared platform-policy runtime, mounted for this context's `definePolicy` documents. */
  policies: PolicyRuntime;
  /** The platform policy console's full registry: this context's own policies plus any injected cross-context ones. */
  policyConsoleEntries: readonly PolicyConsoleEntry[];
  /** The unified support-reference lookup, routing to whichever cross-context sources were injected. */
  supportReferenceLookup: ReturnType<typeof createSupportReferenceLookupRuntime>;
  projectors: readonly ProjectionHandlerSet[];
  accountAppeals: AccountAppealRuntime;
  sellerComplianceCohorts: ReturnType<typeof createCohortEvaluationRuntime>;
  operationsAttentionRuntimeReads?: OperationsAttentionRuntimeReads;
  listOrdersPastPaymentDeadline?: ListOrdersPastPaymentDeadline;
  listOrdersHeldAfterLostDispute?: ListOrdersHeldAfterLostDispute;
  listPaymentFraudSignals?: ListPaymentFraudSignals;
}>;

export function createPlatformOperationsServices(
  pool: PgTransactionalPool,
  ports: PlatformOperationsHostPorts = {},
): PlatformOperationsServices {
  const eventStore = createPostgresEventStore({
    pool,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({
      sourceContextName: "platform-operations",
    }),
  });
  const checkpointStore = createPostgresProjectionStore({ db: pool });
  const db = pool as PgQueryable;
  const accountAppeals = createAccountAppealRuntime(db, eventStore);
  const platformFeedback = createPlatformFeedbackRuntime({
    eventStore,
    checkpointStore,
    db,
  });
  const publicDocReviews = createPublicDocReviewRuntime({ db, eventStore });
  const commercialTermsAttention = createCommercialTermsAttentionRuntime(db);
  const reportedContent = createReportedContentRuntime({ db, eventStore });
  const riskAlerts = createRiskAlertRuntime({
    db,
    eventStore,
    payoutReviewHoldCrossContext: ports.payoutReviewHoldCrossContext,
  });
  const notificationOutbox = ports.notificationOutbox ?? createPostgresNotificationOutbox({ db });
  const policies = createPolicyRuntime({ eventStore, db });
  const supportRequests = createSupportRequestRuntime({
    eventStore,
    checkpointStore,
    db,
    notificationOutbox,
    policies,
    attachmentStorage: ports.supportEvidenceAttachmentStorage,
    attachmentCanonicalizer: ports.supportEvidenceCanonicalizer,
    attachmentCleanup: ports.supportEvidenceCleanup,
  });

  const ownPolicyDefinitions = [
    rateLimitPolicy,
    supportDeadlinePolicy,
    platformRemedyPolicy,
    sellerComplianceCohortPolicy,
    riskAlertThresholdPolicy,
  ] as unknown as readonly PolicyDefinition<JsonValue>[];
  const policyConsoleEntries: readonly PolicyConsoleEntry[] = [
    ...ownPolicyDefinitions.map(
      (definition): PolicyConsoleEntry => ({
        policyKey: definition.policyKey,
        contextName: "platform-operations",
        db,
        definition,
        write: policies,
      }),
    ),
    ...(ports.policyConsoleCrossContext?.sources ?? []).flatMap((source) =>
      source.definitions.map(
        (definition): PolicyConsoleEntry => ({
          policyKey: definition.policyKey,
          contextName: source.contextName,
          db: source.db,
          definition,
          write: source.write,
        }),
      ),
    ),
  ];

  const ownSupportReferenceLookup: SupportReferenceLookupSource = {
    contextName: "platform-operations",
    lookupByReference: async (reference) => {
      const row = await getSupportRequestByDisplayReference(db, reference);
      return row
        ? {
            contextName: "platform-operations",
            entityType: "support-case",
            displayReference: row.display_reference || null,
            status: row.status,
            summary: `Support case ${row.display_reference || row.support_request_id}`,
            adminHref: `/support/requests/${encodeURIComponent(row.support_request_id)}`,
          }
        : null;
    },
    lookupById: async (id) => {
      const row = await getSupportRequestById(db, id);
      return row
        ? {
            contextName: "platform-operations",
            entityType: "support-case",
            displayReference: row.display_reference || null,
            status: row.status,
            summary: `Support case ${row.display_reference || row.support_request_id}`,
            adminHref: `/support/requests/${encodeURIComponent(row.support_request_id)}`,
          }
        : null;
    },
  };
  const supportReferenceLookup = createSupportReferenceLookupRuntime({
    sources: [ownSupportReferenceLookup, ...(ports.supportReferenceLookupCrossContext?.sources ?? [])],
  });

  return {
    db: pool,
    providerConnections: createProviderConnectionsRuntime(ports.providerConnectionsCrossContext),
    insightsDashboards: createDashboardQueryService(new Map()),
    opsDashboard: createOpsDashboardRuntime({ db, crossContext: ports.opsMarketAnalyticsCrossContext }),
    offerEconomics: createOfferEconomicsRuntime({ crossContext: ports.offerEconomicsCrossContext }),
    platformFeedback,
    publicDocReviews,
    commercialTermsAttention,
    reportedContent,
    riskAlerts,
    supportRequests,
    supportEvidenceLegacy: createLegacyReferenceReconstruction({
      eventStore,
      readHorizon: () => readGapSafeEventStoreHead(pool),
    }),
    policies,
    policyConsoleEntries,
    supportReferenceLookup,
    projectors: [
      ...publishOperationsAttentionChanges(platformFeedback.projectors, db, "platform-feedback-unreviewed"),
      ...publishOperationsAttentionChanges(
        supportRequests.projectors,
        db,
        "support-request-deadline",
        (set) => set.projectionName === SUPPORT_REQUEST_QUEUE_PROJECTION,
      ),
      ...policies.projectors,
      buildAccountAppealProjectionHandlerSet(db),
    ],
    accountAppeals,
    sellerComplianceCohorts: createCohortEvaluationRuntime({
      pool,
      historyReader: createPolicyHistoryReader({ pool, eventStore }),
    }),
    operationsAttentionRuntimeReads: ports.operationsAttentionRuntimeReads,
    listOrdersPastPaymentDeadline: ports.listOrdersPastPaymentDeadline,
    listOrdersHeldAfterLostDispute: ports.listOrdersHeldAfterLostDispute,
    listPaymentFraudSignals: ports.listPaymentFraudSignals,
  };
}
