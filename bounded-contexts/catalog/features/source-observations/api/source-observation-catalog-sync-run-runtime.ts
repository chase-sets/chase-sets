import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { RowLeaseLostError, withRowLease } from "@chase-sets/event-core-postgres/row-lease";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { catalogSyncFanoutLeaseTable } from "../../operator-session/read-model/set-name-request-schema";
import {
  computeCatalogSyncScopeKey,
  type CatalogScopeSyncUnitObservedStatus,
  type CatalogScopeSyncUnitState,
} from "../../scope-sync-state/domain/state";
import {
  failCatalogScopeSyncUnitsLinkedToJob,
  listCatalogScopeSyncState,
  readCatalogScopeSyncUnitState,
  upsertCatalogScopeSyncUnitState,
} from "../../scope-sync-state/read-model/queries";
import {
  listAcceptedProviderScopeMappingsByScopeRecord,
  lockCurrentAcceptedProviderScopeMapping,
} from "../../provider-scope-mapping/read-model/queries";
import { getCatalogScopeRecord } from "../../scope-registry/read-model/queries";
import { normalizeCatalogScopeProductDomain } from "../../scope-registry/domain/contract";
import { catalogScopesHoldConflictedMergeCandidates } from "../read-model/queries";
import { type CatalogIntegrationRolloutControlPolicy } from "./governance/catalog-integration-rollout-controls";
import {
  catalogSyncAcceptedScopeMappingFromRow,
  normalizeCatalogSyncScope,
  catalogSyncProviderConsumesCredits,
  catalogSyncUnitIsFreeToRepeat,
  previewCatalogSyncProviderParticipation,
  type CatalogSyncAcceptedScopeMapping,
  type CatalogSyncProviderParticipationPreview,
  type CatalogSyncScope,
} from "./providers/catalog-sync-scope-planner";
import { ProviderAdapterRegistry } from "./provider-adapters/registry";
import {
  resolveSealedRequestCoordinates,
  setProductsRequestLine,
} from "./providers/tcgplayer/sealed-request-coordinates";
import type {
  CatalogProviderIntegrationProfileVersionReader,
  SourceObservationIntegrationJob,
  CatalogSyncRunFanoutResult,
  CatalogSyncRun,
  CatalogSyncRunDurableJobRecord,
  CatalogSyncRunChildJobLink,
  CatalogSyncRunSelectedUnitSnapshot,
  CatalogScopeSyncUnitStateReadModel,
  CatalogSyncRunChildJob,
  IntegrationJobServices,
  SourceObservationIntegrationJobStore,
  StoreImportWithin,
  CatalogSyncRunJobStore,
  CatalogSyncRunPayload,
  SourceObservationIntegrationDurableJobRecord,
} from "./source-observation-runtime-contracts";
import {
  jobMatchesContext,
  isOperatorCancelledIntegrationJob,
  toSourceObservationIntegrationJob,
  selectedCatalogSyncRunUnits,
  catalogSyncRunIdempotencyKey,
  catalogSyncRunFanoutProgress,
  catalogScopeSyncStateDescriptor,
  catalogScopeSyncStateChildScope,
  catalogScopeSyncObservedStatusFromChildLink,
  childExecutionScopesMatch,
  catalogSyncRunChildStatus,
  catalogSyncRunProgress,
  catalogSyncRunOperatorStatus,
} from "./source-observation-job-serialization";
import {
  catalogSyncUnitIsSettled,
  catalogSyncUnitMayBeSkipped,
  catalogSyncUnitScopeKeys,
} from "./source-observation-settled-sync-units";

export type CatalogScopeSyncStateRuntimeDeps = Readonly<{
  deps: CatalogRuntimeDeps;
  profileVersions: CatalogProviderIntegrationProfileVersionReader;
  rolloutControlPolicy: CatalogIntegrationRolloutControlPolicy;
  providerAdapterRegistry: ProviderAdapterRegistry;
  integrationJobStore: SourceObservationIntegrationJobStore;
  catalogSyncRunStore: CatalogSyncRunJobStore;
}>;

export function recordCatalogScopeSyncFailureForLinkedJob(
  queryable: PgQueryable,
  job: Pick<SourceObservationIntegrationJob, "jobId" | "result" | "startedAt" | "completedAt">,
  errorMessage: string | null,
  recordedAt: string,
): Promise<boolean> {
  return failCatalogScopeSyncUnitsLinkedToJob(queryable, {
    jobId: job.jobId,
    observedCount: job.result?.observed,
    changedCount: job.result?.imported,
    requestedCount: job.result?.requested,
    failedCount: job.result?.failed,
    errorMessage,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    updatedAt: recordedAt,
  });
}

