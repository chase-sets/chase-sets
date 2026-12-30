import { eventCorePostgresSchemaSql } from "@chase-sets/event-core-postgres";
import { notificationOutboxSchemaSql } from "@chase-sets/notification-outbox";
import { platformPolicySchemaSql } from "@chase-sets/platform-policy/schema";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { platformFeedbackSchemaSql } from "../../features/platform-feedback/read-model/schema";
import { publicDocReviewSchemaSql } from "../../features/public-doc-reviews/read-model/schema";
import { commercialTermsEffectiveDateAttentionSchemaSql } from "../../features/commercial-terms-attention/read-model/schema";
import { platformOperationsOpsDashboardSchemaSql } from "../../features/insights-dashboards/read-model/ops-schema";
import { reportedContentSchemaSql } from "../../features/reported-content/read-model/schema";
import { riskAlertsSchemaSql } from "../../features/risk-alerts/read-model/schema";
import { sellerComplianceSalesSchemaSql } from "../../features/seller-compliance-sales/read-model/schema";
import { sellerComplianceCohortSchemaSql } from "../../features/seller-compliance-cohorts/read-model/cohort-schema";
import { sellerComplianceRuntimeSchemaSql } from "../../features/seller-compliance-cohorts/read-model/runtime-schema";
import { supportPaymentDisputeSourceSchemaSql } from "../../features/support-requests/integrations/source/payment-dispute-source-projection";
import { supportSourceProjectionSchemaSql } from "../../features/support-requests/integrations/source/source-schema";
import { supportRequestSchemaSql } from "../../features/support-requests/read-model/schema";
import { supportEvidenceCleanupLocatorSchemaSql } from "../../features/support-requests/read-model/cleanup-locator-schema";
import { accountAppealSchemaSql } from "../../features/account-appeals/read-model/schema";

export const platformOperationsSchemaSql = [
  eventCorePostgresSchemaSql,
  notificationOutboxSchemaSql,
  realtimeOutboxSchemaSql,
  platformFeedbackSchemaSql,
  commercialTermsEffectiveDateAttentionSchemaSql,
  publicDocReviewSchemaSql,
  platformOperationsOpsDashboardSchemaSql,
  reportedContentSchemaSql,
  riskAlertsSchemaSql,
  sellerComplianceSalesSchemaSql,
  sellerComplianceCohortSchemaSql,
  sellerComplianceRuntimeSchemaSql,
  supportSourceProjectionSchemaSql,
  supportPaymentDisputeSourceSchemaSql,
  supportRequestSchemaSql,
  supportEvidenceCleanupLocatorSchemaSql,
  accountAppealSchemaSql,
  // Adopts the shared platform-policy machinery (see infrastructure/platform-policy)
  // for the platform-wide rate-limit policy (../../features/rate-limit-policy/domain/rate-limit-policy.ts)
  // and the support-flow deadline policy (../../features/support-requests/domain/support-deadline-policy.ts).
  platformPolicySchemaSql,
].join("\n\n");
