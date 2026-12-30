import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  RowLeaseContendedError,
  RowLeaseLostError,
  RowLeaseWaitTimeoutError,
} from "@chase-sets/event-core-postgres/row-lease";
import type { CatalogSyncRun } from "../../source-observations/api/runtime";
import failureDiagnostics from "../../source-observations/read-model/sync-run-status-native/tests/fixtures/failure-diagnostic.json";
import { scopeSyncBatchStatusFromUnits } from "../domain/batch";
import { createScopeSyncBatchWorker, type ClaimedScopeSyncBatchUnit } from "./worker";

const context: EventStoreContext = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
};
const syntheticResponseMarker = "SYNTHDATA";

function claim(overrides: Partial<ClaimedScopeSyncBatchUnit> = {}): ClaimedScopeSyncBatchUnit {
  const scopeRecordId = overrides.scopeRecordId ?? "scope-1";
  const scope: ClaimedScopeSyncBatchUnit["plan"]["scope"] = {
    scopeVersion: "catalog-sync-scope-v2",
    productDomain: "pokemon",
    reference: { kind: "expansion", scopeRecordId },
  };
  return {
    batchId: "batch-1",
    scopeRecordId,
    state: "queued",
    syncRunId: null,
    budget: {
      maxScopesPerTurn: 1,
      defaultProviderConcurrency: 1,
      providerConcurrency: {},
      providerRequestLimits: {},
      creditedProviderRequestLimits: {},
      providerFailureThreshold: 3,
    },
    context,
    plan: {
      scopeRecordId,
      scopeRecordVersion: "v1",
      mappingVersions: [],
      profileVersions: [],
      providerKeys: ["tcgdex"],
      providerUnitCount: 1,
      estimatedRequestCount: 1,
      creditedProviderRequestEstimates: {},
      scope,
      participationPreview: {
        previewVersion: "catalog-sync-provider-participation-preview-v1",
        scope,
        status: "ready",
        startAllowed: true,
        units: [],
        estimate: {
          totalEstimatedRequestCount: 1,
          estimateState: "estimated",
          estimateReason: null,
          creditConsumingProviders: [],
        },
        blockers: [],
        explanation: "ready",
      },
      blockers: [],
    },
    ...overrides,
  };
}

function run(status: CatalogSyncRun["status"]): CatalogSyncRun {
  return {
    syncRunId: "run-1",
    scope: claim().plan.scope,
    status,
    progress: {
      childJobs: { total: 1, queued: 0, running: 0, completed: 1, partial: 0, failed: 0, cancelled: 0, stale: 0 },
      providerTargets: { completed: 1, total: 1 },
    },
    selectedUnits: [],
    childJobs: [],
    consistency: {
      duplicateSubmissionPolicy: "reuse-active-sync-run" as const,
      childScopePolicy: "deterministic-from-provider-participation-preview" as const,
      profileSnapshotPolicy: "selected-active-provider-units-snapshotted-at-enqueue" as const,
      childRetryResumeCancelPolicy: "delegated-to-provider-import-jobs" as const,
      partialFailurePolicy: "visible-per-provider-child-job" as const,
    },
    preview: claim().plan.participationPreview,
    errorMessage: status === "failed" ? "provider failed" : null,
    createdAt: "2026-07-14T00:00:00.000Z",
    updatedAt: "2026-07-14T00:00:00.000Z",
  };
}