/** This sync would spend provider credits, and only a Scope Sync Batch checks them against a limit. */
export class CatalogSyncCreditLimitRequiredError extends Error {
  constructor() {
    super("Importing from a provider that spends credits needs a Scope Sync Batch.");
    this.name = "CatalogSyncCreditLimitRequiredError";
  }
}

/** Only a sync that skips the unit may take one that spends credits without a batch's limit. */
function catalogSyncUnitNeedsCreditLimit(
  unit: Pick<CatalogSyncRunSelectedUnitSnapshot, "providerKey">,
  fastForwardJobId: string | null,
): boolean {
  return !fastForwardJobId && catalogSyncProviderConsumesCredits(unit.providerKey);
}

function isSetScopeKind(kind: string): boolean {
  return kind === "set" || kind === "expansion";
}

async function isActiveExtensionScope(db: PgQueryable, scope: CatalogSyncScope, lock = false) {
  const record = await getCatalogScopeRecord(db, scope.reference.scopeRecordId, lock);
  return (
    record?.lifecycle_status === "active" &&
    // An admin page names a set as an expansion, so the two are one kind here.
    (record.scope_kind === scope.reference.kind ||
      (isSetScopeKind(record.scope_kind) && isSetScopeKind(scope.reference.kind))) &&
    normalizeCatalogScopeProductDomain(record.product_domain) ===
      normalizeCatalogScopeProductDomain(scope.productDomain)
  );
}

export function createCatalogSetNameRequestRecheck(
  profileIsCurrent: (db: PgQueryable, job: SourceObservationIntegrationDurableJobRecord) => Promise<boolean>,
) {
  return async (db: PgQueryable, job: SourceObservationIntegrationDurableJobRecord) => {
    const parent = (
      await db.query<{ payload: CatalogSyncRunPayload }>(
        `SELECT payload FROM catalog_source_observation_integration_durable_jobs
        WHERE job_id = $1 AND job_kind = 'catalog-sync-scope'`,
        [job.payload.syncRunId],
      )
    ).rows[0]?.payload;
    const sealed = job.payload.scope.execution === "extension-sealed-products";
    if (!parent || !(await isActiveExtensionScope(db, parent.scope, sealed))) return false;
    const mappings = await listAcceptedProviderScopeMappingsByScopeRecord(
      db,
      parent.scope.reference.scopeRecordId,
      sealed,
    );
    if (sealed) {
      const scope = job.payload.scope;
      const exact = mappings.filter(
        (mapping) => mapping.provider_key === "tcgplayer" && mapping.unit_key === scope.ingestionUnitKey,
      );
      const mapping = exact.length === 1 ? exact[0] : undefined;
      if (!mapping || !scope.planningFingerprint?.endsWith(`|mapping:${mapping.mapping_id}:${mapping.updated_at}`))
        return false;
      const coordinates = await resolveSealedRequestCoordinates(db, catalogSyncAcceptedScopeMappingFromRow(mapping));
      return !!coordinates &&
        String(coordinates.productLineId) === scope.productLineId &&
        String(coordinates.setNameId) === scope.setId &&
        coordinates.searchName === scope.setName &&
        (await lockCurrentAcceptedProviderScopeMapping(db, mapping)) &&
        (await profileIsCurrent(db, job))
        ? { ...mapping, set_name: coordinates.searchName, set_id: String(coordinates.setNameId) }
        : false;
    }
    if (
      mappings.some(
        (mapping) =>
          mapping.unit_key === job.payload.scope.ingestionUnitKey &&
          mapping.product_line_id &&
          mapping.product_line_id !== job.payload.scope.productLineId,
      )
    )
      return false;
    return profileIsCurrent(db, job);
  };
}

/**
 * Scope participation preview plus the durable Catalog scope sync state that
 * outlives the run that produced it. Split from the fanout enqueue below so the
 * integration-job runtime can record child-job state without depending on the
 * run enqueue path, which in turn depends on the integration-job runtime.
 */
