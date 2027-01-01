import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createId } from "@chase-sets/primitives/typed-ids";
import {
  catalogSyncUnitIsFreeToRepeat,
  type CatalogSyncAcceptedScopeMapping,
  type CatalogSyncProviderParticipationPreview,
  type CatalogSyncScope,
} from "../../source-observations/api/catalog-sync-scope-planner";
import type { CatalogSyncRun, SourceObservationIntegrationJob } from "../../source-observations/api/runtime";
import { cardRequestProductLine } from "../../source-observations/api/providers/tcgplayer/sealed-request-coordinates";
import type { IntegrationJobServices } from "../../source-observations/api/source-observation-runtime-contracts";
import { catalogScopesHoldConflictedMergeCandidates } from "../../source-observations/read-model/queries";
import { countCatalogSyncScopesAlreadyImported } from "../../source-observations/api/source-observation-settled-sync-units";
import {
  assertScopeSyncBatchPreviewCurrent,
  type ScopeSyncBatchBudget,
  type ScopeSyncBatchPlannedScope,
  type ScopeSyncBatchPreview,
  type ScopeSyncBatchSelection,
} from "../domain/batch";
import { createScopeSyncBatchStore, type ScopeSyncBatchSnapshot } from "../read-model/store";
import { resolveHeldSetExport } from "./held-set-resolution";
import { createScopeSyncBatchPlanner } from "./planner";
import { createScopeSyncBatchWorker } from "./worker";

export type ScopeSyncBatchServices = ReturnType<typeof createScopeSyncBatchRuntime>;

