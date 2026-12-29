import type { ListResponse } from "@chase-sets/http/responses";
import type { CatalogAliasReviewCandidateSummary } from "../../alias-equivalence/api/alias-review-admin-contracts";
import type { CatalogAdminRollbackRetirementImpactSummaryReadModel } from "../api/admin-control-plane-read-model-contracts";
import type { CatalogPrimaryWorkbenchLifecycleOperation } from "../api/primary-workbench-admin-contracts";
import type {
  CatalogIntegrationControlPlaneOverview,
  CatalogMergeCandidateListItem,
  CatalogProviderProfileAuthoringModel,
  CatalogProviderProfileVersionReview,
  SourceObservationIntegrationScope,
  SourceObservationListItem,
  SourceObservationPromotionValidation,
} from "./contracts";
import type { CatalogSyncProviderParticipationPreview } from "../api/catalog-sync-scope-planner";
import type { CatalogPrimaryWorkbenchSourceOptionPageSnapshot } from "./primary-workbench-source-options";
import type { SourceObservationPromotionOutcomeRecord } from "../api/runtime";

export type CatalogPrimaryWorkbenchReadModelFailure =
  | "audit-evidence"
  | "control-plane-overview"
  | "integration-scopes"
  | "merge-candidate-review"
  | "provider-profiles"
  | "source-observation-review";

export type CatalogPrimaryWorkbenchInput = Readonly<{
  requestUrl: string | URL;
  scopes: ListResponse<SourceObservationIntegrationScope>;
  profileReviews: ListResponse<CatalogProviderProfileVersionReview>;
  profileAuthoringModel?: CatalogProviderProfileAuthoringModel | null;
  controlPlaneOverview: CatalogIntegrationControlPlaneOverview | null;
  readModelFailures?: readonly CatalogPrimaryWorkbenchReadModelFailure[];
  lifecycleImpacts?: Partial<
    Record<CatalogPrimaryWorkbenchLifecycleOperation, CatalogAdminRollbackRetirementImpactSummaryReadModel>
  > | null;
  catalogSyncPreview?: CatalogSyncProviderParticipationPreview | null;
  /** The preview's units a sync is refused for, because only a batch limits the credits they spend. */
  creditLimitUnitKeys?: readonly string[];
  sourceOptionPages?: readonly CatalogPrimaryWorkbenchSourceOptionPageSnapshot[] | null;
  reviewObservations?: ListResponse<SourceObservationListItem> | null;
  mergeCandidates?: ListResponse<CatalogMergeCandidateListItem> | null;
  auditAliases?: readonly CatalogAliasReviewCandidateSummary[];
  promotionOutcome?: SourceObservationPromotionOutcomeRecord | null;
  /** The read-only preview validation for the route's promotion preview token, when one is in play. */
  promotionValidation?: SourceObservationPromotionValidation | null;
  /** Recomputed current evidence only; never an original action receipt. */
  promotionPreviewFingerprint?: string | null;
  /** Coverage verdict computed from the daily API's own preview, never loader summaries. */
  promotionPreviewCommittable?: boolean;
  reviewPagination?: Readonly<{ limit: number; offset: number }>;
  canManageCatalog: boolean;
}>;