export function createCatalogScopeSyncStateRuntime({
  deps,
  profileVersions,
  rolloutControlPolicy,
  providerAdapterRegistry,
  integrationJobStore,
  catalogSyncRunStore,
}: CatalogScopeSyncStateRuntimeDeps) {
  async function previewCatalogSyncScope(input: {
    scope: CatalogSyncScope;
    context: EventStoreContext;
    includeOperationalGates?: boolean;
    offerExtensionCards?: boolean;
    acceptedScopeMappings?: readonly CatalogSyncAcceptedScopeMapping[];
  }): Promise<CatalogSyncProviderParticipationPreview> {
    void input.context;
    const versions = await profileVersions.listProfileVersions();
    // Provider coordinates are resolved from the scope record's accepted
    // Provider Scope Mappings. The scope-sync batch planner has already loaded
    // them and passes them through; the interactive path resolves them here.
    const mappings = input.acceptedScopeMappings ?? (await resolveAcceptedScopeMappingsForScope(input.scope));
    const acceptedScopeMappings = isSetScopeKind(input.scope.reference.kind)
      ? await Promise.all(
          mappings.map(async (mapping) =>
            mapping.scopeRecordId === input.scope.reference.scopeRecordId &&
            setProductsRequestLine(mapping.unitKey) !== null
              ? { ...mapping, sealedCoordinates: await resolveSealedRequestCoordinates(deps.db, mapping) }
              : mapping,
          ),
        )
      : mappings;
    return previewCatalogSyncProviderParticipation({
      scope: input.scope,
      acceptedScopeMappings,
      providerProfileVersions: versions,
      providerAdapterRegistry,
      rolloutControlPolicy,
      includeOperationalGates: input.includeOperationalGates,
      offerExtensionCards: input.offerExtensionCards,
    });
  }

  async function resolveAcceptedScopeMappingsForScope(
    scope: CatalogSyncScope,
  ): Promise<readonly CatalogSyncAcceptedScopeMapping[]> {
    const scopeRecordId = scope.reference.scopeRecordId?.trim();
    if (!scopeRecordId) {
      return [];
    }
    const rows = await listAcceptedProviderScopeMappingsByScopeRecord(deps.db, scopeRecordId);
    return rows.map(catalogSyncAcceptedScopeMappingFromRow);
  }

  // A unit fast-forwards only when its durable state is "settled" for the
  // CURRENT child execution scope and profile content (a mapping change, an
  // in-place profile correction, language edit, or provider re-point
  // invalidates it automatically because the stored child execution scope no
  // longer matches) and the referenced job record still exists and completed —
  // defensive against retention pruning removing the job the durable row
  // still points at. Rows settled before the content digest was recorded
  // re-import once, except credit-consuming units: they fast-forward and adopt
  // the current digest, so only later content corrections re-import them.
  // An operator who imports again skips only what was asked since that choice,
  // so a repeated attempt of one choice does not ask, or pay, twice.
  async function resolveCatalogScopeSyncFastForwardJobId(
    scopeKeys: readonly string[],
    unit: CatalogSyncRunSelectedUnitSnapshot,
    scopeHoldsConflicts: boolean,
    importAgainSince?: string,
  ): Promise<string | null> {
    if (!catalogSyncUnitMayBeSkipped(unit, scopeHoldsConflicts)) return null;
    const state = await readCatalogScopeSyncUnitState(deps.db, {
      scopeKeys,
      providerKey: unit.providerKey,
      unitKey: unit.unitKey,
    });
    if (!state?.last_job_id || !catalogSyncUnitIsSettled(unit, state)) return null;

    const priorJob = await integrationJobStore.get(state.last_job_id);
    if (priorJob?.status !== "completed") return null;
    return importAgainSince && Date.parse(priorJob.createdAt) < Date.parse(importAgainSince) ? null : state.last_job_id;
  }

  async function listCatalogSyncUnitsNeedingCreditLimit(
    preview: CatalogSyncProviderParticipationPreview,
  ): Promise<readonly string[]> {
    const units = selectedCatalogSyncRunUnits(preview).filter((unit) =>
      catalogSyncProviderConsumesCredits(unit.providerKey),
    );
    const needing = await Promise.all(
      units.map(async (unit) => {
        // Blocked candidates only make a sync ask free providers again.
        const jobId = await resolveCatalogScopeSyncFastForwardJobId(
          catalogSyncUnitScopeKeys(preview.scope, unit),
          unit,
          false,
        );
        return catalogSyncUnitNeedsCreditLimit(unit, jobId) ? [unit.unitKey] : [];
      }),
    );
    return needing.flat();
  }

  async function scopeHoldsConflicts(
    scope: CatalogSyncScope,
    units: readonly CatalogSyncRunSelectedUnitSnapshot[],
  ): Promise<boolean> {
    return (
      units.some(catalogSyncUnitIsFreeToRepeat) &&
      (await catalogScopesHoldConflictedMergeCandidates(deps.db, [scope.reference.scopeRecordId]))
    );
  }

  // Records the initial durable state for every selected unit right after a
  // sync run's fan-out completes (or fast-forwards).
  async function recordCatalogScopeSyncStateForRun(run: CatalogSyncRun, recordedAt: string): Promise<void> {
    const scopeKey = computeCatalogSyncScopeKey(catalogScopeSyncStateDescriptor(run.scope));
    await Promise.all(
      run.childJobs.map(async (child) => {
        const selectedUnit = run.selectedUnits.find(
          (unit) => unit.providerKey === child.providerKey && unit.unitKey === child.unitKey,
        );
        await upsertCatalogScopeSyncUnitState(deps.db, {
          scopeKey,
          providerKey: child.providerKey,
          unitKey: child.unitKey,
          productDomain: run.scope.productDomain,
          productForm: run.scope.productForm ?? null,
          languageCode: run.scope.languageCode ?? null,
          referenceKind: run.scope.reference.kind,
          scopeRecordId: run.scope.reference.scopeRecordId,
          displayName: child.displayName,
          role: selectedUnit?.role ?? "supplemental-marketplace-reference",
          requirement: selectedUnit?.requirement ?? "optional",
          childExecutionScope: catalogScopeSyncStateChildScope(
            child.childExecutionScope,
            selectedUnit?.profileContentDigest,
          ),
          status: catalogScopeSyncObservedStatusFromChildLink(child, child.job),
          syncRunId: run.syncRunId,
          jobId: child.childJobId,
          operatorStatus: child.status,
          observedCount: child.job?.result?.observed ?? null,
          // The job result does not decompose "observed" into changed/unchanged
          // per record; `imported` (a fresh source-observation write) is the
          // closest available proxy for "changed" without an extra read against
          // the source-observation scope summary, which can lag a completed
          // job by a projection tick.
          changedCount: child.job?.result?.imported ?? null,
          requestedCount: child.job?.result?.requested ?? null,
          failedCount: child.job?.result?.failed ?? null,
          errorMessage: child.errorMessage ?? child.job?.errorMessage ?? null,
          startedAt: child.job?.startedAt ?? null,
          completedAt: child.job?.completedAt ?? null,
          updatedAt: recordedAt,
        });
        // The exhaustion sweep may have run before this link was written. Once
        // the link exists, either this read sees the failure or the sweep links it.
        if (!child.childJobId) return;
        const currentJob = await integrationJobStore.get(child.childJobId);
        if (currentJob?.status === "failed" && !isOperatorCancelledIntegrationJob(currentJob)) {
          await recordCatalogScopeSyncFailureForLinkedJob(deps.db, currentJob, currentJob.errorMessage, recordedAt);
        }
      }),
    );
  }

  // Records a single child job's terminal (or retried) status against the
  // durable per-scope state. Failures prefer the current coverage link because
  // fan-out can reuse a job from a different run or a standalone import.
  async function recordCatalogScopeSyncStateForChildJob(input: {
    job: SourceObservationIntegrationJob;
    status: CatalogScopeSyncUnitObservedStatus;
    errorMessage: string | null;
    recordedAt: string;
  }): Promise<void> {
    if (input.job.action !== "import") {
      return;
    }
    if (
      input.status === "failed" &&
      (await recordCatalogScopeSyncFailureForLinkedJob(deps.db, input.job, input.errorMessage, input.recordedAt))
    ) {
      return;
    }
    if (!input.job.syncRunId) {
      return;
    }
    const parent = await catalogSyncRunStore.get(input.job.syncRunId);
    if (!parent || parent.jobKind !== "catalog-sync-scope") {
      return;
    }
    const unit = parent.payload.selectedUnits.find((candidate) =>
      childExecutionScopesMatch(candidate.childExecutionScope, input.job.scope),
    );
    if (!unit) {
      return;
    }

    const scopeKey = computeCatalogSyncScopeKey(catalogScopeSyncStateDescriptor(parent.payload.scope));
    await upsertCatalogScopeSyncUnitState(deps.db, {
      scopeKey,
      providerKey: unit.providerKey,
      unitKey: unit.unitKey,
      productDomain: parent.payload.scope.productDomain,
      productForm: parent.payload.scope.productForm ?? null,
      languageCode: parent.payload.scope.languageCode ?? null,
      referenceKind: parent.payload.scope.reference.kind,
      scopeRecordId: parent.payload.scope.reference.scopeRecordId,
      displayName: unit.displayName,
      role: unit.role,
      requirement: unit.requirement,
      childExecutionScope: catalogScopeSyncStateChildScope(unit.childExecutionScope, unit.profileContentDigest),
      status: input.status,
      syncRunId: input.job.syncRunId,
      jobId: input.job.jobId,
      operatorStatus: input.status === "reused-settled-job" ? "completed" : input.status,
      observedCount: input.job.result?.observed ?? null,
      changedCount: input.job.result?.imported ?? null,
      requestedCount: input.job.result?.requested ?? null,
      failedCount: input.job.result?.failed ?? null,
      errorMessage: input.errorMessage,
      startedAt: input.job.startedAt,
      completedAt: input.job.completedAt,
      updatedAt: input.recordedAt,
    });
  }

  async function getCatalogScopeSyncState(input: {
    scope: CatalogSyncScope;
    context: EventStoreContext;
  }): Promise<readonly CatalogScopeSyncUnitStateReadModel[]> {
    void input.context;
    const scopeKey = computeCatalogSyncScopeKey(
      catalogScopeSyncStateDescriptor(normalizeCatalogSyncScope(input.scope)),
    );
    const rows = await listCatalogScopeSyncState(deps.db, scopeKey);

    return rows.map((row) => ({
      providerKey: row.provider_key,
      unitKey: row.unit_key,
      displayName: row.display_name,
      role: row.role,
      requirement: row.requirement,
      state: row.state as CatalogScopeSyncUnitState,
      lastSyncRunId: row.last_sync_run_id,
      lastJobId: row.last_job_id,
      lastOperatorStatus: row.last_operator_status,
      observedCount: row.observed_count,
      changedCount: row.changed_count,
      requestedCount: row.requested_count,
      failedCount: row.failed_count,
      errorMessage: row.error_message,
      lastStartedAt: row.last_started_at,
      lastCompletedAt: row.last_completed_at,
      updatedAt: row.updated_at,
    }));
  }

  async function getCatalogSyncRun(input: {
    syncRunId: string;
    context: EventStoreContext;
  }): Promise<CatalogSyncRun | null> {
    const job = await catalogSyncRunStore.get(input.syncRunId);
    if (!job || job.jobKind !== "catalog-sync-scope" || !jobMatchesContext(job, input.context)) {
      return null;
    }

    return toCatalogSyncRun(job, input.context);
  }

  async function findReusableCatalogSyncRun(
    idempotencyKey: string,
    context: EventStoreContext,
    includeTerminal = false,
  ): Promise<CatalogSyncRun | null> {
    if (includeTerminal) {
      const exact = await deps.db.query<{ job_id: string }>(
        `SELECT job_id FROM catalog_source_observation_integration_durable_jobs
          WHERE job_kind = 'catalog-sync-scope' AND payload->>'idempotencyKey' = $1
          ORDER BY created_at DESC LIMIT 1`,
        [idempotencyKey],
      );
      const candidate = exact.rows[0] && (await catalogSyncRunStore.get(exact.rows[0].job_id));
      return candidate && jobMatchesContext(candidate, context) ? toCatalogSyncRun(candidate, context) : null;
    }
    const candidates = await catalogSyncRunStore.listRecent({
      jobKinds: ["catalog-sync-scope"],
      eventContext: context,
      limit: 50,
    });

    for (const candidate of candidates) {
      if (!jobMatchesContext(candidate, context) || candidate.payload.idempotencyKey !== idempotencyKey) {
        continue;
      }

      const run = await toCatalogSyncRun(candidate, context);
      if (run.status === "queued" || run.status === "running") {
        return run;
      }
    }

    return null;
  }

  async function completeCatalogSyncRunFanout(
    job: CatalogSyncRunDurableJobRecord,
    childJobs: readonly CatalogSyncRunChildJobLink[],
  ): Promise<CatalogSyncRunDurableJobRecord> {
    const failedChildren = childJobs.filter((childJob) => childJob.syncRunLinkState === "child-enqueue-failed");
    const progress = catalogSyncRunFanoutProgress(
      childJobs.length,
      job.payload.selectedUnits.length,
      null,
      failedChildren.length > 0 ? "child-job-failed" : "child-job-enqueued",
      failedChildren.length > 0 ? "failed" : "completed",
    );
    const result: CatalogSyncRunFanoutResult = { childJobs };
    await deps.db.query(
      `UPDATE catalog_source_observation_integration_durable_jobs
       SET status = $2,
           progress = $3::jsonb,
           result = $4::jsonb,
           error_message = $5,
           completed_at = now(),
           updated_at = now()
       WHERE job_id = $1
         AND job_kind = 'catalog-sync-scope'`,
      [
        job.jobId,
        failedChildren.length > 0 ? "failed" : "completed",
        JSON.stringify(progress),
        JSON.stringify(result),
        failedChildren[0]?.errorMessage ?? null,
      ],
    );

    return (
      (await catalogSyncRunStore.get(job.jobId)) ?? {
        ...job,
        status: failedChildren.length > 0 ? "failed" : "completed",
        progress,
        result,
        errorMessage: failedChildren[0]?.errorMessage ?? null,
        completedAt: new Date().toISOString(),
      }
    );
  }

  async function toCatalogSyncRun(
    job: CatalogSyncRunDurableJobRecord,
    context: EventStoreContext,
  ): Promise<CatalogSyncRun> {
    const childLinks = job.result?.childJobs ?? [];
    const childJobs = await Promise.all(
      childLinks.map(async (link): Promise<CatalogSyncRunChildJob> => {
        const childJob = link.childJobId ? await integrationJobStore.get(link.childJobId) : null;
        // Settled reuse carries completion on the link, not access to another actor's job.
        const jobSnapshot =
          childJob && jobMatchesContext(childJob, context) ? toSourceObservationIntegrationJob(childJob) : null;
        // Runs from before each unit had its own browser request may name one job for two units.
        const askedUnitKey = jobSnapshot?.scope.ingestionUnitKey;
        if (askedUnitKey && askedUnitKey !== link.unitKey) {
          return { ...link, errorMessage: "This unit was not asked for. Sync it again.", status: "failed", job: null };
        }
        return {
          ...link,
          status: catalogSyncRunChildStatus(link, jobSnapshot),
          job: jobSnapshot,
        };
      }),
    );
    const progress = catalogSyncRunProgress(childJobs, job.payload.selectedUnits.length);

    return {
      syncRunId: job.jobId,
      scope: job.payload.scope,
      status: catalogSyncRunOperatorStatus(childJobs, job.payload.selectedUnits.length, job.status),
      progress,
      selectedUnits: job.payload.selectedUnits,
      childJobs,
      consistency: {
        duplicateSubmissionPolicy: "reuse-active-sync-run",
        childScopePolicy: "deterministic-from-provider-participation-preview",
        profileSnapshotPolicy: "selected-active-provider-units-snapshotted-at-enqueue",
        childRetryResumeCancelPolicy: "delegated-to-provider-import-jobs",
        partialFailurePolicy: "visible-per-provider-child-job",
      },
      preview: job.payload.preview,
      errorMessage: job.errorMessage,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  const services: Pick<
    IntegrationJobServices,
    | "previewCatalogSyncScope"
    | "listCatalogSyncUnitsNeedingCreditLimit"
    | "getCatalogSyncRun"
    | "getCatalogScopeSyncState"
  > = {
    previewCatalogSyncScope,
    listCatalogSyncUnitsNeedingCreditLimit,
    getCatalogSyncRun,
    getCatalogScopeSyncState,
  };

  return {
    services,
    previewCatalogSyncScope,
    resolveCatalogScopeSyncFastForwardJobId,
    scopeHoldsConflicts,
    recordCatalogScopeSyncStateForRun,
    recordCatalogScopeSyncStateForChildJob,
    findReusableCatalogSyncRun,
    completeCatalogSyncRunFanout,
    toCatalogSyncRun,
  };
}

export type CatalogScopeSyncStateRuntime = ReturnType<typeof createCatalogScopeSyncStateRuntime>;

type FanoutOperations = Readonly<{
  catalogSyncRunStore: CatalogSyncRunJobStore;
  scopeSyncState: Omit<CatalogScopeSyncStateRuntime, "services" | "recordCatalogScopeSyncStateForChildJob">;
  enqueueIntegrationJob: IntegrationJobServices["enqueueIntegrationJob"];
  /** Stores one more paid import of a batch, or throws why the batch may not ask for it. */
  storeBatchImport?: <T>(
    input: {
      batchId: string;
      scopeRecordId: string;
      attempt?: number;
      syncRunId: string;
      unit: CatalogSyncProviderParticipationPreview["units"][number];
    },
    store: (tx: PgQueryable) => Promise<T>,
  ) => Promise<T>;
  enqueueSetNames?: (input: {
    scope: CatalogSyncRunSelectedUnitSnapshot["childExecutionScope"];
    syncRunId: string;
    context: EventStoreContext;
  }) => Promise<SourceObservationIntegrationJob>;
}>;

export type CatalogSyncRunFanoutRuntimeDeps = FanoutOperations &
  Readonly<{
    browserFanout?: Readonly<{
      pool: PgTransactionalPool;
      bind: (fenced: PgTransactionalPool) => FanoutOperations;
    }>;
  }>;

/**
 * Catalog sync run fanout: plan the participating provider units for a scope
 * and enqueue one integration job per unit, reusing settled state and in-flight
 * runs rather than re-running a scope that has not changed.
 */
export function createCatalogSyncRunFanoutRuntime(deps: CatalogSyncRunFanoutRuntimeDeps) {
  const { browserFanout } = deps;
  function enqueueBrowserChild(
    enqueueSetNames: FanoutOperations["enqueueSetNames"],
    scope: CatalogSyncRunSelectedUnitSnapshot["childExecutionScope"],
    syncRunId: string,
    context: EventStoreContext,
  ) {
    if (!enqueueSetNames) throw new Error("Operator extension dispatch is unavailable.");
    return enqueueSetNames({ scope, syncRunId, context });
  }

  async function enqueueCatalogSyncRun(input: {
    scope: CatalogSyncScope;
    context: EventStoreContext;
    dispatchKey?: string;
    importAgainSince?: string;
    creditLimitBatchId?: string;
    creditLimitAttempt?: number;
  }): Promise<CatalogSyncRun> {
    const preview = await deps.scopeSyncState.previewCatalogSyncScope(input);
    if (!preview.startAllowed) {
      throw new Error(
        `Catalog sync scope is not ready to start: ${
          preview.blockers[0]?.message ?? "Required provider units are blocked."
        }`,
      );
    }

    const selectedUnits = selectedCatalogSyncRunUnits(preview);
    if (selectedUnits.length === 0) {
      throw new Error("Catalog sync scope has no selected eligible provider units.");
    }

    if (
      input.creditLimitBatchId &&
      browserFanout &&
      selectedUnits.some((unit) => catalogSyncProviderConsumesCredits(unit.providerKey))
    ) {
      // Starts of one batch share its limit, so they take turns from the check to the job it allows.
      return withRowLease(
        browserFanout.pool,
        {
          table: catalogSyncFanoutLeaseTable,
          key: `catalog-batch-credits:${input.creditLimitBatchId}`,
          ttlMs: 30_000,
          pollIntervalMs: 100,
          backoff: { maxIntervalMs: 1000, timeoutMs: 5000 },
        },
        (lease) => start(input, preview, selectedUnits, lease.fencedPool(browserFanout.pool)),
      );
    }
    return start(input, preview, selectedUnits, null);
  }

  /** `held` is the pool of a lease that the whole start already runs under. */
  async function start(
    input: Parameters<IntegrationJobServices["enqueueCatalogSyncRun"]>[0],
    preview: CatalogSyncProviderParticipationPreview,
    selectedUnits: readonly CatalogSyncRunSelectedUnitSnapshot[],
    held: PgTransactionalPool | null,
  ): Promise<CatalogSyncRun> {
    const browser = selectedUnits.some((unit) => unit.childExecutionScope.execution);
    const planKey = catalogSyncRunIdempotencyKey(input.context, preview.scope, selectedUnits);
    // An ordinary run under way may have skipped units, so it does not answer a choice to import again.
    const fingerprint = input.importAgainSince ? `${planKey}:import-again:${input.importAgainSince}` : planKey;
    const idempotencyKey = browser && input.dispatchKey ? `${fingerprint}:${input.dispatchKey}` : fingerprint;
    // Importing again asks, and may pay, providers, so two starts of one choice take turns too.
    if ((browser || input.importAgainSince) && browserFanout) {
      // Keep parent, children and state independently durable for recovery. A
      // waiting request must not occupy a connection needed by the holder.
      const key = `catalog-fanout:${idempotencyKey}`;
      return withRowLease(
        browserFanout.pool,
        {
          table: catalogSyncFanoutLeaseTable,
          key,
          legacySessionLockKey: key,
          ttlMs: 30_000,
          pollIntervalMs: 100,
          backoff: { maxIntervalMs: 1000, timeoutMs: 5000 },
        },
        async (lease) => {
          const fenced = lease.fencedPool(held ?? browserFanout.pool);
          if (browser && !(await isActiveExtensionScope(fenced, preview.scope)))
            throw new Error("Set-name discovery requires an active Catalog scope.");
          return fanout(browserFanout.bind(fenced), input, preview, selectedUnits, idempotencyKey, browser);
        },
      );
    }
    const operations = held && browserFanout ? browserFanout.bind(held) : deps;
    return fanout(operations, input, preview, selectedUnits, idempotencyKey, false);
  }

  async function fanout(
    { catalogSyncRunStore, scopeSyncState, enqueueIntegrationJob, storeBatchImport, enqueueSetNames }: FanoutOperations,
    input: {
      context: EventStoreContext;
      dispatchKey?: string;
      importAgainSince?: string;
      creditLimitBatchId?: string;
      creditLimitAttempt?: number;
    },
    preview: CatalogSyncProviderParticipationPreview,
    selectedUnits: readonly CatalogSyncRunSelectedUnitSnapshot[],
    idempotencyKey: string,
    browser: boolean,
  ): Promise<CatalogSyncRun> {
    const {
      resolveCatalogScopeSyncFastForwardJobId,
      scopeHoldsConflicts,
      recordCatalogScopeSyncStateForRun,
      findReusableCatalogSyncRun,
      completeCatalogSyncRunFanout,
      toCatalogSyncRun,
    } = scopeSyncState;
    const existingRun = await findReusableCatalogSyncRun(idempotencyKey, input.context, browser && !!input.dispatchKey);
    if (existingRun) {
      if (!browser || existingRun.childJobs.length > 0) return existingRun;
    }

    // Idempotent re-sync converges: a unit whose durable scope-state already
    // shows "settled" for this exact child execution scope is fast-forwarded
    // onto its prior completed job instead of enqueuing a new provider call.
    // When every selected unit fast-forwards, the whole "Sync scope" action
    // is a no-op sync run that completes immediately without touching any
    // provider — the settled-scope re-run acceptance criterion. A scope that
    // still holds blocked candidates asks its free providers again, and one the
    // operator chose to import again asks them all.
    const holdsConflicts = await scopeHoldsConflicts(preview.scope, selectedUnits);
    const plannedUnits: { unit: CatalogSyncRunSelectedUnitSnapshot; fastForwardJobId: string | null }[] = [];
    for (const unit of selectedUnits) {
      const fastForwardJobId = await resolveCatalogScopeSyncFastForwardJobId(
        catalogSyncUnitScopeKeys(preview.scope, unit),
        unit,
        holdsConflicts,
        input.importAgainSince,
      );
      // Decided before a run or job exists, so a refused sync leaves nothing behind.
      if (!input.creditLimitBatchId && catalogSyncUnitNeedsCreditLimit(unit, fastForwardJobId)) {
        throw new CatalogSyncCreditLimitRequiredError();
      }
      plannedUnits.push({ unit, fastForwardJobId });
    }

    const syncRunId = existingRun?.syncRunId ?? createId("job");
    let parentRecord: CatalogSyncRunDurableJobRecord;
    try {
      parentRecord =
        (existingRun && (await catalogSyncRunStore.get(syncRunId))) ||
        (await catalogSyncRunStore.enqueue({
          jobId: syncRunId,
          jobKind: "catalog-sync-scope",
          payload: {
            runVersion: "catalog-sync-run-v1",
            idempotencyKey,
            scope: preview.scope,
            selectedUnits,
            preview,
            ...(input.creditLimitBatchId && { batchId: input.creditLimitBatchId }),
          },
          progress: catalogSyncRunFanoutProgress(0, selectedUnits.length, null, null, "processing"),
          eventContext: input.context,
        }));
    } catch (error) {
      if (error instanceof RowLeaseLostError) throw error;
      const racedRun = await findReusableCatalogSyncRun(idempotencyKey, input.context);
      if (racedRun) {
        return racedRun;
      }
      throw error;
    }

    // The limits held when the operator confirmed the batch. The cost and the month's use may have grown since.
    function withinCreditLimits(unit: CatalogSyncRunSelectedUnitSnapshot): StoreImportWithin | undefined {
      const batchId = input.creditLimitBatchId;
      if (!batchId || !catalogSyncProviderConsumesCredits(unit.providerKey)) return undefined;
      return async (store) => {
        const planned = preview.units.find((candidate) => candidate.unitKey === unit.unitKey);
        if (!storeBatchImport || !planned) throw new Error("The credit limits of this batch could not be checked.");
        return storeBatchImport(
          {
            batchId,
            scopeRecordId: preview.scope.reference.scopeRecordId,
            attempt: input.creditLimitAttempt,
            syncRunId,
            unit: planned,
          },
          store,
        );
      };
    }

    const childJobs: CatalogSyncRunChildJobLink[] = [];
    for (const { unit, fastForwardJobId } of plannedUnits) {
      if (fastForwardJobId) {
        childJobs.push({
          providerKey: unit.providerKey,
          unitKey: unit.unitKey,
          profileKey: unit.profileKey,
          profileVersion: unit.profileVersion,
          displayName: unit.displayName,
          childExecutionScope: unit.childExecutionScope,
          childJobId: fastForwardJobId,
          syncRunLinkState: "reused-settled-child-job",
          errorMessage: null,
        });
        continue;
      }

      try {
        const childJob = unit.childExecutionScope.execution
          ? await enqueueBrowserChild(enqueueSetNames, unit.childExecutionScope, syncRunId, input.context)
          : await enqueueIntegrationJob({
              action: "import",
              scope: unit.childExecutionScope,
              syncRunId,
              context: input.context,
              storeWithin: withinCreditLimits(unit),
            });
        childJobs.push({
          providerKey: unit.providerKey,
          unitKey: unit.unitKey,
          profileKey: unit.profileKey,
          profileVersion: unit.profileVersion,
          displayName: unit.displayName,
          childExecutionScope: unit.childExecutionScope,
          childJobId: childJob.jobId,
          syncRunLinkState: childJob.syncRunId === syncRunId ? "attached-to-child-payload" : "reused-active-child-job",
          errorMessage: null,
        });
      } catch (error) {
        if (error instanceof RowLeaseLostError) throw error;
        childJobs.push({
          providerKey: unit.providerKey,
          unitKey: unit.unitKey,
          profileKey: unit.profileKey,
          profileVersion: unit.profileVersion,
          displayName: unit.displayName,
          childExecutionScope: unit.childExecutionScope,
          childJobId: null,
          syncRunLinkState: "child-enqueue-failed",
          errorMessage: error instanceof Error ? error.message : "Provider child job could not be enqueued.",
        });
      }
    }

    parentRecord = await completeCatalogSyncRunFanout(parentRecord, childJobs);
    const run = await toCatalogSyncRun(parentRecord, input.context);
    await recordCatalogScopeSyncStateForRun(run, new Date().toISOString());
    return run;
  }

  const services: Pick<IntegrationJobServices, "enqueueCatalogSyncRun"> = {
    enqueueCatalogSyncRun,
  };

  return { services };
}