export function createScopeSyncBatchRuntime(deps: {
  db: PgQueryable;
  counts?: ReturnType<typeof import("./count-runtime").createScopeSyncCountRuntime>;
  previewCatalogSyncScope: (input: {
    scope: CatalogSyncScope;
    context: EventStoreContext;
    includeOperationalGates?: boolean;
    acceptedScopeMappings?: readonly CatalogSyncAcceptedScopeMapping[];
  }) => Promise<CatalogSyncProviderParticipationPreview>;
  enqueueCatalogSyncRun: IntegrationJobServices["enqueueCatalogSyncRun"];
  getCatalogSyncRun: (input: { syncRunId: string; context: EventStoreContext }) => Promise<CatalogSyncRun | null>;
  cancelIntegrationJob: (input: {
    jobId: string;
    context: EventStoreContext;
  }) => Promise<SourceObservationIntegrationJob>;
  now?: () => string;
}) {
  const store = createScopeSyncBatchStore(deps.db);
  const planner = createScopeSyncBatchPlanner({
    db: deps.db,
    previewCatalogSyncScope: deps.previewCatalogSyncScope,
    now: deps.now,
  });
  const worker = createScopeSyncBatchWorker({
    // What ends a set also decides what its batch stands at, in turn with a retry, resume or cancel.
    repository: { ...store.repository, ...(deps.counts && { recordTerminal: deps.counts.recordTerminal }) },
    enqueueCatalogSyncRun: deps.enqueueCatalogSyncRun,
    getCatalogSyncRun: deps.getCatalogSyncRun,
  });
  // Confirm resolves the plan anew and refuses a blocked one, or another than the caller saw.
  async function resolveConfirmation(input: Parameters<typeof planner.resolve>[0] & { planFingerprint: string }) {
    const current = await planner.resolve(input);
    assertScopeSyncBatchPreviewCurrent(input.planFingerprint, current.preview);
    return current;
  }

  async function preview(input: {
    selection: ScopeSyncBatchSelection;
    budget?: Partial<ScopeSyncBatchBudget> | null;
    importAgain?: boolean;
    context: EventStoreContext;
  }): Promise<ScopeSyncBatchPreview> {
    const { preview: planned, plans } = await planner.resolve(input);
    return {
      ...planned,
      alreadyImportedScopes: await countCatalogSyncScopesAlreadyImported(
        deps.db,
        plans.map((plan) => plan.participationPreview),
      ),
    };
  }

  async function confirm(input: {
    selection: ScopeSyncBatchSelection;
    budget?: Partial<ScopeSyncBatchBudget> | null;
    importAgain?: boolean;
    /** When the confirmed preview was made (its `resolvedAt`). Needed to import again. */
    previewedAt?: string;
    planFingerprint: string;
    context: EventStoreContext;
  }): Promise<ScopeSyncBatchSnapshot> {
    if (input.importAgain) {
      const { planFingerprint, previewedAt, context } = input;
      if (!previewedAt || !deps.counts) throw new Error("Importing again needs its preview's time and a reservation.");
      // Before planning, so a repeated confirm is answered even when the plan has changed since. The reservation
      // looks again under its lock, which is what stops two confirms at the same moment.
      const started = await store.findImportingAgain({ planFingerprint, previewedAt, context });
      if (started) return started;
      const current = await resolveConfirmation(input);
      return create({ ...current, preview: { ...current.preview, confirmedPreviewAt: previewedAt } }, context);
    }
    // Before planning too: what the batch under way holds of the month can change its own plan. The reservation looks
    // again under its lock.
    const started = await store.findUnderWay(input.planFingerprint, input.context);
    if (started) return started;
    const current = await resolveConfirmation(input);
    const hasRefresh = current.plans.some((plan) =>
      plan.participationPreview.units.some(
        (unit) =>
          unit.selected &&
          unit.childExecutionScope !== null &&
          // Cards are linked to the Items a set has when they are read, so a settled batch does not answer for them.
          (unit.childExecutionScope.execution === "extension-set-names" ||
            cardRequestProductLine(unit.unitKey) !== null),
      ),
    );
    const settled = hasRefresh
      ? null
      : await store.findCompletedByFingerprint(current.preview.planFingerprint, input.context);
    if (settled && (await remainsSettled(settled, input.context)) && !(await holdsRecheckableConflicts(current.plans)))
      return settled;
    return create(current, input.context);
  }

  function create(
    current: Awaited<ReturnType<typeof resolveConfirmation>>,
    context: EventStoreContext,
  ): Promise<ScopeSyncBatchSnapshot> {
    return (deps.counts?.reserveBatch ?? store.create)({
      batchId: createId("job"),
      preview: current.preview,
      plans: current.plans,
      context,
    });
  }

  // A blocked candidate is checked again only when its set is, so a settled batch does not answer for it.
  async function holdsRecheckableConflicts(plans: readonly ScopeSyncBatchPlannedScope[]): Promise<boolean> {
    return catalogScopesHoldConflictedMergeCandidates(
      deps.db,
      plans
        .filter((plan) =>
          plan.participationPreview.units.some((unit) => unit.selected && catalogSyncUnitIsFreeToRepeat(unit)),
        )
        .map((plan) => plan.scopeRecordId),
    );
  }

  async function remainsSettled(batch: ScopeSyncBatchSnapshot, context: EventStoreContext): Promise<boolean> {
    const runs = await Promise.all(
      batch.units.map((unit) =>
        unit.syncRunId ? deps.getCatalogSyncRun({ syncRunId: unit.syncRunId, context }) : Promise.resolve(null),
      ),
    );
    return runs.every(
      (run) => run?.status === "completed" && run.childJobs.every((child) => child.status === "completed"),
    );
  }

  async function cancel(input: {
    batchId: string;
    context: EventStoreContext;
  }): Promise<ScopeSyncBatchSnapshot | null> {
    const batch = await store.get(input.batchId, input.context);
    if (!batch) return null;
    for (const unit of batch.units.filter((candidate) => candidate.state === "running" && candidate.syncRunId)) {
      const run = await deps.getCatalogSyncRun({ syncRunId: unit.syncRunId!, context: input.context });
      for (const child of run?.childJobs ?? []) {
        if (child.childJobId && (child.status === "queued" || child.status === "running" || child.status === "stale")) {
          try {
            await deps.cancelIntegrationJob({ jobId: child.childJobId, context: input.context });
          } catch {
            // The child may have settled concurrently; the following batch state write remains authoritative.
          }
        }
      }
    }
    const { batch: cancelled, paidImports } = deps.counts
      ? await deps.counts.cancelBatch(input.batchId, input.context)
      : { batch: await store.cancel(input.batchId, input.context), paidImports: [] };
    // No import starts for the batch from here on. One that started before, while its set was not linked to its run yet,
    // is stopped here; until it has ended, no other batch takes the set.
    for (const jobId of paidImports) {
      try {
        await deps.cancelIntegrationJob({ jobId, context: input.context });
      } catch {
        // It may have ended meanwhile.
      }
    }
    return cancelled;
  }

  return {
    quoteCounts: (input: Parameters<NonNullable<typeof deps.counts>["quoteCounts"]>[0]) => {
      if (!deps.counts) throw new Error("Count acquisition is unavailable.");
      return deps.counts.quoteCounts(input);
    },
    getCountQuote: (input: Parameters<NonNullable<typeof deps.counts>["getCountQuote"]>[0]) => {
      if (!deps.counts) throw new Error("Count acquisition is unavailable.");
      return deps.counts.getCountQuote(input);
    },
    acquireCounts: (input: Parameters<NonNullable<typeof deps.counts>["acquireCounts"]>[0]) => {
      if (!deps.counts) throw new Error("Count acquisition is unavailable.");
      return deps.counts.acquireCounts(input);
    },
    countSpend: (input: Parameters<NonNullable<typeof deps.counts>["countSpend"]>[0]) =>
      deps.counts?.countSpend(input) ?? Promise.resolve([]),
    resolveHeldSets: (input: { bytes: Uint8Array; context: EventStoreContext }) =>
      resolveHeldSetExport(deps.db, input.bytes),
    preview,
    confirm,
    get: (input: { batchId: string; context: EventStoreContext }) => store.get(input.batchId, input.context),
    cancel,
    resume: (input: { batchId: string; context: EventStoreContext }) =>
      (deps.counts?.resumeBatch ?? store.resume)(input.batchId, input.context),
    retryUnit: (input: { batchId: string; scopeRecordId: string; context: EventStoreContext }) =>
      (deps.counts?.retryBatchUnit ?? store.retryUnit)(input.batchId, input.scopeRecordId, input.context),
    processNextScopeSyncBatch: worker.processNext,
  };
}
