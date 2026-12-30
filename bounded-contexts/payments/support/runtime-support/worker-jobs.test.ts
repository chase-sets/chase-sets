import { describe, expect, it, vi } from "vitest";
import { composeWorkerJobs } from "@chase-sets/platform-runtime/worker-jobs";
import { contextManifest, module as payments } from "../../index";

const notAsked = async () => ({ asked: false, missed: 0, recorded: [], waiting: [], attention: [] });

describe("Payment reconciliation registration", () => {
  it("runs the owner scan only when registered for the profile and schedule", async () => {
    const entry = { contextName: "payments", manifest: contextManifest, module: payments };
    const scan = vi.fn(async () => ({ checked: 2, provider_operations_checked: 4 }));
    const claimScheduledRunner = vi.fn(async () => true);
    const recordScheduledRunnerCompleted = vi.fn(async () => undefined);
    type Input = Parameters<typeof payments.workerJobFactories.createPaymentsWalletFundingReconciliationRunners>[0];
    const input: Input = {
      services: {
        payments: { recordMissedDisputeReports: notAsked, payments: { scanPaymentsNeedingReconciliation: scan } },
      },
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

  it("tries waiting refund decisions ahead of the scan that submits what they reserve", async () => {
    const entry = { contextName: "payments", manifest: contextManifest, module: payments };
    type Input = Parameters<typeof payments.workerJobFactories.createPaymentsWalletFundingReconciliationRunners>[0];
    const takeUp = vi.fn(async () => 3);
    const scan = vi.fn(async () => ({ checked: 0, provider_operations_checked: 0 }));
    const recordScheduledRunnerCompleted = vi.fn(async () => undefined);
    const input: Input = {
      services: {
        payments: {
          takeUpWaitingRefundDecisions: takeUp,
          recordMissedDisputeReports: notAsked,
          payments: { scanPaymentsNeedingReconciliation: scan },
        },
      },
      config: { paymentReconciliationIntervalMs: 1000, workerId: "synthetic-worker", leaseTtlMs: 20_000 },
      controlPlane: {
        claimScheduledRunner: vi.fn(async () => true),
        recordScheduledRunnerCompleted,
      } as unknown as Input["controlPlane"],
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
    const { scheduled } = composeWorkerJobs([entry], input, "proof");
    const names = scheduled.map(({ name }) => name);
    expect(names.indexOf("payments.refund-decisions")).toBe(names.indexOf("payments.reconciliation") - 1);

    const runner = scheduled.find(({ name }) => name === "payments.refund-decisions")!;
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 3 });
    expect(scan).not.toHaveBeenCalled();
    expect(recordScheduledRunnerCompleted).toHaveBeenCalledWith({ runnerName: "payments.refund-decisions" });

    // A run that fails is not recorded as completed, and the scan goes on without it.
    recordScheduledRunnerCompleted.mockClear();
    takeUp.mockRejectedValueOnce(new Error("The database connection was lost."));
    await expect(runner.runOnce()).rejects.toThrow("The database connection was lost.");
    expect(recordScheduledRunnerCompleted).not.toHaveBeenCalled();
    await scheduled.find(({ name }) => name === "payments.reconciliation")!.runOnce();
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("looks up missed dispute reports ahead of the scan and warns when one was not recorded", async () => {
    const entry = { contextName: "payments", manifest: contextManifest, module: payments };
    type Input = Parameters<typeof payments.workerJobFactories.createPaymentsWalletFundingReconciliationRunners>[0];
    const found = { asked: true, missed: 1, recorded: ["evt_1"], waiting: [], attention: [] };
    const recordMissedDisputeReports = vi.fn(async () => found);
    const scan = vi.fn(async () => {
      throw new Error("The scan failed.");
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const input: Input = {
      services: { payments: { recordMissedDisputeReports, payments: { scanPaymentsNeedingReconciliation: scan } } },
      config: { paymentReconciliationIntervalMs: 1000, workerId: "synthetic-worker", leaseTtlMs: 20_000 },
      controlPlane: {
        claimScheduledRunner: vi.fn(async () => true),
        recordScheduledRunnerCompleted: vi.fn(async () => undefined),
      } as unknown as Input["controlPlane"],
      logger,
    };
    const runner = composeWorkerJobs([entry], input, "proof").scheduled.find(
      ({ name }) => name === "payments.reconciliation",
    )!;
    await expect(runner.runOnce()).rejects.toThrow("The scan failed.");
    expect(logger.info).toHaveBeenCalledWith(expect.any(String), {
      type: "payments.missed-dispute-reports",
      result: found,
    });
    expect(logger.warn).not.toHaveBeenCalled();

    const unclear = { ...found, attention: [{ provider_event_id: null, reason: "dispute-reports-not-listed" }] };
    recordMissedDisputeReports.mockResolvedValueOnce(unclear as never);
    await expect(runner.runOnce()).rejects.toThrow("The scan failed.");
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), {
      type: "payments.missed-dispute-reports",
      result: unclear,
    });
  });

  it("warns when a wallet funding refund waits for a person or creations were refused", async () => {
    const entry = { contextName: "payments", manifest: contextManifest, module: payments };
    type Input = Parameters<typeof payments.workerJobFactories.createPaymentsWalletFundingReconciliationRunners>[0];
    const clear = {
      checked: 1,
      attention: [],
      attentionCount: 0,
      operatorAttentionCount: 0,
      recordedAttentionCount: 0,
      operatorAttention: [],
      refusedCreations: { sinceHours: 24, total: 0, byCode: {} },
    };
    const reconcile = vi.fn(async () => clear);
    const warn = vi.fn();
    const input: Input = {
      services: { payments: { walletFunding: { reconcile } } },
      config: { paymentReconciliationIntervalMs: 1000, workerId: "synthetic-worker", leaseTtlMs: 20_000 },
      controlPlane: {
        claimScheduledRunner: vi.fn(async () => true),
        recordScheduledRunnerCompleted: vi.fn(async () => undefined),
      } as unknown as Input["controlPlane"],
      logger: { info: vi.fn(), warn, error: vi.fn() },
    };
    const runner = composeWorkerJobs([entry], input, "proof").scheduled.find(
      ({ name }) => name === "payments.wallet-funding-reconciliation",
    );
    await runner!.runOnce();
    expect(warn).not.toHaveBeenCalled();

    // A refund that is only still on its way, or a funding the pass could not finish, does not warn.
    reconcile.mockResolvedValueOnce({
      ...clear,
      attentionCount: 2,
      attention: [
        { fundingId: "wfd_1", refundId: "wfr_1", classification: "refund-pending" },
        { fundingId: "wfd_2", classification: "funding-provider-outcome-unknown" },
      ],
    } as never);
    await runner!.runOnce();
    expect(warn).not.toHaveBeenCalled();

    const operatorAttention = [
      { kind: "recorded", fundingId: "wfd_1", refundId: "wfr_1", reason: "refund_terminal_outcome_conflict" },
    ];
    reconcile.mockResolvedValueOnce({
      ...clear,
      operatorAttentionCount: 1,
      recordedAttentionCount: 1,
      operatorAttention,
    } as never);
    await runner!.runOnce();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![1]).toMatchObject({
      type: "payments.wallet-funding-refund-attention",
      operatorAttentionCount: 1,
      recordedAttentionCount: 1,
      operatorAttention,
    });

    reconcile.mockResolvedValueOnce({
      ...clear,
      refusedCreations: { sinceHours: 24, total: 2, byCode: { balance_insufficient: 2 } },
    } as never);
    await runner!.runOnce();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]![1]).toMatchObject({
      type: "payments.wallet-funding-refund-attention",
      refusedCreations: { total: 2, byCode: { balance_insufficient: 2 } },
    });
  });
});
