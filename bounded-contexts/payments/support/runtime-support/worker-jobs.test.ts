import { describe, expect, it, vi } from "vitest";
import { composeWorkerJobs } from "@chase-sets/platform-runtime/worker-jobs";
import { contextManifest, module as payments } from "../../index";

describe("Payment reconciliation registration", () => {
  it("runs the owner scan only when registered for the profile and schedule", async () => {
    const entry = { contextName: "payments", manifest: contextManifest, module: payments };
    const scan = vi.fn(async () => ({ checked: 2, provider_operations_checked: 4 }));
    const claimScheduledRunner = vi.fn(async () => true);
    const recordScheduledRunnerCompleted = vi.fn(async () => undefined);
    type Input = Parameters<typeof payments.workerJobFactories.createPaymentsWalletFundingReconciliationRunners>[0];
    const input: Input = {
      services: { payments: { payments: { scanPaymentsNeedingReconciliation: scan } } },
      config: { paymentReconciliationIntervalMs: 1000, workerId: "synthetic-worker", leaseTtlMs: 20_000 },
      controlPlane: { claimScheduledRunner, recordScheduledRunnerCompleted } as unknown as Input["controlPlane"],
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
    expect(composeWorkerJobs([entry], input, "landing").scheduled).toEqual([]);
    expect(
      composeWorkerJobs(
        [entry],
        { ...input, config: { ...input.config, paymentReconciliationIntervalMs: null } },
        "proof",
      ).scheduled,
    ).toEqual([]);
    const { scheduled } = composeWorkerJobs([entry], input, "proof");
    const runner = scheduled.find(({ name }) => name === "payments.reconciliation");
    expect(runner).toBeDefined();
    await expect(runner!.runOnce()).resolves.toMatchObject({ processed: 6 });
    expect(claimScheduledRunner).toHaveBeenCalledWith({ runnerName: "payments.reconciliation", intervalMs: 1000 });
    expect(scan).toHaveBeenCalledWith(
      { limit: 100, claimOwnerId: "synthetic-worker", claimTtlMs: 80_000 },
      expect.any(Object),
    );
    expect(recordScheduledRunnerCompleted).toHaveBeenCalledWith({ runnerName: "payments.reconciliation" });
  });
});