describe("Scope Sync Batch worker", () => {
  it.each([
    new RowLeaseLostError("fanout"),
    new RowLeaseContendedError("fanout"),
    new RowLeaseWaitTimeoutError("fanout"),
  ])("leaves a transient fanout refusal eligible for reclaim: %s", async (error) => {
    const current = claim({ state: "running", attemptCount: 1 });
    const repository = {
      claimNext: vi.fn().mockResolvedValue(current),
      recordTerminal: vi.fn(),
      recordRunning: vi.fn(),
    };
    const enqueueCatalogSyncRun = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(run("running"));
    const worker = createScopeSyncBatchWorker({ repository, enqueueCatalogSyncRun, getCatalogSyncRun: vi.fn() });
    const turn = { claimOwnerId: "worker-1", claimTtlMs: 30_000 };
    await expect(worker.processNext(turn)).resolves.toBe(1);
    expect(repository.recordTerminal).not.toHaveBeenCalled();
    expect(repository.recordRunning).not.toHaveBeenCalled();
    await expect(worker.processNext(turn)).resolves.toBe(1);
    expect(enqueueCatalogSyncRun.mock.calls[1]).toEqual(enqueueCatalogSyncRun.mock.calls[0]);
    expect(repository.recordRunning).toHaveBeenCalledOnce();
  });

  it("warns once without logging claim or error details when an active fanout loses ownership", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const worker = createScopeSyncBatchWorker({
        repository: { claimNext: vi.fn().mockResolvedValue(claim()), recordTerminal: vi.fn(), recordRunning: vi.fn() },
        enqueueCatalogSyncRun: vi.fn().mockRejectedValue(new RowLeaseLostError("internal_lease_table")),
        getCatalogSyncRun: vi.fn(),
      });
      await worker.processNext({ claimOwnerId: "worker-1", claimTtlMs: 30_000 });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "[catalog] Scope Sync fanout lost its lease; leaving the claim for recovery.",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("enqueues one Scope Sync Run in one bounded turn", async () => {
    const recordRunning = vi.fn();
    const repository = {
      claimNext: vi.fn().mockResolvedValueOnce(claim()).mockResolvedValueOnce(null),
      recordRunning,
      recordTerminal: vi.fn(),
    };
    const worker = createScopeSyncBatchWorker({
      repository,
      enqueueCatalogSyncRun: vi.fn().mockResolvedValue(run("running")),
      getCatalogSyncRun: vi.fn(),
    });
    await expect(worker.processNext({ claimOwnerId: "worker-1", claimTtlMs: 30_000 })).resolves.toBe(1);
    expect(recordRunning).toHaveBeenCalledWith(expect.objectContaining({ syncRunId: "run-1" }));
    expect(repository.recordTerminal).not.toHaveBeenCalled();
  });

  it("reconciles restart-surviving running units without re-enqueue", async () => {
    const repository = {
      claimNext: vi
        .fn()
        .mockResolvedValueOnce(claim({ state: "running", syncRunId: "run-1" }))
        .mockResolvedValueOnce(null),
      recordRunning: vi.fn(),
      recordTerminal: vi.fn(),
    };
    const enqueue = vi.fn();
    const worker = createScopeSyncBatchWorker({
      repository,
      enqueueCatalogSyncRun: enqueue,
      getCatalogSyncRun: vi.fn().mockResolvedValue(run("completed")),
    });
    await worker.processNext({ claimOwnerId: "replacement-worker", claimTtlMs: 30_000 });
    expect(enqueue).not.toHaveBeenCalled();
    expect(repository.recordTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ state: "completed", errorMessage: null }),
    );
  });

  it.each(failureDiagnostics)("reconciles a partial child with $diagnostic", async (fixture) => {
    const { providerKey = "mtgjson", runError, linkError, jobError, transportReason, expected } = fixture;
    const partialRun = run("partial");
    const scope = { provider: providerKey, setName: "TSP" };
    const reason =
      transportReason ?? (await new Response(syntheticResponseMarker).json().catch((error) => error.message));
    if (transportReason === null) expect(reason).toContain(syntheticResponseMarker);
    const child: CatalogSyncRun["childJobs"][number] = {
      providerKey,
      unitKey:
        providerKey === "scrydex"
          ? "scrydex:lorcana:single-card:source-observation-import"
          : "mtgjson:mtg:single-card:reference-data",
      profileKey: "mtg-single-card",
      profileVersion: "v1",
      displayName: "MTGJSON",
      childExecutionScope: scope,
      childJobId: "job-child",
      syncRunLinkState: "attached-to-child-payload",
      errorMessage: linkError ?? null,
      status: "partial",
      job: {
        jobId: "job-child",
        syncRunId: partialRun.syncRunId,
        action: "import",
        scope,
        profileSnapshot: null,
        reapplyProfileMode: null,
        status: "completed",
        operatorStatus: "partial",
        consistency: {
          duplicateSubmissionPolicy: "reuse-active-job",
          profileSnapshotPolicy: "snapshotted-at-enqueue",
          retryResumePolicy: "skip-completed-outcomes",
          partialFailurePolicy: "mixed-outcomes",
          workUnitClaimPolicy: "leased-job-turns",
        },
        progress: { phase: "completed", completed: 1, total: 1, currentName: null, status: null },
        result: {
          requested: 1,
          imported: 0,
          observed: 0,
          reapplied: 0,
          skipped: 0,
          failed: 1,
          outcomes: [
            {
              providerKey,
              languageCode: "en",
              expansionId: "TSP",
              status: "failed",
              observed: 0,
              reapplied: 0,
              reason,
            },
          ],
        },
        errorMessage: jobError ?? null,
        createdAt: partialRun.createdAt,
        startedAt: partialRun.createdAt,
        completedAt: partialRun.updatedAt,
        updatedAt: partialRun.updatedAt,
      },
    };
    const repository = {
      claimNext: vi
        .fn()
        .mockResolvedValueOnce(claim({ state: "running", syncRunId: "run-1" }))
        .mockResolvedValueOnce(null),
      recordRunning: vi.fn(),
      recordTerminal: vi.fn(),
    };
    const enqueueCatalogSyncRun = vi.fn();
    const worker = createScopeSyncBatchWorker({
      repository,
      enqueueCatalogSyncRun,
      getCatalogSyncRun: vi.fn().mockResolvedValue({
        ...partialRun,
        errorMessage: runError ?? null,
        childJobs: [child],
      }),
    });
    await worker.processNext({ claimOwnerId: "worker-1", claimTtlMs: 30_000 });
    expect(enqueueCatalogSyncRun).not.toHaveBeenCalled();
    expect(repository.recordTerminal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        state: "failed",
        errorMessage: expected,
      }),
    );
  });

  it("completes both scopes after their existing runs finish without starting either twice", async () => {
    const first = claim();
    const second = claim({ scopeRecordId: "scope-2" });
    const repository = {
      claimNext: vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce({ ...first, state: "running", syncRunId: "run-1" })
        .mockResolvedValueOnce(second)
        .mockResolvedValueOnce({ ...second, state: "running", syncRunId: "run-2" })
        .mockResolvedValueOnce({ ...second, state: "running", syncRunId: "run-2" }),
      recordRunning: vi.fn(),
      recordTerminal: vi.fn(),
    };
    const enqueueCatalogSyncRun = vi
      .fn()
      .mockResolvedValueOnce(run("queued"))
      .mockResolvedValueOnce({ ...run("queued"), syncRunId: "run-2" });
    const worker = createScopeSyncBatchWorker({
      repository,
      enqueueCatalogSyncRun,
      getCatalogSyncRun: vi
        .fn()
        .mockResolvedValueOnce(run("completed"))
        .mockResolvedValueOnce({ ...run("running"), syncRunId: "run-2" })
        .mockResolvedValueOnce({ ...run("completed"), syncRunId: "run-2" }),
    });
    const turn = { claimOwnerId: "worker-1", claimTtlMs: 30_000 };
    for (let step = 0; step < 4; step++) await worker.processNext(turn);
    expect(repository.recordTerminal).toHaveBeenCalledExactlyOnceWith({
      claim: { ...first, state: "running", syncRunId: "run-1" },
      state: "completed",
      errorMessage: null,
    });

    await worker.processNext(turn);
    expect(enqueueCatalogSyncRun).toHaveBeenCalledTimes(2);
    expect(enqueueCatalogSyncRun).toHaveBeenNthCalledWith(1, {
      scope: first.plan.scope,
      context,
      creditLimitBatchId: "batch-1",
    });
    expect(enqueueCatalogSyncRun).toHaveBeenNthCalledWith(2, {
      scope: second.plan.scope,
      context,
      creditLimitBatchId: "batch-1",
    });
    expect(repository.recordTerminal).toHaveBeenLastCalledWith({
      claim: { ...second, state: "running", syncRunId: "run-2" },
      state: "completed",
      errorMessage: null,
    });
    expect(scopeSyncBatchStatusFromUnits(repository.recordTerminal.mock.calls.map(([unit]) => unit.state))).toBe(
      "completed",
    );
  });

  it("tells the sync run since when a batch that imports again counts an import as new", async () => {
    const again = claim({ importAgainSince: "2026-12-28T10:00:00.000Z" });
    const enqueueCatalogSyncRun = vi.fn().mockResolvedValue(run("running"));
    const worker = createScopeSyncBatchWorker({
      repository: {
        claimNext: vi.fn().mockResolvedValueOnce(again),
        recordRunning: vi.fn(),
        recordTerminal: vi.fn(),
      },
      enqueueCatalogSyncRun,
      getCatalogSyncRun: vi.fn(),
    });

    await worker.processNext({ claimOwnerId: "worker-1", claimTtlMs: 30_000 });
    expect(enqueueCatalogSyncRun).toHaveBeenCalledExactlyOnceWith({
      scope: again.plan.scope,
      context,
      importAgainSince: "2026-12-28T10:00:00.000Z",
      creditLimitBatchId: "batch-1",
    });
  });

  it.each([
    ["alone", [], "This import takes 5 Scrydex requests, and 1 are left this month."],
    [
      "beside a provider that failed",
      [{ providerKey: "tcgdex", unitKey: "cards", status: "failed", childJobId: "job-1", errorMessage: null }],
      "Scope Sync Run ended failed: scrydex / paid (failed).",
    ],
  ])("says why a paid import was refused %s", async (_case, others, errorMessage) => {
    const refused = {
      providerKey: "scrydex",
      unitKey: "paid",
      status: "failed",
      childJobId: null,
      job: null,
      errorMessage: "This import takes 5 Scrydex requests, and 1 are left this month.",
    };
    const repository = {
      claimNext: vi.fn().mockResolvedValueOnce(claim()),
      recordRunning: vi.fn(),
      recordTerminal: vi.fn(),
    };
    const worker = createScopeSyncBatchWorker({
      repository,
      enqueueCatalogSyncRun: vi
        .fn()
        .mockResolvedValue({
          ...run("failed"),
          childJobs: [refused, ...others] as unknown as CatalogSyncRun["childJobs"],
        }),
      getCatalogSyncRun: vi.fn(),
    });

    await worker.processNext({ claimOwnerId: "worker-1", claimTtlMs: 30_000 });
    expect(repository.recordTerminal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ state: "failed", errorMessage }),
    );
  });

  it("processes no more than the configured scopes per worker turn", async () => {
    const boundedClaim = claim({
      budget: { ...claim().budget, maxScopesPerTurn: 2 },
    });
    const repository = {
      claimNext: vi
        .fn()
        .mockResolvedValueOnce(boundedClaim)
        .mockResolvedValueOnce(claim({ ...boundedClaim, scopeRecordId: "scope-2" })),
      recordRunning: vi.fn(),
      recordTerminal: vi.fn(),
    };
    const worker = createScopeSyncBatchWorker({
      repository,
      enqueueCatalogSyncRun: vi.fn().mockResolvedValue(run("running")),
      getCatalogSyncRun: vi.fn(),
    });

    await expect(worker.processNext({ claimOwnerId: "worker-1", claimTtlMs: 30_000 })).resolves.toBe(2);
    expect(repository.claimNext).toHaveBeenCalledTimes(2);
  });
});
