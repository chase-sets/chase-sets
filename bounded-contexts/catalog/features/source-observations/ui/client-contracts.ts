import type {
  CatalogBulkActionProgress,
  CatalogBulkActionProgressOptions,
} from "../../../support/shell-support/api/authoring-client-transport";

/**
 * The review page a promotion is previewed from and confirmed on. The Catalog
 * API binds it into the preview token, so a preview and its execution must
 * name the same page.
 */
export type CatalogPromotionConfirmation = Readonly<{
  unitKey: string | null;
  importScope: string | null;
  profileVersion: string | null;
  scope: unknown;
}>;

/** Promotion execution options: the explicit draft choice defaults to false. */
export type CatalogPromotionActionOptions = CatalogBulkActionProgressOptions &
  Readonly<{
    promoteAsDraft?: boolean;
    /** The `previewToken` of the preview this promotion confirms; the API refuses a missing or stale one. */
    previewToken?: string | null;
    /** The page that preview was taken on. */
    confirmation?: CatalogPromotionConfirmation | null;
  }>;

/** Promotion preview options: draft choice, the bounded validation page cursor, and the page. */
export type CatalogPromotionPreviewOptions = Readonly<{
  promoteAsDraft?: boolean;
  validationAfter?: string | null;
  confirmation?: CatalogPromotionConfirmation | null;
}>;

export type CatalogBulkReviewJob<T = unknown> = Readonly<{
  jobId: string;
  action: "promote" | "reject" | "defer" | "reapply";
  selectionMode: "ids" | "filter";
  observationIds: readonly string[];
  scope: Readonly<Record<string, string | undefined>>;
  reason: string | null;
  profileSnapshot: CatalogIntegrationJob["profileSnapshot"];
  reapplyProfileMode: "original-source-profile" | "current-active-profile" | null;
  status: "queued" | "running" | "completed" | "failed";
  progress: CatalogBulkActionProgress;
  result: T | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}>;

export type CatalogIntegrationJob<T = unknown> = Readonly<{
  jobId: string;
  action: "import" | "reapply";
  scope: Readonly<Record<string, string | undefined>>;
  profileSnapshot: Readonly<{
    providerKey: string;
    profileKey: string;
    profileVersion: string;
    lifecycle: string;
    connectorKind: string;
    connectorSourceVersion: string | null;
    sourceMappingFingerprint: string;
  }> | null;
  reapplyProfileMode: "original-source-profile" | "current-active-profile" | null;
  status: "queued" | "running" | "completed" | "failed";
  operatorStatus: "queued" | "running" | "stale" | "retried" | "partial" | "failed" | "cancelled" | "completed";
  consistency: Readonly<{
    duplicateSubmissionPolicy: "reuse-active-job";
    profileSnapshotPolicy: "snapshotted-at-enqueue";
    retryResumePolicy: "skip-completed-outcomes";
    partialFailurePolicy: "mixed-outcomes";
    workUnitClaimPolicy: "leased-job-turns" | "leased-work-units";
  }>;
  progress: CatalogBulkActionProgress;
  result: T | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}>;
