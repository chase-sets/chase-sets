import { describe, expect, it, vi } from "vitest";
import { createProjectionDependencyWaitError } from "@chase-sets/bounded-context-runtime";
import type { PlatformControlPlane } from "./control-plane";
import {
  createWorkerRunnerLoop,
  type WorkerHolderLifecycleEvent,
  type WorkerLeaseEvent,
  type WorkerProjectionOperationEvent,
} from "./worker";
import { createWorkerObserver, observeProjectionPasses } from "./worker-observer";

const syntheticHolder: WorkerHolderLifecycleEvent = {
  workerId: "synthetic-worker",
  runnerName: "synthetic.holder",
  leaseIntervalId: "123e4567-e89b-42d3-a456-426614174000",
  timestamp: "2026-09-30T17:00:00.000Z",
  elapsedMs: 12.5,
  phase: "pass-end",
  passSeq: 1,
  outcome: "success",
  disposition: "retained",
  processed: 2,
};

function collectingLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function syntheticControlPlane(): PlatformControlPlane {
  const unexpectedCall = async (): Promise<never> => {
    throw new Error("Unexpected synthetic control-plane call.");
  };
  return {
    acquireLease: async (input: Parameters<PlatformControlPlane["acquireLease"]>[0]) => ({
      leaseName: input.leaseName,
      ownerId: input.ownerId,
      fencingToken: "1",
      expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
    }),
    renewLease: async () => true,
    releaseLease: async () => undefined,
    recordRunnerStatus: async () => undefined,
    bootstrap: unexpectedCall,
    heartbeatWorker: unexpectedCall,
    recordProjectionStatusSnapshot: unexpectedCall,
    listProjectionStatusSnapshots: unexpectedCall,
    listWorkerHeartbeats: unexpectedCall,
    readWorkerHeartbeatHistory: unexpectedCall,
    listRunnerStatuses: unexpectedCall,
    listLeases: unexpectedCall,
    enqueueProjectionOperation: unexpectedCall,
    claimProjectionOperation: unexpectedCall,
    recordProjectionOperationProgress: unexpectedCall,
    completeProjectionOperation: unexpectedCall,
    failProjectionOperation: unexpectedCall,
    cancelProjectionOperation: unexpectedCall,
    getProjectionOperation: unexpectedCall,
    listProjectionOperations: unexpectedCall,
    listProjectionOperationEvents: unexpectedCall,
    waitForProjectionOperationEvents: unexpectedCall,
    summarizeProjectionOperations: unexpectedCall,
    claimScheduledRunner: unexpectedCall,
    recordScheduledRunnerCompleted: unexpectedCall,
    getProjectionWakeRelayCursor: unexpectedCall,
    listProjectionWakeRelayCursors: unexpectedCall,
    advanceProjectionWakeRelayCursor: unexpectedCall,
  };
}

