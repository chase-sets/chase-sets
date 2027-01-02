import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ProviderSendWindowReadout } from "./providers/provider-send-runtime";
import type { PreparedProductAssetSource } from "./seeding/product-asset-normalization";
import type { ProductContentsEvidenceLabelRows } from "./admin/source-observation-evidence-read";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { type DurableJobRecord, type DurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import {
  type DurableJobWorkUnitStore,
  type DurableJobWorkUnitSummary,
} from "@chase-sets/platform-runtime/durable-job-work-units";
import { type JsonValue } from "@chase-sets/primitives/json";
import type { SourceObservationPromotionConfirmation } from "./promotion/promotion-preview-token";
import type { CatalogMergeCandidateFailureDiagnosticCode } from "./promotion/catalog-merge-candidate-promotion-diagnostics";
import type { CatalogPromotionDisplayIdentityFailureEvidence } from "./promotion/promotion-display-identity";
import type { CatalogItemId, ReferenceRecordId } from "../../../ids";
import { type CatalogScopeSyncUnitState } from "../../scope-sync-state/domain/state";
import {
  type SourceObservationCommand,
  type SourceObservationEvent,
  type SourceObservationState,
} from "../domain/domain";
import {
  type CatalogMergeCandidateAppliedMode,
  type CatalogMergeCandidateConflictResolution,
  type CatalogMergeCandidateReviewSnapshot,
  type CatalogMergeCandidateState,
} from "../domain/catalog-merge-candidate";
import {
  getSourceObservationDetail,
  listCatalogMergeCandidates,
  listSourceObservations,
  type SourceObservationFilterScope,
  type SourceObservationIntegrationScopeRow,
  type SourceObservationPromotionPreview,
  type SourceObservationReapplyPreview,
} from "../read-model/queries";
import type { ProfileLifecycleBlockingJobs } from "../read-model/profile-lifecycle-blocking-jobs";
import {
  type CatalogMergeCandidateMatchExclusion,
  type CatalogMergeCandidateMatchResult,
} from "./promotion/catalog-merge-candidate-matcher";
import {
  type CatalogMergeCandidatePromotionCommandPlanResult,
  type CatalogMergeCandidatePromotionCandidate,
  type CatalogMergeCandidatePromotionCatalogMapping,
  type CatalogMergeCandidatePromotionAssetPlan,
} from "./promotion/catalog-merge-candidate-promotion-planner";
import {
  type TcgdexExpansionOption,
  type TcgdexSetFacts,
  type TcgdexLanguageOption,
  type TcgdexSeriesOption,
} from "./providers/tcgdex-client";
import type { CatalogAliasCandidate } from "../../alias-equivalence/domain/alias";
import type { CatalogMergeCandidateEditRequest } from "./promotion/catalog-merge-candidate-edit";
import { type PromotionAliasServices } from "./promotion/provider-promotion-alias-writer";
import {
  getActiveCatalogProviderIntegrationProfileVersion,
  listCatalogProviderIntegrationProfileVersions,
  type CatalogProviderIntegrationProfileVersionRecord,
  type CatalogProviderProfileVersionSelector,
} from "./provider-integration-profiles";
import type { CatalogProviderIntegrationProfileVersionStore } from "./providers/provider-integration-profile-store";
import {
  type CatalogProviderCredentialRequirement,
  type CatalogProviderCredentialReadinessState,
} from "./governance/catalog-integration-credential-readiness";
import {
  type CatalogIntegrationRolloutControlPolicy,
  type CatalogIntegrationRolloutControlSnapshot,
} from "./governance/catalog-integration-rollout-controls";
import {
  type CatalogSyncAcceptedScopeMapping,
  type CatalogSyncProviderParticipationPreview,
  type CatalogSyncScope,
} from "./providers/catalog-sync-scope-planner";
import type {
  CatalogAdminReplayReapplyImpactSummaryReadModel,
  CatalogAdminRollbackRetirementImpactSummaryReadModel,
} from "./admin/admin-control-plane-read-model-contracts";
import type { PromotionReaderWait } from "./promotion/promotion-reader-wait";
import { ProviderAdapterRegistry } from "./provider-adapters/registry";
import type {
  ProviderAdapter,
  ProviderUsageEstimate,
  ProviderUsageSnapshot,
} from "./provider-adapters/provider-adapter";
import type { ProviderOptionAliasRecord } from "./providers/provider-option-aliases";
import { type CatalogProviderOptionQueryPage } from "./providers/provider-option-query-cache";

export type CatalogProviderIntegrationProfileVersionReader = Pick<
  CatalogProviderIntegrationProfileVersionStore,
  "listProfileVersions" | "getActiveProfileVersion"
>;

export function catalogProviderProfileVersionLookupKey(
  providerKey: string,
  profileKey: string,
  profileVersion: string,
): string {
  return `${providerKey.trim().toLowerCase()}\u0000${profileKey.trim().toLowerCase()}\u0000${profileVersion.trim()}`;
}

export const staticCatalogProviderIntegrationProfileVersions: CatalogProviderIntegrationProfileVersionReader = {
  listProfileVersions: async (providerKey?: string | null) => {
    const normalizedProviderKey = providerKey?.trim().toLowerCase() ?? "";
    const versions = listCatalogProviderIntegrationProfileVersions();
    return normalizedProviderKey
      ? versions.filter((version) => version.providerKey.trim().toLowerCase() === normalizedProviderKey)
      : versions;
  },
  getActiveProfileVersion: async (providerKey: string, selector?: CatalogProviderProfileVersionSelector | null) =>
    getActiveCatalogProviderIntegrationProfileVersion(providerKey, selector),
};

// Stable machine-readable cause of a failed promotion outcome, beside the
// free-text reason. Absent when the failure has no classified cause.
export const sourceObservationPromotionDiagnosticCodes = ["asset-processing-failed"] as const;
export type SourceObservationPromotionDiagnosticCode = (typeof sourceObservationPromotionDiagnosticCodes)[number];

export type BulkSourceObservationPromotionOutcome = Readonly<{
  observationId: string;
  status: "promoted" | "rejected" | "deferred" | "skipped" | "failed";
  catalogItemId: CatalogItemId | null;
  referenceRecordId?: ReferenceRecordId | null;
  reason: string | null;
  diagnosticCode?: SourceObservationPromotionDiagnosticCode;
}>;

export type BulkSourceObservationPromotionResult = Readonly<{
  requested: number;
  promoted: number;
  rejected?: number;
  deferred?: number;
  skipped: number;
  failed: number;
  outcomes: readonly BulkSourceObservationPromotionOutcome[];
}>;

export type BulkSourceObservationReapplyOutcome = Readonly<{
  observationId: string;
  status: "reapplied" | "skipped" | "failed";
  catalogItemId: CatalogItemId | null;
  referenceRecordId?: ReferenceRecordId | null;
  reason: string | null;
}>;

export type BulkSourceObservationReapplyResult = Readonly<{
  requested: number;
  reapplied: number;
  skipped: number;
  failed: number;
  outcomes: readonly BulkSourceObservationReapplyOutcome[];
}>;

export type BulkSourceObservationProgress = Readonly<{
  phase: "queued" | "processing" | "waiting-for-extension" | "completed" | "failed" | "cancelled";
  completed: number;
  total: number;
  currentName: string | null;
  status:
    | BulkSourceObservationPromotionOutcome["status"]
    | BulkSourceObservationReapplyOutcome["status"]
    | "imported"
    | null;
  /** What a running Catalog Merge Candidate job's finished candidates came to; its result says so once it ends. */
  counts?: CatalogMergeCandidateBulkJobCounts;
}>;

export type SourceObservationProgressHandler = (progress: BulkSourceObservationProgress) => void | Promise<void>;

export type DurableSideEffectRunner = <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>;

export type SourceObservationRecordInput = Omit<
  Extract<SourceObservationCommand, { type: "RecordSourceObservation" }>,
  "type"
>;

export type SourceObservationBulkJobAction = "promote" | "reject" | "defer" | "reapply";

export type SourceObservationBulkJobStatus = "queued" | "running" | "completed" | "failed";

export type SourceObservationBulkJobPayload = Readonly<{
  action: SourceObservationBulkJobAction;
  selectionMode: "ids" | "filter";
  observationIds: readonly string[];
  scope: SourceObservationFilterScope;
  reason: string | null;
  profileSnapshot?: SourceObservationIntegrationProfileSnapshot | null;
  reapplyProfileMode?: SourceObservationReapplyProfileMode | null;
  /** Promote action only: the explicit review choice; absent means false. */
  promoteAsDraft?: boolean;
}>;

export type SourceObservationBulkWorkUnitPayload = Readonly<{
  observationId: string;
  profileSnapshot?: SourceObservationIntegrationProfileSnapshot | null;
  reapplyProfileMode?: SourceObservationReapplyProfileMode | null;
  promoteAsDraft?: boolean;
}>;

export type SourceObservationBulkWorkUnitResult =
  | BulkSourceObservationPromotionOutcome
  | BulkSourceObservationReapplyOutcome;

export type SourceObservationBulkJob = Readonly<{
  jobId: string;
  action: SourceObservationBulkJobAction;
  selectionMode: "ids" | "filter";
  observationIds: readonly string[];
  scope: SourceObservationFilterScope;
  reason: string | null;
  profileSnapshot: SourceObservationIntegrationProfileSnapshot | null;
  reapplyProfileMode: SourceObservationReapplyProfileMode | null;
  promoteAsDraft: boolean;
  status: SourceObservationBulkJobStatus;
  progress: BulkSourceObservationProgress;
  result: SourceObservationBulkJobResult | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}>;

export type SourceObservationJobEvent<TJob> = Readonly<{
  sequence: number;
  eventName: "status";
  job: TJob;
  createdAt: string;
}>;

export type SourceObservationPromotionOutcomeRecord = Readonly<{
  outcomeId: string;
  jobId: string;
  eventSequence: number;
  terminalState: "completed" | "partial" | "failed";
  requested: number;
  promoted: number;
  skipped: number;
  failed: number;
  outcomes: readonly BulkSourceObservationPromotionOutcome[];
  errorMessage: string | null;
  recordedAt: string;
}>;

export type SourceObservationBulkJobResult = BulkSourceObservationPromotionResult | BulkSourceObservationReapplyResult;

// Scope-wide Catalog Merge Candidate review jobs run on the bulk review runner
// beside the observation actions. The kinds are additive: a worker that does not
// claim them leaves the job queued.
export const catalogMergeCandidateBulkJobKinds = ["merge-candidate-promote", "merge-candidate-defer"] as const;

export type CatalogMergeCandidateBulkJobKind = (typeof catalogMergeCandidateBulkJobKinds)[number];

/**
 * Scope promotion jobs that apply approved candidates. Persisted on the job
 * payload and serialized on every job read; absence means a retained legacy
 * job whose `promoted` outcomes recorded approval only.
 */
export const catalogMergeCandidatePromotionApplicationVersion = 1;

export type CatalogMergeCandidateBulkJobPayload = Readonly<{
  scopeRecordId: string;
  reason: string;
  promotionApplicationVersion?: typeof catalogMergeCandidatePromotionApplicationVersion;
}>;

export type CatalogMergeCandidateBulkWorkUnitPayload = Readonly<{
  candidateId: string;
}>;

export type CatalogMergeCandidateBulkUnitResult = Readonly<{
  candidateId: string;
  status: "promoted" | "deferred" | "skipped-not-eligible" | "failed";
  /**
   * Optional and version-1 only: `reference-only` marks a `skipped-not-eligible`
   * candidate with no item-producing member, whose members supply provenance and
   * references but never author a Catalog Item. Stored results that omit it stay valid.
   */
  disposition?: "reference-only";
  /** Historical matched Catalog Item from the reviewed snapshot; never application authority. */
  catalogItemId: string | null;
  reason: string | null;
  /**
   * Version-1 promotion results only. A `promoted` result carries the completed
   * application: the applied Catalog Item, the action actually taken, and the
   * application identity (approval version and plan fingerprint) that lets
   * readers count retries once. Every other status carries null.
   */
  appliedCatalogItemId?: string | null;
  appliedMode?: CatalogMergeCandidateAppliedMode | null;
  approvalVersion?: number | null;
  planFingerprint?: string | null;
  diagnosticCode?: "asset-processing-failed";
  /** Non-asset failures only. Older job readers restrict diagnosticCode to assets. */
  failureDiagnosticCode?: CatalogMergeCandidateFailureDiagnosticCode;
  /** Resolver evidence on display-identity failures only; absent on retained outcomes. */
  displayIdentity?: CatalogPromotionDisplayIdentityFailureEvidence;
}>;

export type CatalogMergeCandidateBulkJobCounts = Omit<CatalogMergeCandidateBulkJobResult, "requested" | "outcomes">;

export type CatalogMergeCandidateBulkJobResult = Readonly<{
  requested: number;
  promoted: number;
  deferred: number;
  skippedNotEligible: number;
  failed: number;
  outcomes: readonly CatalogMergeCandidateBulkUnitResult[];
}>;

export type CatalogMergeCandidateBulkJob = Readonly<{
  jobId: string;
  kind: CatalogMergeCandidateBulkJobKind;
  /** 1 for jobs that apply approved candidates; null for defer jobs and retained legacy promotion jobs. */
  promotionApplicationVersion: typeof catalogMergeCandidatePromotionApplicationVersion | null;
  scopeRecordId: string;
  reason: string;
  /** `cancelled` is an operator's stop: final, and never resumed. */
  status: SourceObservationBulkJobStatus | "cancelled";
  progress: BulkSourceObservationProgress;
  result: CatalogMergeCandidateBulkJobResult | null;
  errorMessage: string | null;
  /** Present only on a cancelled job. A candidate already being worked on moves from left to done when it finishes. */
  cancellation?: Readonly<{ done: number; left: number }>;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}>;

/**
 * Durable jobs have no cancelled state, so an operator's cancel is stored as a
 * failed job with this message and read back as `cancelled`.
 */
export const OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE = "Operator cancelled candidate review job.";

export type CatalogMergeCandidateBulkJobPage = Readonly<{
  items: readonly CatalogMergeCandidateBulkJob[];
  /** Opaque keyset cursor for the next (older) page; absent on the last page. */
  cursor?: string;
}>;

export type SourceObservationJobRunContext = Readonly<{
  signal?: AbortSignal;
  throwIfLeaseLost?: () => void;
}>;

export type SourceObservationIntegrationJobAction = "import" | "reapply";

export type SourceObservationReapplyProfileMode = "original-source-profile" | "current-active-profile";

export type SourceObservationIntegrationJobScope = Readonly<{
  provider?: string;
  profileKey?: string;
  ingestionUnitKey?: string;
  language?: string;
  seriesId?: string;
  setId?: string;
  productLineId?: string;
  setName?: string;
  productId?: string;
  planningFingerprint?: string;
  execution?: "extension-set-names" | "extension-sealed-products";
}>;

export type RepresentativeCatalogProductAssetSource = Readonly<{
  body: Uint8Array;
  contentType: string;
  sourceUrl: string | null;
  sourceHash: string;
  preparedSource?: PreparedProductAssetSource;
}>;

export type SourceObservationIntegrationJobPayload = Readonly<{
  action: SourceObservationIntegrationJobAction;
  scope: SourceObservationIntegrationJobScope;
  syncRunId?: string | null;
  profileSnapshot?: SourceObservationIntegrationProfileSnapshot | null;
  reapplyProfileMode?: SourceObservationReapplyProfileMode | null;
}>;

export type SourceObservationIntegrationProfileSnapshot = Readonly<{
  providerKey: string;
  profileKey: string;
  profileVersion: string;
  ingestionUnitKey?: string | null;
  lifecycle: CatalogProviderIntegrationProfileVersionRecord["lifecycle"];
  connectorKind: string;
  connectorSourceVersion: string | null;
  sourceMappingFingerprint: string;
}>;

export type SourceObservationIntegrationWorkUnitPayload = Readonly<{
  observationId: string;
  profileSnapshot?: SourceObservationIntegrationProfileSnapshot | null;
  reapplyProfileMode?: SourceObservationReapplyProfileMode | null;
}>;

export type ProviderAdapterIntegrationImportTarget = Readonly<{
  targetId: string;
  name: string;
  scopeKey: string;
  values: Readonly<Record<string, string>>;
  languageCode: string;
}>;

export type ProviderIntegrationImportTargetOptionScope = "expansion" | "set-name";

export type ProviderAdapterImportProgress = Readonly<{
  currentName: string | null;
  completed: number;
  total: number;
}>;

export type SourceObservationIntegrationJobOutcome = Readonly<{
  providerKey: string;
  languageCode: string;
  expansionId: string | null;
  status: "imported" | "reapplied" | "skipped" | "failed";
  observed: number;
  reapplied: number;
  reason: string | null;
  providerUsageEvidence?: SourceObservationProviderUsageEvidence | null;
  /** Why an operator-extension child failed, value-free; absent on other jobs. */
  extensionFailure?: SourceObservationExtensionFailureDetail | null;
  /** The marketplace cards a finished card request could not give to an Item, and why. */
  unlinkedProducts?: readonly Readonly<{ productId: number; label: string; code: string }>[];
}>;

// The value-free detail an operator-extension child closes with: which path
// closed it, the extension's closed-set endpoint code and, for a refused
// sealed-product response, the response shape the extension reported (fixed
// stages and allowlisted paths with the JSON kind found, never a value).
export type SourceObservationExtensionFailureDetail = Readonly<{
  origin: string;
  endpointCode: string | null;
  responseShape?: readonly Readonly<{ stage: string; path: string; issue: string; received: string }>[];
}>;

export type SourceObservationProviderUsageEvidence = Readonly<{
  unitKey: string;
  requestStrategy: ProviderUsageEstimate["requestStrategy"];
  estimateState: ProviderUsageEstimate["estimateState"];
  estimatedRequestCount: number | null;
  estimateReason: string | null;
  actualRequestCount: number | null;
  /**
   * For bulk-first imports, the number of distinct response-page source URLs.
   * Each observed page URL is also one provider request, so this intentionally
   * aliases actualRequestCount instead of claiming an independent measurement.
   */
  pageCount: number | null;
  /** Unavailable until the import fetch path emits an observed cache outcome. */
  cacheHitCount: number | null;
  /** Unavailable until the import fetch path emits an observed cache outcome. */
  cacheMissCount: number | null;
  usageCheckState: ProviderUsageEstimate["usageCheckState"];
  creditDiagnostic: string | null;
  degradedDiagnostic: string | null;
  bulkFirstConfirmed: boolean | null;
  perRecordFallbackReason: string | null;
  selectedFields: readonly string[];
  pageSize: number | null;
}>;

export type SourceObservationIntegrationImportPreviewTarget = Readonly<{
  targetId: string;
  name: string;
  languageCode: string;
  scopeKey: string;
  planKey: string;
  estimatedPayloads: number | null;
  transportSteps: readonly string[];
  usageEstimate: ProviderUsageEstimate | null;
}>;

export type SourceObservationIntegrationImportPreview = Readonly<{
  action: "import";
  providerKey: string;
  scope: SourceObservationIntegrationJobScope;
  profileSnapshot: SourceObservationIntegrationProfileSnapshot | null;
  targetCount: number;
  targets: readonly SourceObservationIntegrationImportPreviewTarget[];
}>;

export type SourceObservationIntegrationJobResult = Readonly<{
  requested: number;
  imported: number;
  observed: number;
  reapplied: number;
  skipped: number;
  failed: number;
  outcomes: readonly SourceObservationIntegrationJobOutcome[];
}>;

export type SourceObservationIntegrationDurableJobRecord = DurableJobRecord<
  SourceObservationIntegrationJobPayload,
  BulkSourceObservationProgress,
  SourceObservationIntegrationJobResult
>;

export type CatalogSyncRunPayload = Readonly<{
  runVersion: "catalog-sync-run-v1";
  idempotencyKey: string;
  scope: CatalogSyncScope;
  selectedUnits: readonly CatalogSyncRunSelectedUnitSnapshot[];
  preview: CatalogSyncProviderParticipationPreview;
  /** The Scope Sync Batch that started the run. Runs from before this was stored do not say. */
  batchId?: string;
}>;

export type CatalogSyncRunFanoutProgress = Readonly<{
  phase: "queued" | "processing" | "completed" | "failed";
  completed: number;
  total: number;
  currentName: string | null;
  status: "child-job-enqueued" | "child-job-failed" | null;
}>;

export type CatalogSyncRunFanoutResult = Readonly<{
  childJobs: readonly CatalogSyncRunChildJobLink[];
}>;

export type CatalogSyncRunDurableJobRecord = DurableJobRecord<
  CatalogSyncRunPayload,
  CatalogSyncRunFanoutProgress,
  CatalogSyncRunFanoutResult
>;

// The durable stores the composition root builds once and hands to every
// Source Observation sub-runtime that needs them. Named here so each
// sub-runtime declares the real store type instead of a structural stand-in.
export type SourceObservationBulkReviewJobStore = DurableJobStore<
  SourceObservationBulkJobPayload,
  BulkSourceObservationProgress,
  SourceObservationBulkJobResult,
  SourceObservationBulkJob
>;

export type SourceObservationBulkReviewWorkUnitStore = DurableJobWorkUnitStore<
  SourceObservationBulkJobPayload,
  BulkSourceObservationProgress,
  SourceObservationBulkJobResult,
  SourceObservationBulkWorkUnitPayload,
  SourceObservationBulkWorkUnitResult
>;

export type CatalogMergeCandidateBulkJobStore = DurableJobStore<
  CatalogMergeCandidateBulkJobPayload,
  BulkSourceObservationProgress,
  CatalogMergeCandidateBulkJobResult,
  CatalogMergeCandidateBulkJob
>;

export type CatalogMergeCandidateBulkWorkUnitStore = DurableJobWorkUnitStore<
  CatalogMergeCandidateBulkJobPayload,
  BulkSourceObservationProgress,
  CatalogMergeCandidateBulkJobResult,
  CatalogMergeCandidateBulkWorkUnitPayload,
  CatalogMergeCandidateBulkUnitResult
>;

export type SourceObservationIntegrationJobStore = DurableJobStore<
  SourceObservationIntegrationJobPayload,
  BulkSourceObservationProgress,
  SourceObservationIntegrationJobResult,
  SourceObservationIntegrationJob
>;

export type SourceObservationIntegrationJobActiveSnapshot = Readonly<{
  items: readonly SourceObservationIntegrationJob[];
  completeness: "complete" | "incomplete";
}>;

export type SourceObservationIntegrationWorkUnitStore = DurableJobWorkUnitStore<
  SourceObservationIntegrationJobPayload,
  BulkSourceObservationProgress,
  SourceObservationIntegrationJobResult,
  SourceObservationIntegrationWorkUnitPayload,
  SourceObservationIntegrationJobOutcome
>;

export type CatalogSyncRunJobStore = DurableJobStore<
  CatalogSyncRunPayload,
  CatalogSyncRunFanoutProgress,
  CatalogSyncRunFanoutResult
>;

export type SourceObservationIntegrationJobOperatorStatus =
  | "queued"
  | "running"
  | "stale"
  | "retried"
  | "partial"
  | "failed"
  | "cancelled"
  | "completed";

export type SourceObservationIntegrationJobLifecycleCommandErrorCode =
  | "job_not_found"
  | "unsupported_action"
  | "unsupported_state";

export class SourceObservationIntegrationJobLifecycleCommandError extends Error {
  public readonly code: SourceObservationIntegrationJobLifecycleCommandErrorCode;

  constructor(code: SourceObservationIntegrationJobLifecycleCommandErrorCode, message: string) {
    super(message);
    this.name = "SourceObservationIntegrationJobLifecycleCommandError";
    this.code = code;
  }
}

export function isSourceObservationIntegrationJobLifecycleCommandError(
  error: unknown,
): error is SourceObservationIntegrationJobLifecycleCommandError {
  return error instanceof SourceObservationIntegrationJobLifecycleCommandError;
}

// Why the Catalog API refused a merge candidate's update or split: the candidate moved on from the
// version the operator saw (`stale_merge_candidate`), the edit corrects a fact that is not one of
// the candidate's text facts, or the split names Source Observations that are not members, would
// leave none, or would leave a side with no reference of its own.
export type CatalogMergeCandidateReviewCommandErrorCode =
  | "stale_merge_candidate"
  | "edit_fact_not_editable"
  | "split_selection_invalid"
  | "split_requires_two_members"
  | "split_requires_separable_reference_provenance";

export class CatalogMergeCandidateReviewCommandError extends Error {
  public readonly code: CatalogMergeCandidateReviewCommandErrorCode;

  constructor(code: CatalogMergeCandidateReviewCommandErrorCode, message: string) {
    super(message);
    this.name = "CatalogMergeCandidateReviewCommandError";
    this.code = code;
  }
}

export function isCatalogMergeCandidateReviewCommandError(
  error: unknown,
): error is CatalogMergeCandidateReviewCommandError {
  return error instanceof CatalogMergeCandidateReviewCommandError;
}

export const OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE = "Operator cancelled provider import job.";

export type SourceObservationIntegrationJobConsistency = Readonly<{
  duplicateSubmissionPolicy: "reuse-active-job";
  profileSnapshotPolicy: "snapshotted-at-enqueue";
  retryResumePolicy: "skip-completed-outcomes";
  partialFailurePolicy: "mixed-outcomes";
  workUnitClaimPolicy: "leased-job-turns" | "leased-work-units";
}>;

export type SourceObservationIntegrationJob = Readonly<{
  jobId: string;
  syncRunId: string | null;
  action: SourceObservationIntegrationJobAction;
  scope: SourceObservationIntegrationJobScope;
  profileSnapshot: SourceObservationIntegrationProfileSnapshot | null;
  reapplyProfileMode: SourceObservationReapplyProfileMode | null;
  status: SourceObservationBulkJobStatus;
  operatorStatus: SourceObservationIntegrationJobOperatorStatus;
  consistency: SourceObservationIntegrationJobConsistency;
  progress: BulkSourceObservationProgress;
  result: SourceObservationIntegrationJobResult | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}>;

export type CatalogSyncRunChildStatus =
  | "queued"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "stale"
  | "retried"
  | "reused-active-job";

export type CatalogSyncRunOperatorStatus = "queued" | "running" | "completed" | "partial" | "failed" | "cancelled";

export type CatalogSyncRunSelectedUnitSnapshot = Readonly<{
  providerKey: string;
  unitKey: string;
  profileKey: string;
  profileVersion: string;
  displayName: string;
  role: CatalogSyncProviderParticipationPreview["units"][number]["role"];
  requirement: CatalogSyncProviderParticipationPreview["units"][number]["requirement"];
  childExecutionScope: SourceObservationIntegrationJobScope;
  // Absent on runs enqueued before the digest existed.
  profileContentDigest?: string;
}>;

export type CatalogSyncRunChildJobLink = Readonly<{
  providerKey: string;
  unitKey: string;
  profileKey: string;
  profileVersion: string;
  displayName: string;
  childExecutionScope: SourceObservationIntegrationJobScope;
  childJobId: string | null;
  // "reused-settled-child-job": the durable per-scope sync state showed this
  // unit already settled with an unchanged child execution scope, so the
  // fan-out skipped a new provider call and pointed the child link at the
  // prior completed job — the "Sync scope on a settled scope is a fast
  // no-op" behavior.
  syncRunLinkState:
    | "attached-to-child-payload"
    | "reused-active-child-job"
    | "reused-settled-child-job"
    | "child-enqueue-failed";
  errorMessage: string | null;
}>;

export type CatalogSyncRunChildJob = CatalogSyncRunChildJobLink &
  Readonly<{
    status: CatalogSyncRunChildStatus;
    job: SourceObservationIntegrationJob | null;
  }>;

export type CatalogSyncRunProgress = Readonly<{
  childJobs: Readonly<{
    total: number;
    queued: number;
    running: number;
    completed: number;
    partial: number;
    failed: number;
    cancelled: number;
    stale: number;
  }>;
  providerTargets: Readonly<{
    completed: number;
    total: number;
  }>;
}>;

export type CatalogSyncRunConsistency = Readonly<{
  duplicateSubmissionPolicy: "reuse-active-sync-run";
  childScopePolicy: "deterministic-from-provider-participation-preview";
  profileSnapshotPolicy: "selected-active-provider-units-snapshotted-at-enqueue";
  childRetryResumeCancelPolicy: "delegated-to-provider-import-jobs";
  partialFailurePolicy: "visible-per-provider-child-job";
}>;

export type CatalogSyncRun = Readonly<{
  syncRunId: string;
  scope: CatalogSyncScope;
  status: CatalogSyncRunOperatorStatus;
  progress: CatalogSyncRunProgress;
  selectedUnits: readonly CatalogSyncRunSelectedUnitSnapshot[];
  childJobs: readonly CatalogSyncRunChildJob[];
  consistency: CatalogSyncRunConsistency;
  preview: CatalogSyncProviderParticipationPreview;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}>;

export type SourceObservationIntegrationOption = Readonly<{
  providerKey: string;
  queryKind: string;
  value: string;
  label: string;
  description: string | null;
  parentValue: string | null;
  imageUrl: string | null;
  aliases: readonly ProviderOptionAliasRecord[];
  metadata: Readonly<Record<string, JsonValue>>;
}>;

export type SourceObservationSelectedOptionAuthoringSchema = Readonly<{
  dimensions: readonly Readonly<{
    dimensionId: string;
    dimensionKey: string;
    dimensionName: string;
    status: string;
    options: readonly Readonly<{
      optionId: string;
      optionKey: string;
      optionLabel: string;
      status: string;
    }>[];
  }>[];
}>;

export type SourceObservationPromotionTargetAuthoringSchema = Readonly<{
  blueprints: readonly SourceObservationPromotionTargetAuthoringRecord[];
  categories: readonly SourceObservationPromotionTargetAuthoringRecord[];
  fields: readonly SourceObservationPromotionTargetAuthoringRecord[];
}>;

export type SourceObservationPromotionTargetAuthoringRecord = Readonly<{
  id: string;
  key: string;
  name: string;
  status: string;
}>;

export type CatalogIntegrationControlPlaneReadiness = Readonly<{
  generatedAt: string;
  rolloutControls: CatalogIntegrationRolloutControlSnapshot;
  units: readonly CatalogIntegrationControlPlaneUnitReadiness[];
  /** One cached usage snapshot per provider that reports account usage. */
  providerUsage: readonly ProviderUsageSnapshot[];
}>;

export type CatalogIntegrationControlPlaneUnitReadiness = Readonly<{
  unitKey: string;
  providerKey: string;
  displayName: string;
  productDomain: string;
  productForm: string;
  ingestionPurpose: string | null;
  profileVersion: string;
  semanticReadiness: "ready" | "blocked";
  credentialReadiness: "ready" | "blocked" | "not-required";
  credentialReadinessState: CatalogProviderCredentialReadinessState;
  credentialRequirement: CatalogProviderCredentialRequirement;
  credentialDiagnosticCode: string | null;
  transportReadiness: "ready" | "blocked";
  fixtureValidationStatus: "ready" | "blocked";
  dryRunStatus: "completed" | "blocked";
  observationFacts: number;
  diagnosticCounts: Readonly<{
    info: number;
    warning: number;
    error: number;
  }>;
  diagnostics: readonly CatalogIntegrationControlPlaneDiagnostic[];
  latestDiagnosticText: string | null;
  dryRunEvidence: readonly CatalogIntegrationControlPlaneDryRunEvidence[];
}>;

export type CatalogIntegrationControlPlaneDiagnostic = Readonly<{
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
  unitKey: string | null;
  retryAfterSeconds: number | null;
  source: "catalog" | "provider-adapter";
}>;

export type CatalogIntegrationControlPlaneDryRunEvidence = Readonly<{
  externalKey: string;
  sourceUrl: string | null;
  sourceHash: string | null;
  normalizedFacts: Readonly<Record<string, string>>;
}>;

export type SourceObservationCommandServices = Readonly<{
  commandHandler: CommandHandler<SourceObservationCommand, SourceObservationState, SourceObservationEvent>;
}>;

export type ProviderAdapterServices = Readonly<{
  providerAdapterRegistry: ProviderAdapterRegistry;
}>;

export type ProviderOptionQueryServices = Readonly<{
  listTcgdexLanguages: () => Promise<readonly TcgdexLanguageOption[]>;
  listTcgdexSeries: (input: { languageCode: string }) => Promise<readonly TcgdexSeriesOption[]>;
  listTcgdexExpansions: (input: {
    languageCode: string;
    seriesId?: string | null;
  }) => Promise<readonly TcgdexExpansionOption[]>;
  readTcgdexSetFacts: (input: { languageCode: string; setId: string }) => Promise<TcgdexSetFacts>;
  queryIntegrationOptions: (input: {
    providerKey: string;
    profileKey?: string | null;
    ingestionUnitKey?: string | null;
    queryKind: string;
    languageCode?: string | null;
    parentValue?: string | null;
    cursor?: string | null;
    limit?: number | null;
    forceRefresh?: boolean | null;
    cacheOnly?: boolean | null;
  }) => Promise<CatalogProviderOptionQueryPage>;
  listIntegrationOptions: (input: {
    providerKey: string;
    profileKey?: string | null;
    ingestionUnitKey?: string | null;
    queryKind: string;
    languageCode?: string | null;
    parentValue?: string | null;
  }) => Promise<readonly SourceObservationIntegrationOption[]>;
}>;

export type ProviderProfileAdminServices = Readonly<{
  getSelectedOptionAuthoringSchema: () => Promise<SourceObservationSelectedOptionAuthoringSchema>;
  getPromotionTargetAuthoringSchema: () => Promise<SourceObservationPromotionTargetAuthoringSchema>;
}>;

export type CatalogIntegrationEngineServices = Readonly<{
  previewReplayReapplyImpact: (input: {
    providerKey: string;
    profileVersion: string;
    scope: SourceObservationFilterScope;
    context?: EventStoreContext | null;
  }) => Promise<CatalogAdminReplayReapplyImpactSummaryReadModel>;
  previewProviderProfileLifecycleImpact: (input: {
    providerKey: string;
    profileVersion: string;
    profileKey?: string | null;
    ingestionUnitKey?: string | null;
    operation: CatalogAdminRollbackRetirementImpactSummaryReadModel["operation"];
    context?: EventStoreContext | null;
  }) => Promise<CatalogAdminRollbackRetirementImpactSummaryReadModel>;
  /** What the lifecycle commands refuse on, and the preview above reports. */
  listProfileLifecycleBlockingJobs: (input: {
    providerKey: string;
    context: EventStoreContext | null;
  }) => Promise<ProfileLifecycleBlockingJobs>;
  getCatalogIntegrationControlPlaneReadiness: () => Promise<CatalogIntegrationControlPlaneReadiness>;
  getCatalogIntegrationRolloutControls: () => CatalogIntegrationRolloutControlSnapshot;
  assertCatalogIntegrationRolloutAllowed: CatalogIntegrationRolloutControlPolicy["assertAllowed"];
  importProviderAdapterForReplay: (input: {
    adapter: ProviderAdapter;
    profileVersion: CatalogProviderIntegrationProfileVersionRecord;
    scope: SourceObservationIntegrationJobScope;
    context: EventStoreContext;
  }) => Promise<readonly SourceObservationIntegrationJobOutcome[]>;
  reconcilePromotedObservationForReplay: (input: {
    observationId: string;
    context: EventStoreContext;
    productAssetSource: RepresentativeCatalogProductAssetSource;
  }) => Promise<
    Readonly<{
      catalogItemId: CatalogItemId;
      promotionProfileKey: string;
      promotionProfileVersion: string;
      promotionPlanFingerprints: readonly string[];
    }>
  >;
}>;

export type SourceObservationReviewServices = Readonly<{
  promoteObservation: (input: {
    observationId: string;
    context: EventStoreContext;
    productAssetSource?: RepresentativeCatalogProductAssetSource | null;
    /** Explicit review choice; omitted or false fails closed on a degraded identity. */
    promoteAsDraft?: boolean;
  }) => Promise<SourceObservationPromotionTargetResult>;
  rejectObservation: (input: {
    observationId: string;
    reason: string;
    context: EventStoreContext;
  }) => Promise<{ observationId: string; status: "rejected" }>;
}>;

export type SourceObservationPromotionTargetResult = Readonly<{
  observationId: string;
  catalogItemId: CatalogItemId | null;
  referenceRecordId?: ReferenceRecordId | null;
}>;

export type PromotionReapplyServices = Readonly<{
  promoteObservations: (input: {
    observationIds: readonly string[];
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
    /** Explicit review choice; omitted or false fails closed on a degraded identity. */
    promoteAsDraft?: boolean;
  }) => Promise<BulkSourceObservationPromotionResult>;
  previewPromoteObservations: (input: {
    observationIds: readonly string[];
    promoteAsDraft?: boolean;
    validationAfter?: string | null;
  }) => Promise<SourceObservationPromotionPreview>;
  previewPromoteObservationScope: (input: {
    scope: SourceObservationFilterScope;
    promoteAsDraft?: boolean;
    validationAfter?: string | null;
  }) => Promise<SourceObservationPromotionPreview>;
  promoteObservationScope: (input: {
    scope: SourceObservationFilterScope;
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
    promoteAsDraft?: boolean;
  }) => Promise<BulkSourceObservationPromotionResult>;
  previewReapplyObservationScope: (input: {
    scope: SourceObservationFilterScope;
  }) => Promise<SourceObservationReapplyPreview>;
  reapplyObservations: (input: {
    observationIds: readonly string[];
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
    reapplyProfileMode: SourceObservationReapplyProfileMode;
    profileSnapshot?: SourceObservationIntegrationProfileSnapshot | null;
  }) => Promise<BulkSourceObservationReapplyResult>;
  reapplyObservationScope: (input: {
    scope: SourceObservationFilterScope;
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
  }) => Promise<BulkSourceObservationReapplyResult>;
  rejectObservations: (input: {
    observationIds: readonly string[];
    reason: string;
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
  }) => Promise<BulkSourceObservationPromotionResult>;
  rejectObservationScope: (input: {
    scope: SourceObservationFilterScope;
    reason: string;
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
  }) => Promise<BulkSourceObservationPromotionResult>;
  deferObservations: (input: {
    observationIds: readonly string[];
    reason: string;
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
  }) => Promise<BulkSourceObservationPromotionResult>;
  deferObservationScope: (input: {
    scope: SourceObservationFilterScope;
    reason: string;
    context: EventStoreContext;
    onProgress?: SourceObservationProgressHandler;
  }) => Promise<BulkSourceObservationPromotionResult>;
}>;

export type BulkReviewJobServices = Readonly<{
  enqueueBulkReviewJob: (input: {
    action: SourceObservationBulkJobAction;
    observationIds?: readonly string[];
    scope?: SourceObservationFilterScope;
    reason?: string | null;
    reapplyProfileMode?: SourceObservationReapplyProfileMode | null;
    /** Promote action only; omitted or false fails closed on a degraded identity. */
    promoteAsDraft?: boolean;
    context: EventStoreContext;
  }) => Promise<SourceObservationBulkJob>;
  /**
   * Enqueues a bulk promotion only while `previewToken` is the token of a
   * fresh preview of the same selection, draft choice and review page, with the
   * check and the enqueue in one transaction. Null when it is missing or stale.
   */
  admitBulkPromotionJob: (input: {
    observationIds: readonly string[];
    scope?: SourceObservationFilterScope;
    promoteAsDraft: boolean;
    previewToken: string;
    confirmation: SourceObservationPromotionConfirmation;
    context: EventStoreContext;
  }) => Promise<SourceObservationBulkJob | null>;
  getBulkReviewJob: (jobId: string, context?: EventStoreContext | null) => Promise<SourceObservationBulkJob | null>;
  listBulkReviewJobEvents: (
    jobId: string,
    afterSequence?: number,
  ) => Promise<readonly SourceObservationJobEvent<SourceObservationBulkJob>[]>;
  getBulkReviewPromotionOutcome: (jobId: string) => Promise<SourceObservationPromotionOutcomeRecord | null>;
  waitForBulkReviewJobEvents: (jobId: string, signal?: AbortSignal) => Promise<void>;
  listActiveBulkReviewJobs: (input: { context: EventStoreContext }) => Promise<readonly SourceObservationBulkJob[]>;
  processNextBulkReviewJob: (
    input: {
      claimOwnerId: string;
      claimTtlMs: number;
      workflowMaxActiveClaims?: number;
      jobMaxActiveClaims?: number;
      laneName?: string | null;
      /** Leaves a set's bulk promotion unclaimed while the pages that show its cards are far behind. */
      promotionReaderWait?: PromotionReaderWait;
    } & SourceObservationJobRunContext,
  ) => Promise<number>;
  getBulkReviewWorkUnitSummary: (input?: { jobId?: string | null }) => Promise<DurableJobWorkUnitSummary>;
}>;

export type CatalogMergeCandidateBulkJobServices = Readonly<{
  /** Enumerates the scope's non-terminal candidates once, one work unit each; each unit selects itself when it runs. */
  enqueueCatalogMergeCandidateBulkJob: (input: {
    kind: CatalogMergeCandidateBulkJobKind;
    scopeRecordId: string;
    reason?: string | null;
    context: EventStoreContext;
  }) => Promise<CatalogMergeCandidateBulkJob>;
  getCatalogMergeCandidateBulkJob: (
    jobId: string,
    context?: EventStoreContext | null,
  ) => Promise<CatalogMergeCandidateBulkJob | null>;
  listActiveCatalogMergeCandidateBulkJobs: (input: {
    context: EventStoreContext;
    scopeRecordId?: string | null;
    kind?: CatalogMergeCandidateBulkJobKind | null;
  }) => Promise<readonly CatalogMergeCandidateBulkJob[]>;
  /** Newest-first pages of at most 50 completed jobs over a stable completion-time/job-id keyset. */
  listCompletedCatalogMergeCandidateBulkJobs: (input: {
    context: EventStoreContext;
    scopeRecordId?: string | null;
    kind?: CatalogMergeCandidateBulkJobKind | null;
    cursor?: string | null;
  }) => Promise<CatalogMergeCandidateBulkJobPage>;
  /**
   * Stops a queued or running job for the operator who started it: the candidate in progress finishes and no later one
   * starts. Nothing already done is undone. Returns null when the operator has no such job, and the job as it stands
   * when it already ended, so callers check for `cancelled`.
   */
  cancelCatalogMergeCandidateBulkJob: (input: {
    jobId: string;
    context: EventStoreContext;
  }) => Promise<CatalogMergeCandidateBulkJob | null>;
  /** The latest 50 failed or cancelled jobs for this scope and operator, separate from completed pagination. */
  listFailedCatalogMergeCandidateBulkJobs: (input: {
    context: EventStoreContext;
    scopeRecordId: string;
  }) => Promise<readonly CatalogMergeCandidateBulkJob[]>;
  processNextCatalogMergeCandidateBulkJob: BulkReviewJobServices["processNextBulkReviewJob"];
}>;

// One provider unit's durable sync state within a Catalog sync scope, read
// back across runs. This is what the scope page renders instead of the
// transient per-run child-job list: state survives after the run that
// produced it is gone, so a failed provider can be retried (via
// `lastJobId` + the existing `retryIntegrationJob`) without re-running the
// whole scope, and a settled provider stays visibly settled until something
// changes.
export type CatalogScopeSyncUnitStateReadModel = Readonly<{
  providerKey: string;
  unitKey: string;
  displayName: string;
  role: string;
  requirement: string;
  state: CatalogScopeSyncUnitState;
  lastSyncRunId: string | null;
  lastJobId: string | null;
  lastOperatorStatus: string | null;
  observedCount: number | null;
  changedCount: number | null;
  requestedCount: number | null;
  failedCount: number | null;
  errorMessage: string | null;
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  updatedAt: string;
}>;

/** Stores a job in the transaction that checked whether it may start. */
export type StoreImportWithin = <T>(store: (tx: PgQueryable) => Promise<T>) => Promise<T>;

export type IntegrationJobServices = Readonly<{
  previewCatalogSyncScope: (input: {
    scope: CatalogSyncScope;
    context: EventStoreContext;
    includeOperationalGates?: boolean;
    offerExtensionCards?: boolean;
    acceptedScopeMappings?: readonly CatalogSyncAcceptedScopeMapping[];
  }) => Promise<CatalogSyncProviderParticipationPreview>;
  /** The preview's selected units that `enqueueCatalogSyncRun` refuses unless a batch applied its credit limit. */
  listCatalogSyncUnitsNeedingCreditLimit: (
    preview: CatalogSyncProviderParticipationPreview,
  ) => Promise<readonly string[]>;
  enqueueCatalogSyncRun: (input: {
    scope: CatalogSyncScope;
    context: EventStoreContext;
    dispatchKey?: string;
    /** The operator chose to import again at this time: nothing a unit settled before it is reused. */
    importAgainSince?: string;
    /** Set by a batch, whose confirmed plan held the credits against its limit. Without it, a sync that would spend them is refused. */
    creditLimitBatchId?: string;
    /** The batch's claim of the set that this starts. A later claim of the set takes its place. */
    creditLimitAttempt?: number;
  }) => Promise<CatalogSyncRun>;
  getCatalogSyncRun: (input: { syncRunId: string; context: EventStoreContext }) => Promise<CatalogSyncRun | null>;
  getCatalogScopeSyncState: (input: {
    scope: CatalogSyncScope;
    context: EventStoreContext;
  }) => Promise<readonly CatalogScopeSyncUnitStateReadModel[]>;
  previewIntegrationImport: (input: {
    scope: SourceObservationIntegrationJobScope;
    context: EventStoreContext;
  }) => Promise<SourceObservationIntegrationImportPreview>;
  enqueueIntegrationJob: (input: {
    action: SourceObservationIntegrationJobAction;
    scope: SourceObservationIntegrationJobScope;
    syncRunId?: string | null;
    reapplyProfileMode?: SourceObservationReapplyProfileMode | null;
    context: EventStoreContext;
    /** Stores the new job, or throws to refuse it. Not called when a job under way answers, which costs nothing more. */
    storeWithin?: StoreImportWithin;
  }) => Promise<SourceObservationIntegrationJob>;
  retryIntegrationJob: (input: {
    jobId: string;
    context: EventStoreContext;
  }) => Promise<SourceObservationIntegrationJob>;
  resumeIntegrationJob: (input: {
    jobId: string;
    context: EventStoreContext;
  }) => Promise<SourceObservationIntegrationJob>;
  cancelIntegrationJob: (input: {
    jobId: string;
    context: EventStoreContext;
  }) => Promise<SourceObservationIntegrationJob>;
  getIntegrationJob: (
    jobId: string,
    context?: EventStoreContext | null,
  ) => Promise<SourceObservationIntegrationJob | null>;
  listIntegrationJobEvents: (
    jobId: string,
    afterSequence?: number,
  ) => Promise<readonly SourceObservationJobEvent<SourceObservationIntegrationJob>[]>;
  waitForIntegrationJobEvents: (jobId: string, signal?: AbortSignal) => Promise<void>;
  listActiveIntegrationJobs: (input: {
    context?: EventStoreContext | null;
  }) => Promise<readonly SourceObservationIntegrationJob[]>;
  listActiveIntegrationJobSnapshot?: (input: {
    context?: EventStoreContext | null;
  }) => Promise<SourceObservationIntegrationJobActiveSnapshot>;
  listRecentIntegrationJobs: (input: {
    context?: EventStoreContext | null;
    limit?: number;
  }) => Promise<readonly SourceObservationIntegrationJob[]>;
  processNextIntegrationJob: (
    input: {
      claimOwnerId: string;
      claimTtlMs: number;
      workflowMaxActiveClaims?: number;
      jobMaxActiveClaims?: number;
      laneName?: string | null;
    } & SourceObservationJobRunContext,
  ) => Promise<number>;
  getIntegrationWorkUnitSummary: (input?: { jobId?: string | null }) => Promise<DurableJobWorkUnitSummary>;
}>;

export type SourceObservationReadServices = Readonly<{
  listSourceObservations: (
    params?: Parameters<typeof listSourceObservations>[1],
  ) => ReturnType<typeof listSourceObservations>;
  listCatalogMergeCandidates: (
    params?: Parameters<typeof listCatalogMergeCandidates>[1],
  ) => ReturnType<typeof listCatalogMergeCandidates>;
  listIntegrationScopes: (params?: {
    provider?: string;
    language?: string;
    productLineId?: string;
    seriesId?: string;
    expansionId?: string;
    setId?: string;
  }) => Promise<readonly SourceObservationIntegrationScopeRow[]>;
  getSourceObservationDetail: (observationId: string) => ReturnType<typeof getSourceObservationDetail>;
  /** The content types and inclusion policies that label an evidence sheet's Product contents. */
  listProductContentsEvidenceLabels?: () => Promise<ProductContentsEvidenceLabelRows>;
}>;

export type CatalogMergeCandidateGenerationResult = Readonly<{
  syncRunId: string | null;
  scope: SourceObservationFilterScope;
  observationCount: number;
  matchedObservationCount: number;
  excludedObservationCount: number;
  candidateCount: number;
  candidates: readonly CatalogMergeCandidateMatchResult[];
  exclusions: readonly CatalogMergeCandidateMatchExclusion[];
}>;

export type CatalogMergeCandidateActionResult = Readonly<{
  candidateId: string;
  action: "promote" | "split" | "update" | "ignore" | "defer";
  version: number;
  status: CatalogMergeCandidateState["status"];
  statusReason: string | null;
  snapshot: CatalogMergeCandidateReviewSnapshot | null;
  splitCandidate?: Readonly<{
    candidateId: string;
    version: number;
    status: CatalogMergeCandidateState["status"];
    statusReason: string | null;
    snapshot: CatalogMergeCandidateReviewSnapshot | null;
  }>;
}>;

export type CatalogMergeCandidateServices = Readonly<{
  generateCatalogMergeCandidates: (input: {
    syncRunId?: string | null;
    scope?: SourceObservationFilterScope;
    context: EventStoreContext;
  }) => Promise<CatalogMergeCandidateGenerationResult>;
  promoteCatalogMergeCandidate: (input: {
    candidateId: string;
    expectedVersion: number;
    reason: string;
    conflictResolutions?: readonly CatalogMergeCandidateConflictResolution[];
    context: EventStoreContext;
  }) => Promise<CatalogMergeCandidateActionResult>;
  // Split the named Source Observations off the candidate. The runtime builds both snapshots and
  // the split candidate's id from the snapshot it holds, at `expectedVersion`.
  splitCatalogMergeCandidate: (input: {
    candidateId: string;
    expectedVersion: number;
    splitObservationIds: readonly string[];
    reason: string;
    conflictResolutions?: readonly CatalogMergeCandidateConflictResolution[];
    context: EventStoreContext;
  }) => Promise<CatalogMergeCandidateActionResult>;
  // Apply the operator's typed edit to the candidate's stored snapshot, at `expectedVersion`.
  updateCatalogMergeCandidate: (input: {
    candidateId: string;
    expectedVersion: number;
    edit: CatalogMergeCandidateEditRequest;
    reason: string;
    conflictResolutions?: readonly CatalogMergeCandidateConflictResolution[];
    context: EventStoreContext;
  }) => Promise<CatalogMergeCandidateActionResult>;
  ignoreCatalogMergeCandidate: (input: {
    candidateId: string;
    reason: string;
    conflictResolutions?: readonly CatalogMergeCandidateConflictResolution[];
    context: EventStoreContext;
  }) => Promise<CatalogMergeCandidateActionResult>;
  deferCatalogMergeCandidate: (input: {
    candidateId: string;
    reason: string;
    conflictResolutions?: readonly CatalogMergeCandidateConflictResolution[];
    context: EventStoreContext;
  }) => Promise<CatalogMergeCandidateActionResult>;
  previewCatalogMergeCandidatePromotionPlan: (input: {
    candidate: CatalogMergeCandidatePromotionCandidate;
    catalog: CatalogMergeCandidatePromotionCatalogMapping;
    createCatalogItemId?: CatalogItemId | null;
    assetPlan?: CatalogMergeCandidatePromotionAssetPlan | null;
    /** Explicit review choice; omitted or false fails closed on a degraded identity. */
    promoteAsDraft?: boolean;
  }) => Promise<CatalogMergeCandidatePromotionCommandPlanResult>;
}>;

export type SourceObservationRetentionServices = Readonly<{
  pruneSourceObservationJobRetention: (input?: {
    completedBefore?: string | Date;
    limit?: number;
  }) => Promise<{ bulkReviewJobs: number; integrationJobs: number }>;
}>;

export type SourceObservationProjectorServices = Readonly<{
  projectors: readonly ProjectionHandlerSet[];
}>;

/** The promotion of one scope that is queued or running, or else the last one. */
export type CatalogScopePromotion = Readonly<{
  status: SourceObservationBulkJobStatus | "cancelled";
  completed: number;
  total: number;
  /** The candidates it could not promote so far. */
  failed: number;
  /** While it is queued: the review jobs, of any scope, that run before it. */
  ahead: number;
  /** Its id when the caller started it, who then finds it in the job lists. */
  ownJobId: string | null;
}>;

export type CatalogScopePromotionResponse = Readonly<{
  promotion: CatalogScopePromotion | null;
  /** The promoted cards an import changed since the last finished promotion, or for which that one failed. */
  newerCards: number;
  /** An import of the set is queued or running, so its promotion is refused until that has ended. */
  importing: boolean;
}>;

export type CatalogScopePromotionServices = Readonly<{
  getCatalogScopePromotion: (
    input: Readonly<{ scopeRecordId: string; context: EventStoreContext }>,
  ) => Promise<CatalogScopePromotion | null>;
  countNewerPromotedCards: (scopeRecordId: string) => Promise<number>;
  isCatalogSetBeingImported: (scopeRecordId: string) => Promise<boolean>;
}>;

export type ProviderSendWindowServices = Readonly<{ getProviderSendWindow: () => Promise<ProviderSendWindowReadout> }>;

export type SourceObservationServices = ProviderSendWindowServices &
  SourceObservationCommandServices &
  ProviderAdapterServices &
  ProviderOptionQueryServices &
  ProviderProfileAdminServices &
  CatalogIntegrationEngineServices &
  SourceObservationReviewServices &
  PromotionReapplyServices &
  BulkReviewJobServices &
  CatalogMergeCandidateBulkJobServices &
  CatalogScopePromotionServices &
  IntegrationJobServices &
  SourceObservationReadServices &
  CatalogMergeCandidateServices &
  SourceObservationRetentionServices &
  SourceObservationProjectorServices;

/**
 * Persistence sink for alias candidates produced during Source Observation
 * intake. Injected from the composition root so the source
 * observation runtime stays decoupled from the alias-equivalence runtime;
 * defaults to the read-model upsert keyed off the shared `deps.db`.
 */
export type SourceObservationAliasCandidateSink = (
  candidates: readonly CatalogAliasCandidate[],
  observedAt: string,
) => Promise<void>;

/**
 * Drives accepted-alias writes and retractions during promotion/reapply.
 * Injected from the composition root so the source observation runtime
 * stays decoupled from the alias-equivalence aggregate. The reader defaults to
 * the read-model over the shared `deps.db`; only the alias command handler
 * (owned by the alias runtime) must be supplied. When omitted, promotion writes
 * no alias facts so minimal/legacy callers are unaffected.
 */
export type SourceObservationAliasPromotion =
  | PromotionAliasServices
  | Readonly<{ catalogAliasCommandHandler: PromotionAliasServices["catalogAliasCommandHandler"] }>;
