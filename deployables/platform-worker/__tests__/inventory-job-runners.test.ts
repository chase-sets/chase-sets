import { describe, expect, it, vi } from "vitest";
import {
  createInventoryCertificateRecordRunners,
  createInventoryCheckoutHoldExpiryRunners,
  createInventoryJobRunners,
} from "@chase-sets/inventory/server";

const config = {
  workerId: "worker_inventory_test",
  leaseTtlMs: 10_000,
  inventoryImportBatchJobLaneCount: 1,
  inventoryImportBatchJobWorkflowMaxActiveClaims: 1,
  inventoryImportBatchJobMaxActiveClaimsPerJob: 1,
} as const;

describe("inventory import draft delivery worker runner", () => {
  it("drains one delivery and emits one bounded terminal failure signal", async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const processNextImportDraftListingDelivery = vi.fn(async () => ({
      outcome: "failed" as const,
      messageId: "imr_runner_1",
      attempts: 8,
      code: "inventory-draft-conflict:unexpected-failure",
    }));
    const [runner] = createInventoryJobRunners({
      services: { inventory: { importBatches: { processNextImportDraftListingDelivery } } },
      config: config,
      logger: logger,
    });

    await expect(runner?.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect(processNextImportDraftListingDelivery).toHaveBeenCalledExactlyOnceWith();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith("Inventory draft listing delivery failed permanently.", {
      type: "inventory.import-draft-listing.delivery.failed",
      messageId: "imr_runner_1",
      attempts: 8,
      code: "inventory-draft-conflict:unexpected-failure",
    });
  });

  it("warns on a bounded transient requeue and stays silent on acceptance", async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const results = [
      {
        outcome: "requeued" as const,
        messageId: "imr_runner_2",
        attempts: 1,
        code: "inventory-draft-unavailable:consumer-unbound",
      },
      { outcome: "accepted" as const, messageId: "imr_runner_3", attempts: 1 },
    ];
    const processNextImportDraftListingDelivery = vi.fn(async () => results.shift() ?? { outcome: "idle" as const });
    const [runner] = createInventoryJobRunners({
      services: { inventory: { importBatches: { processNextImportDraftListingDelivery } } },
      config: config,
      logger: logger,
    });

    await runner?.runOnce();
    await runner?.runOnce();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith("Inventory draft listing delivery requeued.", {
      type: "inventory.import-draft-listing.delivery.requeued",
      messageId: "imr_runner_2",
      attempts: 1,
      code: "inventory-draft-unavailable:consumer-unbound",
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("goes on with the imports when a delivery can't be stored, and says so", async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const refused = new Error("connection terminated");
    const processNextImportDraftListingDelivery = vi.fn(async () => {
      throw refused;
    });
    const processNextImportBatchJob = vi.fn(async () => 2);
    const [runner] = createInventoryJobRunners({
      services: { inventory: { importBatches: { processNextImportDraftListingDelivery, processNextImportBatchJob } } },
      config: config,
      logger: logger,
    });

    await expect(runner?.runOnce()).resolves.toMatchObject({ processed: 2 });
    expect(processNextImportBatchJob).toHaveBeenCalledOnce();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "Inventory draft listing delivery stopped before it was stored.",
      {
        type: "inventory.import-draft-listing.delivery.interrupted",
        error: refused,
      },
    );
  });
});

describe("inventory checkout hold expiry worker runner", () => {
  const type = "inventory.checkout-hold-expiry";
  const setUp = (result: Record<string, unknown>) => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const controlPlane = {
      claimScheduledRunner: vi.fn(async () => true),
      recordScheduledRunnerCompleted: vi.fn(async () => undefined),
    };
    const sweepDueCheckoutHolds = vi.fn(async () => result);
    const [runner] = createInventoryCheckoutHoldExpiryRunners({
      services: { inventory: { holds: { sweepDueCheckoutHolds } } },
      controlPlane: controlPlane as never,
      logger,
    });
    return { runner: runner!, logger, controlPlane, sweepDueCheckoutHolds };
  };

  it("sweeps once a minute as the system and names what it could not end", async () => {
    const { runner, logger, controlPlane, sweepDueCheckoutHolds } = setUp({
      checked: 3,
      expired: 1,
      skipped: 1,
      problems: [{ holdId: "hld_1", detail: "TypeError" }],
    });
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 3 });
    expect(controlPlane.claimScheduledRunner).toHaveBeenCalledExactlyOnceWith({ runnerName: type, intervalMs: 60_000 });
    expect(sweepDueCheckoutHolds).toHaveBeenCalledExactlyOnceWith(
      {},
      expect.objectContaining({ audit: expect.objectContaining({ performedByUserId: "usr_identity_system" }) }),
    );
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith("A lapsed checkout hold was not ended.", {
      type,
      holdId: "hld_1",
      detail: "TypeError",
    });
    expect(logger.info).toHaveBeenCalledExactlyOnceWith("Lapsed checkout holds followed up.", {
      type,
      result: { checked: 3, expired: 1, skipped: 1 },
    });
  });

  it("stays quiet when nothing has lapsed, and is absent without Inventory", async () => {
    const { runner, logger } = setUp({ checked: 0, expired: 0, skipped: 0, problems: [] });
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(
      createInventoryCheckoutHoldExpiryRunners({ services: {}, controlPlane: {} as never, logger: logger }),
    ).toEqual([]);
  });
});

describe("inventory certificate record worker runner", () => {
  const run = async (recorded: readonly unknown[], twice: readonly unknown[]) => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const controlPlane = {
      claimScheduledRunner: vi.fn(async () => true),
      recordScheduledRunnerCompleted: vi.fn(async () => undefined),
    };
    const db = { query: vi.fn().mockResolvedValueOnce({ rows: recorded }).mockResolvedValueOnce({ rows: twice }) };
    const [runner] = createInventoryCertificateRecordRunners({
      services: { inventory: { db } },
      controlPlane: controlPlane as never,
      logger,
    });
    const result = await runner!.runOnce();
    expect(controlPlane.claimScheduledRunner).toHaveBeenCalledExactlyOnceWith({
      runnerName: "inventory.certificate-records",
      intervalMs: 3_600_000,
    });
    return { result, logger };
  };

  it("names the items that carry one certificate, each hour until somebody decided", async () => {
    const item = { accountId: "acc_1", gradingCompany: "PSA", itemIds: ["inv_1", "inv_2"] };
    const { result, logger } = await run([], [{ ...item, total: 1 }]);
    expect(result).toMatchObject({ processed: 0 });
    expect(logger.info).toHaveBeenCalledExactlyOnceWith("Certification numbers in stock were recorded.", {
      type: "inventory.certificate-records",
      result: { recorded: 0, heldTwice: 1, examples: [item] },
    });
  });

  it("stays quiet when nothing is new or held twice, and is absent without Inventory", async () => {
    expect((await run([], [])).logger.info).not.toHaveBeenCalled();
    expect(
      createInventoryCertificateRecordRunners({ services: {}, controlPlane: {} as never, logger: {} as never }),
    ).toEqual([]);
  });
});