describe("worker observer holder lifecycle adapter", () => {
  it("forwards the existing projection snapshot to the count publisher without logger filtering", () => {
    const publish = vi.fn();
    const observer = createWorkerObserver(collectingLogger(), "synthetic-worker", "synthetic-group", publish);
    const status = {
      targetContextName: "synthetic-context",
      projectionName: "synthetic-projection",
      blockedStreamCount: 1,
      poisonEventCount: 0,
    } as Parameters<NonNullable<typeof observer.projectionStatusObserved>>[0];
    observer.projectionStatusObserved?.(status);
    expect(publish).toHaveBeenCalledExactlyOnceWith(status);
    expect(createWorkerObserver(collectingLogger(), "synthetic-worker").projectionStatusObserved).toBeUndefined();
  });
  it("emits the allowlisted holder lifecycle log shape", () => {
    const logger = collectingLogger();
    const observer = createWorkerObserver(logger, "synthetic-worker", "synthetic-projections");
    observer.holderLifecycle?.(syntheticHolder);
    expect(logger.info.mock.calls).toEqual([
      [
        "Worker runner holder lifecycle.",
        {
          type: "worker.runner.holder_lifecycle",
          workerKind: "synthetic-worker",
          runnerGroup: "synthetic-projections",
          ...syntheticHolder,
        },
      ],
    ]);
    expect(logger.debug).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("omits secret and payload fields from holder logs", () => {
    const logger = collectingLogger();
    const observer = createWorkerObserver(logger, "synthetic-worker", "synthetic-projections");
    observer.holderLifecycle?.({
      ...syntheticHolder,
      fencingToken: "synthetic-secret-token",
      error: new Error("synthetic-secret-error"),
      payload: { privateData: "synthetic-private-data" },
      lease: { fencingToken: "synthetic-secret-lease" },
    } as unknown as WorkerHolderLifecycleEvent);
    expect(logger.info.mock.calls).toEqual([
      [
        "Worker runner holder lifecycle.",
        {
          type: "worker.runner.holder_lifecycle",
          workerKind: "synthetic-worker",
          runnerGroup: "synthetic-projections",
          ...syntheticHolder,
        },
      ],
    ]);
  });

  it("drops malformed lifecycle fields at every rejection branch", () => {
    const logger = collectingLogger();
    const observer = createWorkerObserver(logger, "synthetic-worker", "synthetic-projections");
    const malformed: unknown[] = [
      null,
      { ...syntheticHolder, workerId: "synthetic worker" },
      { ...syntheticHolder, runnerName: "synthetic/holder" },
      { ...syntheticHolder, leaseIntervalId: 1 },
      { ...syntheticHolder, leaseIntervalId: "synthetic-not-a-uuid" },
      { ...syntheticHolder, timestamp: 0 },
      { ...syntheticHolder, timestamp: "2026-09-30T17:00:00.000+00:00" },
      { ...syntheticHolder, timestamp: "2026-09-30T17:00:00.000" },
      { ...syntheticHolder, timestamp: "2026-99-30T17:00:00.000Z" },
      { ...syntheticHolder, timestamp: "2026-02-30T17:00:00.000Z" },
      { ...syntheticHolder, elapsedMs: -1 },
      { ...syntheticHolder, elapsedMs: Number.NaN },
      { ...syntheticHolder, phase: "pass-start", passSeq: 0 },
      { ...syntheticHolder, phase: "run-start", passSeq: 1.5 },
      { ...syntheticHolder, phase: "run-end", outcome: "unknown" },
      { ...syntheticHolder, outcome: "unknown" },
      { ...syntheticHolder, disposition: "unknown" },
      { ...syntheticHolder, processed: -1 },
      { ...syntheticHolder, processed: 1.5 },
      { ...syntheticHolder, phase: "lost", reason: "idle" },
      { ...syntheticHolder, phase: "released", reason: "unknown" },
      { ...syntheticHolder, phase: "release-failed", reason: "unknown" },
      { ...syntheticHolder, phase: "unknown" },
    ];
    for (const event of malformed) {
      observer.holderLifecycle?.(event as WorkerHolderLifecycleEvent);
      expect(logger.info, JSON.stringify(event)).not.toHaveBeenCalled();
    }
    for (const [kind, group] of [
      ["synthetic worker", "synthetic-projections"],
      ["synthetic-worker", "synthetic/group"],
    ]) {
      createWorkerObserver(logger, kind!, group).holderLifecycle?.(syntheticHolder);
      expect(logger.info).not.toHaveBeenCalled();
    }
    expect(logger.debug).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("preserves every existing observer mapping and completion log level", () => {
    const logger = collectingLogger();
    const observer = createWorkerObserver(logger, "synthetic-worker", "synthetic-group");
    const lease: WorkerLeaseEvent = {
      workerId: "synthetic-worker",
      runnerName: "synthetic.job",
      runnerKind: "job",
      leaseName: "job:synthetic.job",
      ownerId: "synthetic-owner",
      fencingToken: "synthetic-token",
    };
    const error = new Error("synthetic failure");
    const operation: WorkerProjectionOperationEvent = {
      operationId: "synthetic-operation",
      operationKind: "rebuild-projection-group",
      operationState: "running",
      workerId: "synthetic-worker",
      ownerId: "synthetic-owner",
      fencingToken: "synthetic-token",
      contextName: "synthetic-context",
      projectionName: "synthetic-projection",
      projectionKey: "synthetic-context.synthetic-projection",
      streamId: "synthetic-stream",
    };
    const cases = [
      {
        level: "debug",
        message: "Worker runner lease missed.",
        type: "worker.runner.lease_missed",
        event: lease,
        emit: () => observer.leaseMissed?.(lease),
      },
      {
        level: "warn",
        message: "Worker runner lease renewal failed.",
        type: "worker.runner.lease_renew_failed",
        event: { ...lease, error },
        emit: () => observer.leaseRenewFailed?.({ ...lease, error }),
      },
      {
        level: "info",
        message: "Worker runner completed.",
        type: "worker.runner.completed",
        event: { ...lease, processed: 1 },
        emit: () => observer.runnerCompleted?.({ ...lease, processed: 1 }),
      },
      {
        level: "debug",
        message: "Worker runner completed.",
        type: "worker.runner.completed",
        event: { ...lease, processed: 0 },
        emit: () => observer.runnerCompleted?.({ ...lease, processed: 0 }),
      },
      {
        level: "info",
        message: "Worker runner completed.",
        type: "worker.runner.completed",
        event: { ...lease, processed: 0, state: "degraded" },
        emit: () => observer.runnerCompleted?.({ ...lease, processed: 0, state: "degraded" }),
      },
      {
        level: "error",
        message: "Worker runner failed.",
        type: "worker.runner.failed",
        event: { ...lease, error },
        emit: () => observer.runnerFailed?.({ ...lease, error }),
      },
      {
        level: "info",
        message: "Projection operation started.",
        type: "projection.operation.started",
        event: operation,
        emit: () => observer.projectionOperationStarted?.(operation),
      },
      {
        level: "info",
        message: "Projection operation completed.",
        type: "projection.operation.completed",
        event: { ...operation, operationState: "succeeded" },
        emit: () => observer.projectionOperationCompleted?.({ ...operation, operationState: "succeeded" }),
      },
      {
        level: "error",
        message: "Projection operation failed.",
        type: "projection.operation.failed",
        event: { ...operation, operationState: "failed", error },
        emit: () => observer.projectionOperationFailed?.({ ...operation, operationState: "failed", error }),
      },
    ] as const;
    for (const entry of cases) {
      Object.values(logger).forEach((log) => log.mockClear());
      entry.emit();
      for (const [level, log] of Object.entries(logger)) {
        expect(log.mock.calls, entry.type).toEqual(
          level === entry.level
            ? [
                [
                  entry.message,
                  { type: entry.type, workerKind: "synthetic-worker", runnerGroup: "synthetic-group", ...entry.event },
                ],
              ]
            : [],
        );
      }
    }
  });

  describe("log level of a holder's lifecycle", () => {
    const at = (second: number) => new Date(Date.UTC(2026, 8, 30, 17, 0, second)).toISOString();
    type Step = Partial<Record<"outcome" | "disposition" | "reason" | "leaseIntervalId", string>> &
      Readonly<{ phase: WorkerHolderLifecycleEvent["phase"]; processed?: number; elapsedMs?: number }>;
    const observe = (steps: readonly Step[]) => {
      const lines: string[] = [];
      const timestamps: unknown[] = [];
      const write = (level: string) => (_message: string, fields?: Readonly<Record<string, unknown>>) => {
        lines.push(`${level} ${String(fields?.phase)}`);
        timestamps.push(fields?.timestamp);
      };
      const observer = createWorkerObserver(
        { debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error") },
        "synthetic-worker",
      );
      steps.forEach((step, second) => {
        const { workerId, runnerName, leaseIntervalId, elapsedMs } = syntheticHolder;
        const common = { workerId, runnerName, leaseIntervalId, elapsedMs, timestamp: at(second), passSeq: 1 };
        observer.holderLifecycle?.({ ...common, ...step } as WorkerHolderLifecycleEvent);
      });
      return { lines, timestamps };
    };
    const pass = (outcome: string, processed?: number, disposition = "retained"): readonly Step[] => [
      { phase: "pass-start" },
      { phase: "run-start" },
      { phase: "run-end", outcome },
      { phase: "pass-end", outcome, disposition, ...(processed === undefined ? {} : { processed }) },
    ];
    const passLines = (level: string) =>
      ["pass-start", "run-start", "run-end", "pass-end"].map((phase) => `${level} ${phase}`);
    const acquired = { phase: "acquired" } as const;
    const released = { phase: "released", reason: "idle" } as const;

    it("is debug for a lease whose passes found nothing to do", () => {
      expect(observe([acquired, ...pass("success", 0), ...pass("success", 0), released]).lines).toEqual([
        "debug acquired",
        ...passLines("debug"),
        ...passLines("debug"),
        "debug released",
      ]);
    });

    it("is info for a pass that worked, with every line since the lease was taken at the time it happened", () => {
      const { lines, timestamps } = observe([acquired, ...pass("success", 3), released]);
      expect(lines).toEqual(["info acquired", ...passLines("info"), "info released"]);
      expect(timestamps).toEqual([0, 1, 2, 3, 4, 5].map(at));
    });

    it("is decided for each pass of a lease that is kept", () => {
      const idle = pass("success", 0);
      expect(observe([acquired, ...idle, ...pass("success", 1), ...idle, released]).lines).toEqual([
        "debug acquired",
        ...passLines("debug"),
        ...passLines("info"),
        ...passLines("debug"),
        "info released",
      ]);
    });

    it.each([
      [4_999, "debug"],
      [5_000, "info"],
    ])("of a pass that found nothing in %i ms is %s", (took, level) => {
      // The lease was taken long before this pass began.
      const [start, ...rest] = pass("success", 0).map((step, index) => ({
        ...step,
        elapsedMs: 60_000 + (index < 2 ? 0 : took),
      }));
      const lines = observe([acquired, start!, ...rest]).lines;
      expect(lines).toEqual([`${level} acquired`, ...passLines(level)]);
    });

    it.each(["error", "cancelled", "lease-lost"])("is info for a pass that ended with %s", (outcome) => {
      expect(observe([acquired, ...pass(outcome, undefined, "release-pending")]).lines).toEqual([
        "info acquired",
        ...passLines("info"),
      ]);
    });

    it("is info for a lease lost during or after a pass", () => {
      const lost = { phase: "lost", reason: "renewal-loss" } as const;
      expect(observe([acquired, { phase: "pass-start" }, { phase: "run-start" }, lost]).lines).toEqual([
        "info acquired",
        "info pass-start",
        "info run-start",
        "info lost",
      ]);
      expect(observe([acquired, ...pass("success", 0), lost]).lines.at(-1)).toBe("info lost");
    });

    it("is info for a lease that could not be released", () => {
      const failed = { phase: "release-failed", reason: "idle" } as const;
      expect(observe([acquired, ...pass("success", 0), failed]).lines.at(-1)).toBe("info release-failed");
    });

    it("keeps two leases apart and nothing of one that has ended", () => {
      const leaseIntervalId = "223e4567-e89b-42d3-a456-426614174000";
      const other = [acquired, ...pass("success", 0), released].map((step) => ({ ...step, leaseIntervalId }));
      const both = observe([acquired, other[0]!, ...pass("success", 1), ...other.slice(1), released, released]);
      expect(both.lines).toEqual([
        "info acquired",
        ...passLines("info"),
        "debug acquired",
        ...passLines("debug"),
        "debug released",
        "info released",
        // A line of a lease this observer does not know is never held back.
        "info released",
      ]);
    });
  });

  it("logs the real loop's waiting pass at info level and its idle pass at debug level", async () => {
    const logger = collectingLogger();
    const idle = vi.fn(async () => ({ processed: 0, lastGlobalPosition: "0" as never }));
    const waiting = vi.fn(async () => {
      throw createProjectionDependencyWaitError("synthetic facts have not applied evt_1 yet.", "evt_1");
    });
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane: syntheticControlPlane(),
      runners: [
        { name: "synthetic.idle", kind: "projection-group", runOnce: idle },
        { name: "synthetic.waiting", kind: "projection-group", runOnce: waiting },
      ],
      maxConcurrentRunners: 2,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      pollIntervalMs: 5,
      observer: createWorkerObserver(logger, "synthetic-worker"),
      onError: () => undefined,
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(idle.mock.calls.length).toBeGreaterThanOrEqual(2));
      await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
    } finally {
      await loop.stop();
    }
    const phases = (log: typeof logger.info, runnerName: string) =>
      log.mock.calls
        .map(([, fields]) => fields as Record<string, unknown>)
        .filter((fields) => fields.type === "worker.runner.holder_lifecycle" && fields.runnerName === runnerName)
        .map((fields) => fields.phase);
    expect(phases(logger.info, "synthetic.waiting").slice(0, 5)).toEqual([
      "acquired",
      "pass-start",
      "run-start",
      "run-end",
      "pass-end",
    ]);
    expect(phases(logger.debug, "synthetic.waiting")).toEqual([]);
    expect(phases(logger.debug, "synthetic.idle")).toContain("pass-end");
    expect(phases(logger.info, "synthetic.idle")).toEqual([]);
  });

  it("isolates a throwing logger while the real worker loop keeps running", async () => {
    const failure = new Error("synthetic logger failure");
    const throwing = vi.fn((_message: string, fields?: Readonly<Record<string, unknown>>) => {
      if (fields?.type === "worker.runner.holder_lifecycle") throw failure;
    });
    const logger = { ...collectingLogger(), debug: throwing, info: throwing };
    const observer = createWorkerObserver(logger, "synthetic-worker", "synthetic-group");
    const controlPlane = syntheticControlPlane();
    const runOnce = vi.fn(async () => ({ processed: 0, lastGlobalPosition: "0" as never }));
    const onError = vi.fn();
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane,
      runners: [{ name: "synthetic.holder", kind: "projection-group", runOnce }],
      maxConcurrentRunners: 1,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      pollIntervalMs: 5,
      observer,
      onError,
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(runOnce.mock.calls.length).toBeGreaterThanOrEqual(2));
    } finally {
      await loop.stop();
    }
    expect(throwing.mock.calls.length).toBeGreaterThan(1);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure, expect.objectContaining({ name: "synthetic.holder" }));
    expect(loop.status().stopped).toBe(true);
  });
});

describe("projection pass observer", () => {
  it("records how a projection group's passes start and end, and nothing for a job or a lease held elsewhere", async () => {
    const steps: Record<string, string[]> = {};
    const forwarded = vi.fn();
    const pass = { processed: 0, lastGlobalPosition: "0" as never };
    const retried = vi.fn(async () => pass).mockRejectedValueOnce(new Error("synthetic failure"));
    const leases = syntheticControlPlane();
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane: {
        ...leases,
        acquireLease: async (input) => (input.leaseName.includes("elsewhere") ? null : leases.acquireLease(input)),
      },
      runners: [
        { name: "synthetic.retried", kind: "projection-group", runOnce: retried },
        {
          name: "synthetic.hung",
          kind: "projection-group",
          runOnce: (context) =>
            new Promise((resolve) => context!.signal!.addEventListener("abort", () => resolve(pass), { once: true })),
        },
        { name: "synthetic.elsewhere", kind: "projection-group", runOnce: async () => pass },
        { name: "synthetic.job", kind: "job", runOnce: async () => pass },
      ],
      maxConcurrentRunners: 4,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      pollIntervalMs: 5,
      observer: observeProjectionPasses({ holderLifecycle: forwarded }, (runnerName, step) =>
        (steps[runnerName] ??= []).push(step),
      ),
      onError: () => {},
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(steps["synthetic.retried"]?.length).toBeGreaterThanOrEqual(4));
      expect(steps["synthetic.retried"]!.slice(0, 4)).toEqual(["started", "failed", "started", "completed"]);
      expect(steps["synthetic.hung"]).toEqual(["started"]);
      expect(Object.keys(steps).sort()).toEqual(["synthetic.hung", "synthetic.retried"]);
      expect(forwarded).toHaveBeenCalled();
    } finally {
      await loop.stop();
    }
  });
});
