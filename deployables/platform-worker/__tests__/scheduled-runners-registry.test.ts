import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerJobInput, WorkerJobRegistry } from "@chase-sets/platform-runtime/worker-jobs";
import { composeWorkerJobs } from "@chase-sets/platform-runtime/worker-jobs";
import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import type { GoogleShoppingSyncServices } from "@chase-sets/discovery/server";
import type { PlatformWorkerConfig } from "../src/config";
import { workerContextRegistry } from "../src/context-registry";
import { createPlatformWorkerJobComposition } from "../src/worker-job-composition";
import baseline from "./fixtures/pre-registry-runner-census.json" with { type: "json" };
import { censusInput, censusRetention } from "./runner-census-test-support";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
type Input = WorkerJobInput<PlatformWorkerConfig>;
type Registry = WorkerJobRegistry<Input>;
const registry: Registry = workerContextRegistry;
const recoveryRunner = {
  name: "pricing.evaluated-decision-recovery",
  lease: "job:pricing.evaluated-decision-recovery",
  intervalMs: 60_000,
};
const sellerSetupRunner = {
  name: "channels.ebay-seller-setup-reconciliation",
  lease: "job:channels.ebay-seller-setup-reconciliation",
  intervalMs: null,
};
const ebayOrdersRunner = {
  name: "channels-ebay-orders",
  lease: "job:channels-ebay-orders",
  intervalMs: 60_000,
};
const supportReturnLabelRunner = {
  name: "fulfillment.support-return-labels",
  lease: "job:fulfillment.support-return-labels",
  intervalMs: 5_000,
};
const channelLabelPurchaseRunner = {
  name: "fulfillment.channel-label-purchase-reconciliation",
  lease: "job:fulfillment.channel-label-purchase-reconciliation",
  intervalMs: 300_000,
};
const carrierEventRetryRunner = {
  name: "fulfillment.carrier-event-retry",
  lease: "job:fulfillment.carrier-event-retry",
  intervalMs: 300_000,
};
const pricingMaintenanceRunners = [
  "pricing.market-estimates-closer",
  "pricing.demand-curve-closer",
  "pricing.repricing-drift-sweep",
  "pricing.repricing-activity-digest",
  "pricing.forecast-grading",
].map((name) => ({ name, lease: `job:${name}`, intervalMs: 43_210 }));
const displayIdentityRunner = {
  name: "catalog.display-identity-recompute",
  lease: "job:catalog.display-identity-recompute",
  intervalMs: 60_000,
};
const productMeasureSweepRunner = {
  name: "catalog.product-measure-sweep",
  lease: "job:catalog.product-measure-sweep",
  intervalMs: 60_000,
};
const checkoutHoldExpiryRunner = {
  name: "inventory.checkout-hold-expiry",
  lease: "job:inventory.checkout-hold-expiry",
  intervalMs: 60_000,
};
const sessionClosureRunner = {
  name: "auth.session-closure-recovery",
  lease: "job:auth.session-closure-recovery",
  intervalMs: 60_000,
};
const refundedOrderRunner = {
  name: "ordering.refunded-order-cancellation",
  lease: "job:ordering.refunded-order-cancellation",
  intervalMs: 60_000,
};
const interruptedOrderRunner = {
  name: "ordering.interrupted-order-release",
  lease: "job:ordering.interrupted-order-release",
  intervalMs: 60_000,
};
// The one-time repair of Products on legacy rejected import rows finished, so it left the registry.
const retiredRunners = new Set([
  "inventory.import-product-resolution-maintenance.enqueue",
  "job:inventory.import-product-resolution-maintenance.lane-1",
]);
type RunnerCensus = Record<
  keyof (typeof baseline.profiles)["proof:enabled"] | "outbound-jobs",
  { name: string; lease: string; intervalMs: number | null }[]
>;
function expectedCensus(profile: "landing" | "proof" | "public", enabled = true) {
  const recorded = structuredClone(baseline.profiles[`${profile}:${enabled ? "enabled" : "disabled"}`]);
  // Only the jobs that promote cards kept a setting for their lanes.
  for (const group of ["jobs", "inventory-jobs"] as const)
    recorded[group] = recorded[group].filter(
      ({ name }) => !name.endsWith(".lane-2") || name.startsWith("job:catalog.source-observation-bulk-jobs."),
    );
  // The lanes that send listing changes left the group of the long jobs for one of their own.
  const sends = ({ name }: { name: string }) => name.startsWith("job:channels.outbound-operations.");
  const expected: RunnerCensus = {
    ...recorded,
    jobs: recorded.jobs.filter((runner) => !sends(runner)),
    "outbound-jobs": recorded.jobs.filter(sends),
  };
  for (const group of ["scheduled", "inventory-jobs"] as const)
    expected[group] = expected[group].filter(({ name }) => !retiredRunners.has(name));
  if (profile !== "landing")
    expected.scheduled.unshift({
      name: "channels.ebay-account-deletion-consumer",
      lease: "job:channels.ebay-account-deletion-consumer",
      intervalMs: null,
    });
  if (profile !== "landing") {
    expected["inventory-jobs"].push({
      name: "job:inventory.channel-sku-rematch.lane-1",
      lease: "job:job:inventory.channel-sku-rematch.lane-1",
      intervalMs: null,
    });
    expected.jobs.push({
      name: "job:channels.ebay-listing-checks.lane-1",
      lease: "job:job:channels.ebay-listing-checks.lane-1",
      intervalMs: null,
    });
    const setupPredecessor = expected.scheduled.findIndex(
      ({ name }) => name === "marketplace.review-opportunity-backfill",
    );
    expected.scheduled.splice(setupPredecessor + 1, 0, sellerSetupRunner);
    const ordersPredecessor = expected.scheduled.findIndex(({ name }) => name === "channels-tcgplayer-orders");
    expected.scheduled.splice(ordersPredecessor + 1, 0, ebayOrdersRunner);
    const labelsPredecessor = expected.scheduled.findIndex(
      ({ name }) => name === "fulfillment.return-label-purchase-reconciliation",
    );
    expected.scheduled.splice(labelsPredecessor + 1, 0, supportReturnLabelRunner);
    const voidsPredecessor = expected.scheduled.findIndex(
      ({ name }) => name === "fulfillment.postage-label-void-reconciliation",
    );
    expected.scheduled.splice(voidsPredecessor + 1, 0, channelLabelPurchaseRunner, carrierEventRetryRunner);
    const afterRollups = expected.scheduled.findIndex(({ name }) => name === "pricing.market-rollups-closer") + 1;
    if (afterRollups) expected.scheduled.splice(afterRollups, 0, ...pricingMaintenanceRunners, recoveryRunner);
    else {
      const next = expected.scheduled.findIndex(({ name }) => name === "fulfillment.postage-operation-reconciliation");
      expected.scheduled.splice(next, 0, recoveryRunner);
    }
    const deadlineSweep = expected.scheduled.findIndex(({ name }) => name === "ordering.payment-deadline-sweep");
    const cohortSweep = expected.scheduled.findIndex(
      ({ name }) => name === "platform-operations.seller-compliance-cohort-sweep",
    );
    // Without configured intervals there is no deadline sweep to follow.
    expected.scheduled.splice(
      deadlineSweep < 0 ? cohortSweep : deadlineSweep + 1,
      0,
      refundedOrderRunner,
      interruptedOrderRunner,
    );
    // Without configured intervals there is no scope refresh, and Catalog's sweep follows Pricing's recovery.
    const catalogPredecessor = enabled ? "catalog.provider-scope-refresh" : recoveryRunner.name;
    const catalogJobs = expected.scheduled.findIndex(({ name }) => name === catalogPredecessor) + 1;
    expected.scheduled.splice(catalogJobs, 0, ...(enabled ? [displayIdentityRunner] : []), productMeasureSweepRunner);
    const embedding = expected.scheduled.findIndex(({ name }) => name === "discovery.search-embedding-enrichment");
    expected.scheduled.splice(
      embedding,
      1,
      checkoutHoldExpiryRunner,
      expected.scheduled[embedding]!,
      sessionClosureRunner,
    );
  }
  return expected;
}
async function census(input: ReturnType<typeof censusInput>, entries: Registry = registry) {
  const groups = createPlatformWorkerJobComposition(input, censusRetention, entries);
  const expectedIntervals = new Set(
    Object.values(baseline.profiles).flatMap((profile) =>
      profile.scheduled.filter((r) => r.intervalMs !== null).map((r) => r.name),
    ),
  );
  expectedIntervals.add(recoveryRunner.name);
  expectedIntervals.add(sellerSetupRunner.name);
  expectedIntervals.add(ebayOrdersRunner.name);
  expectedIntervals.add(supportReturnLabelRunner.name);
  expectedIntervals.add(channelLabelPurchaseRunner.name);
  expectedIntervals.add(carrierEventRetryRunner.name);
  expectedIntervals.add(displayIdentityRunner.name);
  expectedIntervals.add(productMeasureSweepRunner.name);
  expectedIntervals.add(checkoutHoldExpiryRunner.name);
  expectedIntervals.add(sessionClosureRunner.name);
  expectedIntervals.add(refundedOrderRunner.name);
  expectedIntervals.add(interruptedOrderRunner.name);
  for (const { name } of pricingMaintenanceRunners) expectedIntervals.add(name);
  for (const runner of groups.scheduled) if (expectedIntervals.has(runner.name)) await runner.runOnce();
  const schedules = new Map(input.claims.map((claim) => [claim.runnerName, claim.intervalMs]));
  for (const entry of entries)
    for (const job of entry.manifest.scheduledJobs ?? []) {
      const observed = schedules.get(job.id);
      if (observed === undefined) continue;
      const configured = (key: string) =>
        key
          .split(".")
          .reduce<unknown>(
            (value, part) => (value && typeof value === "object" ? Reflect.get(value, part) : undefined),
            input.config,
          );
      expect(observed).toBe(
        job.schedule.kind === "interval" ? job.schedule.intervalMs : configured(job.schedule.configKey!),
      );
    }
  return Object.fromEntries(
    Object.entries(groups).map(([group, runners]) => [
      group,
      runners.map((runner) => ({
        name: runner.name,
        lease: runner.leaseName ?? `${runner.kind}:${runner.name}`,
        intervalMs: schedules.get(runner.name) ?? null,
      })),
    ]),
  );
}

function expectRetiredPricingRegistrationAbsent(groups: ReturnType<typeof createPlatformWorkerJobComposition>) {
  expect(Object.values(groups).flatMap((runners) => runners.map((runner) => runner.name))).not.toContain(
    "pricing.tcgplayer-market-capture",
  );
}

describe("static worker job registry", () => {
  it("wires the Payments reconciler to the Ordering deadline runner and refuses to sweep without it", async () => {
    const input = censusInput("proof");
    vi.mocked(input.controlPlane.claimScheduledRunner).mockResolvedValue(true);
    const reconcileOrderPaymentBeforeDeadline = vi.fn();
    const result = {
      checked: 3,
      notReached: 0,
      progressed: 1,
      cancelled: 0,
      deferred: 2,
      deferredByReason: {
        "payment-unverified": 1,
        "processor-unreachable": 0,
        "payment-open": 0,
        "capture-not-recorded": 1,
        "capture-not-received": 0,
        "capture-not-applied": 0,
        "cancel-failed": 0,
      },
      deferredOrders: [
        { orderId: "ord_1", reason: "payment-unverified" },
        { orderId: "ord_2", reason: "capture-not-recorded" },
      ],
      failed: 0,
    };
    const sweepBreachedPaymentDeadlines = vi.fn(async () => result);
    const runnerFor = (payments: unknown) =>
      createPlatformWorkerJobComposition(
        {
          ...input,
          services: { ...input.services, ordering: { orders: { sweepBreachedPaymentDeadlines } }, payments },
        },
        censusRetention,
      ).scheduled.find((runner) => runner.name === "ordering.payment-deadline-sweep")!;

    await expect(runnerFor({ payments: { reconcileOrderPaymentBeforeDeadline } }).runOnce()).resolves.toMatchObject({
      processed: 1,
    });
    expect(sweepBreachedPaymentDeadlines).toHaveBeenCalledExactlyOnceWith(
      { limit: 100, reconcilePayment: reconcileOrderPaymentBeforeDeadline },
      expect.objectContaining({ tenantId: "tnt_identity" }),
    );
    expect(input.logger.info).toHaveBeenCalledWith("Ordering payment deadline sweep completed.", {
      type: "ordering.payment-deadline-sweep",
      result,
    });
    await expect(runnerFor(undefined).runOnce()).rejects.toThrow("requires Payments reconciliation");
    expect(sweepBreachedPaymentDeadlines).toHaveBeenCalledTimes(1);
  });

  it("cancels orders lost in a dispute only from the time that is set, with Payments' answer", async () => {
    const input = censusInput("proof");
    vi.mocked(input.controlPlane.claimScheduledRunner).mockResolvedValue(true);
    const readLostPaymentCoverage = vi.fn();
    const cancelOrdersLostInDispute = vi.fn(async () => ({
      checked: 2,
      cancelled: 1,
      keptForStaff: ["ord_2"],
      waiting: [],
      failed: 0,
    }));
    const from = "2027-01-15T00:00:00.000Z";
    const runnerFor = (lostDisputeCancellationFrom: string | null, payments: unknown) =>
      createPlatformWorkerJobComposition(
        {
          ...input,
          config: { ...input.config, lostDisputeCancellationFrom },
          services: { ...input.services, ordering: { orders: { cancelOrdersLostInDispute } }, payments },
        },
        censusRetention,
      ).scheduled.find((runner) => runner.name === "ordering.payment-dispute-lost");

    expect(runnerFor(null, { payments: { readLostPaymentCoverage } })).toBeUndefined();
    await expect(runnerFor(from, { payments: { readLostPaymentCoverage } })!.runOnce()).resolves.toMatchObject({
      processed: 1,
    });
    expect(cancelOrdersLostInDispute).toHaveBeenCalledExactlyOnceWith(
      { from, readLostPaymentCoverage },
      expect.objectContaining({ tenantId: "tnt_identity" }),
    );
    await expect(runnerFor(from, undefined)!.runOnce()).rejects.toThrow("need Payments' answer");
  });

  it("cancels fully refunded orders with Payments' answer and refuses to run without it", async () => {
    const input = censusInput("proof");
    vi.mocked(input.controlPlane.claimScheduledRunner).mockResolvedValue(true);
    const readOrderRefundedInFull = vi.fn();
    const cancelOrdersRefundedInFull = vi.fn(async () => ({ checked: 2, cancelled: 1, kept: 1, failed: 0 }));
    const runnerFor = (payments: unknown) =>
      createPlatformWorkerJobComposition(
        { ...input, services: { ...input.services, ordering: { orders: { cancelOrdersRefundedInFull } }, payments } },
        censusRetention,
      ).scheduled.find((runner) => runner.name === "ordering.refunded-order-cancellation")!;

    await expect(runnerFor({ payments: { readOrderRefundedInFull } }).runOnce()).resolves.toMatchObject({
      processed: 1,
    });
    expect(cancelOrdersRefundedInFull).toHaveBeenCalledExactlyOnceWith(
      { readOrderRefundedInFull },
      expect.objectContaining({ tenantId: "tnt_identity" }),
    );
    await expect(runnerFor(undefined).runOnce()).rejects.toThrow("need Payments' answer");
  });

  it("releases interrupted order creations and fails when one could not be released", async () => {
    const input = censusInput("proof");
    vi.mocked(input.controlPlane.claimScheduledRunner).mockResolvedValue(true);
    const releaseInterruptedOrderCreations = vi
      .fn()
      .mockResolvedValueOnce({ checked: 3, released: 2, kept: 1, failed: 0 })
      .mockResolvedValueOnce({ checked: 1, released: 0, kept: 0, failed: 1 });
    const runner = createPlatformWorkerJobComposition(
      { ...input, services: { ...input.services, ordering: { orders: { releaseInterruptedOrderCreations } } } },
      censusRetention,
    ).scheduled.find(({ name }) => name === "ordering.interrupted-order-release")!;

    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 2 });
    expect(releaseInterruptedOrderCreations).toHaveBeenCalledExactlyOnceWith(
      {},
      expect.objectContaining({ tenantId: "tnt_identity" }),
    );
    await expect(runner.runOnce()).rejects.toThrow("1 interrupted order creation(s)");
  });

  it("tells Catalog's bulk promotion how far the admin item list, search and the item pages are behind", async () => {
    const input = censusInput("proof");
    const reader = (targetContextName: string, projectionName: string, checkpoint: string) => ({
      targetContextName,
      projectionName,
      subscriptionRunners: [
        { sourceContextName: "marketplace", refreshStatus: vi.fn(), getSourcePool: vi.fn() },
        {
          sourceContextName: "catalog",
          refreshStatus: vi.fn(async () => ({ lastGlobalPosition: checkpoint })),
          getSourcePool: () => ({ query: async () => ({ rows: [{ last: "9000" }] }) }),
        },
      ],
    });
    const readers = [
      reader("catalog", "catalog-admin-catalog-item-projection", "9000"),
      reader("discovery", "discovery-search-item-projection", "7500"),
      reader("discovery", "discovery-item-detail-projection", "8900"),
    ];
    const held: boolean[] = [];
    const processNextBulkReviewJob = vi.fn(
      async ({ promotionReaderWait }: { promotionReaderWait: { claimed(): void; holds(): Promise<boolean> } }) => {
        promotionReaderWait.claimed();
        held.push(await promotionReaderWait.holds());
        return 0;
      },
    );
    const lanes = Object.values(
      createPlatformWorkerJobComposition(
        {
          ...input,
          services: { ...input.services, catalog: { sourceObservations: { processNextBulkReviewJob } } },
          runtime: { ...input.runtime, projectionGroups: readers as never },
        },
        censusRetention,
      ),
    )
      .flat()
      .filter(({ name }) => name.startsWith("job:catalog.source-observation-bulk-jobs.lane-"));
    expect(lanes).toHaveLength(2);

    for (const lane of lanes) await lane.runOnce();

    // Both lanes share one wait, and so one read.
    expect(held).toEqual([true, true]);
    for (const { subscriptionRunners } of readers) {
      expect(subscriptionRunners[0]!.refreshStatus).not.toHaveBeenCalled();
      expect(subscriptionRunners[1]!.refreshStatus).toHaveBeenCalledExactlyOnceWith({ sourceHead: false });
    }
    expect(input.logger.info).toHaveBeenCalledWith(
      "Catalog bulk promotion is waiting for search and item pages to catch up.",
      expect.objectContaining({
        readers: [
          { reader: "catalog.catalog-admin-catalog-item-projection", eventsBehind: "0" },
          { reader: "discovery.discovery-search-item-projection", eventsBehind: "1500" },
          { reader: "discovery.discovery-item-detail-projection", eventsBehind: "100" },
        ],
      }),
    );
  });

  it("worker factory and scheduled job ownership is complete", async () => {
    expect(baseline.head).toBe("7102e3d56ac12516cde7ee3ef8638c4afd38bfa5");
    for (const { contextName, manifest, module } of registry) {
      expect(Object.keys(module.workerJobFactories ?? {}).sort(), contextName).toEqual(
        [...new Set(manifest.scheduledJobs?.map(({ runnerExport }) => runnerExport))].sort(),
      );
    }
    for (const profile of ["landing", "proof", "public"] as const)
      for (const enabled of [false, true]) {
        const input = censusInput(profile, enabled);
        expect(await census(input)).toEqual(expectedCensus(profile, enabled));
        expect(input.logger.info).toHaveBeenCalledExactlyOnceWith(
          "Worker registry jobs composed.",
          expect.objectContaining({ runtimeProfile: profile, type: "worker.registry-jobs" }),
        );
      }

    const discovery = registry.find(({ contextName }) => contextName === "discovery")!;
    for (const [name, oldOwner] of Object.entries(baseline.classification)) {
      if (oldOwner !== "Google deferred in worker") continue;
      const durable = name.startsWith("job:");
      const id = durable ? name.slice(4).replace(/\.lane-\d+$/, "") : name;
      expect(discovery.manifest.scheduledJobs?.filter((job) => job.id === id)).toEqual([
        expect.objectContaining({
          group: durable ? "jobs" : "scheduled",
          order: durable ? 20 : 126,
          lockScope: durable ? `job:job:${id}.lane-{lane}` : `job:${id}`,
          runtimeProfiles: ["proof", "public"],
          schedule: durable
            ? { kind: "durable", laneCount: 1 }
            : {
                kind: "configured-interval",
                configKey: id.endsWith("-maintenance")
                  ? "googleShoppingMaintenanceIntervalMs"
                  : "googleShoppingDiagnosticsIntervalMs",
              },
        }),
      ]);
    }
  });
  it.each([true, false])("preserves scheduled and durable Google Shopping behavior (dryRun=%s)", async (dryRun) => {
    const input = censusInput("public");
    const maintenance = vi.fn<GoogleShoppingSyncServices["processScheduledMaintenanceSync"]>().mockResolvedValue(4);
    const diagnostics = vi.fn<GoogleShoppingSyncServices["processScheduledDiagnosticsRefresh"]>().mockResolvedValue(5);
    const full = vi.fn<GoogleShoppingSyncServices["processNextFullSyncJob"]>().mockResolvedValue(1);
    const incremental = vi.fn<GoogleShoppingSyncServices["processNextIncrementalSyncJob"]>().mockResolvedValue(2);
    const diagnosticJob = vi.fn<GoogleShoppingSyncServices["processNextDiagnosticsRefreshJob"]>().mockResolvedValue(3);
    input.services.discovery = {
      googleShoppingSync: {
        processNextFullSyncJob: full,
        processNextIncrementalSyncJob: incremental,
        processNextDiagnosticsRefreshJob: diagnosticJob,
        processScheduledMaintenanceSync: maintenance,
        processScheduledDiagnosticsRefresh: diagnostics,
      },
    };
    const groups = createPlatformWorkerJobComposition(
      {
        ...input,
        config: { ...input.config, googleMerchant: { ...input.config.googleMerchant, dryRun } },
      },
      censusRetention,
    );
    const mode = dryRun ? "dry-run" : "live";
    const maintenanceRunner = groups.scheduled.find(({ name }) => name === "discovery.google-shopping-maintenance")!;
    const diagnosticsRunner = groups.scheduled.find(({ name }) => name === "discovery.google-shopping-diagnostics")!;
    await expect(maintenanceRunner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(maintenance).not.toHaveBeenCalled();
    expect(input.controlPlane.recordScheduledRunnerCompleted).not.toHaveBeenCalled();
    vi.mocked(input.controlPlane.claimScheduledRunner).mockResolvedValue(true);
    await expect(maintenanceRunner.runOnce()).resolves.toMatchObject({ processed: 4 });
    await expect(diagnosticsRunner.runOnce()).resolves.toMatchObject({ processed: 5 });
    expect(maintenance).toHaveBeenCalledExactlyOnceWith({
      mode,
      limit: input.config.googleShoppingMaintenanceBatchSize,
      refreshWindowDays: input.config.googleShoppingRefreshWindowDays,
    });
    expect(diagnostics).toHaveBeenCalledExactlyOnceWith({
      mode,
      batchSize: input.config.googleShoppingDiagnosticsBatchSize,
    });
    expect(input.controlPlane.recordScheduledRunnerCompleted).toHaveBeenNthCalledWith(1, {
      runnerName: maintenanceRunner.name,
    });
    expect(input.controlPlane.recordScheduledRunnerCompleted).toHaveBeenNthCalledWith(2, {
      runnerName: diagnosticsRunner.name,
    });
    const signal = new AbortController().signal;
    const throwIfLeaseLost = vi.fn();
    const runnerContext = { signal, throwIfLeaseLost };
    const merchantClientForMode = input.ports.googleShoppingMerchantClientForMode;
    const cases = [
      ["full-sync", full, 1, {}],
      ["incremental-sync", incremental, 2, { mode }],
      [
        "diagnostics",
        diagnosticJob,
        3,
        { previousIssueChunkSize: input.config.googleShoppingDiagnosticsPreviousIssueChunkSize },
      ],
    ] as const;
    for (const [workflow, process, processed, extra] of cases) {
      const name = `job:discovery.google-shopping-${workflow}-jobs.lane-1`;
      const runner = groups.jobs.find((runner) => runner.name === name)!;
      await expect(runner.runOnce(runnerContext)).resolves.toEqual({ processed, lastGlobalPosition: "0" });
      expect(process).toHaveBeenCalledExactlyOnceWith({
        claimOwnerId: `${input.config.workerId}:${name}`,
        claimTtlMs: input.config.leaseTtlMs * 4,
        merchantClientForMode,
        ...runnerContext,
        ...extra,
      });
    }
  });
  it("collects all mounted durable retention contributions under the unchanged shared claim", async () => {
    const input = censusInput("proof");
    const work = (result: unknown) => vi.fn(async () => result);
    const catalogAuthoring = work(1);
    const catalogObservations = work({ bulkReviewJobs: 2, integrationJobs: 3 });
    const inventory = work({
      jobs: 4,
      stagedInputs: 5,
      ledgerRecords: 9,
      connectorShadows: 2,
      commitJobsHeld: 1,
      handoffs: { complete: false, pages: 1, counts: {}, findings: Array.from({ length: 12 }, (_, i) => i) },
    });
    const pricing = work(6);
    const settlement = work(7);
    const discovery = work(8);
    const services = {
      catalog: {
        authoringBulkJobs: { pruneRetention: catalogAuthoring },
        sourceObservations: { pruneSourceObservationJobRetention: catalogObservations },
      },
      inventory: { importBatches: { pruneImportBatchJobRetention: inventory } },
      pricing: { recommendations: { pruneRecommendationJobRetention: pricing } },
      settlement: { payouts: { prunePayoutReconciliationJobRetention: settlement } },
      discovery: { googleShoppingSync: { pruneFullSyncJobRetention: discovery } },
    };
    const retentionRunner = (contributors: Record<string, unknown>) =>
      createPlatformWorkerJobComposition({ ...input, services: contributors }, censusRetention).scheduled.find(
        ({ name }) => name === "durable-jobs.retention",
      );
    expect(retentionRunner({})).toBeUndefined();
    const runner = retentionRunner(services)!;
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(catalogAuthoring).not.toHaveBeenCalled();
    vi.mocked(input.controlPlane.claimScheduledRunner).mockResolvedValue(true);
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 47 });
    expect(input.claims).toEqual([{ runnerName: runner.name, intervalMs: 3_600_000 }]);
    expect(input.controlPlane.recordScheduledRunnerCompleted).toHaveBeenCalledExactlyOnceWith({
      runnerName: runner.name,
    });
    for (const contributor of [catalogAuthoring, catalogObservations, pricing, settlement, discovery]) {
      expect(contributor).toHaveBeenCalledExactlyOnceWith({ completedBefore: expect.any(Date), limit: 500 });
    }
    expect(inventory).toHaveBeenCalledExactlyOnceWith({
      completedBefore: expect.any(Date),
      stagedInputCreatedBefore: expect.any(Date),
      limit: 500,
    });
    expect(input.logger.warn).toHaveBeenCalledWith(
      "Inventory import draft handoff scan held commit-job retention or did not finish its window.",
      { commitJobsHeld: 1, complete: false, pages: 1, counts: {}, findings: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] },
    );
  });
  it("rejects a missing or duplicate Google Shopping durable declaration", async () => {
    const removeOrDuplicate = (duplicate: boolean): Registry =>
      registry.map((entry) => {
        if (entry.contextName !== "discovery") return entry;
        const jobs = entry.manifest.scheduledJobs!;
        const fullSync = jobs.find(({ id }) => id === "discovery.google-shopping-full-sync-jobs")!;
        return {
          ...entry,
          manifest: {
            ...entry.manifest,
            scheduledJobs: duplicate ? [...jobs, fullSync] : jobs.filter((job) => job !== fullSync),
          },
        };
      });
    await expect(census(censusInput("proof"), removeOrDuplicate(false))).rejects.toThrow(
      /discovery.*google-shopping-full-sync-jobs.*undeclared runner/,
    );
    await expect(census(censusInput("public"), removeOrDuplicate(true))).rejects.toThrow(
      /discovery.*google-shopping-full-sync-jobs.*duplicate job declaration/,
    );
  });
  it("rejects synthetic restoration of the retired Pricing registration", () => {
    const input = censusInput("proof");
    expectRetiredPricingRegistrationAbsent(createPlatformWorkerJobComposition(input, censusRetention));
    const retired: WorkerRunner = {
      name: "pricing.tcgplayer-market-capture",
      kind: "job",
      runOnce: async () => {
        throw new Error("Synthetic registration must never run.");
      },
    };
    const entries: Registry = registry.map((entry) =>
      entry.contextName !== "pricing"
        ? entry
        : {
            ...entry,
            manifest: {
              ...entry.manifest,
              scheduledJobs: [
                ...entry.manifest.scheduledJobs!,
                {
                  id: retired.name,
                  schedule: { kind: "interval", intervalMs: 60_000 },
                  runnerExport: "createSyntheticRetiredCapture",
                  group: "scheduled",
                  order: 300,
                  runtimeProfiles: ["proof"],
                  lockScope: `job:${retired.name}`,
                },
              ],
            },
            module: {
              ...entry.module,
              workerJobFactories: {
                ...entry.module.workerJobFactories,
                createSyntheticRetiredCapture: () => [retired],
              },
            },
          },
    );
    expect(() =>
      expectRetiredPricingRegistrationAbsent(createPlatformWorkerJobComposition(input, censusRetention, entries)),
    ).toThrow(/pricing.tcgplayer-market-capture/);
  });
  it("registers the actual seller setup runner wherever eBay OAuth is configured, and asks eBay nothing while no check is due", async () => {
    const input = censusInput("proof");
    const channels = workerContextRegistry.find((entry) => entry.contextName === "channels")!;
    expect(channels.manifest.scheduledJobs).toContainEqual(
      expect.objectContaining({
        id: sellerSetupRunner.name,
        schedule: { kind: "dispatch" },
      }),
    );
    const { module: channelsModule } = await import("@chase-sets/channels");
    const denied = vi.fn(async (): Promise<never> => {
      throw new Error("must not claim work or contact a provider");
    });
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    vi.stubGlobal("fetch", denied);
    const services = channelsModule.createServices(
      { query: query as never, connect: denied },
      {
        channelSaleRecorder: denied,
        ebayOAuthConfiguration: {
          environment: "sandbox",
          clientId: "synthetic",
          clientSecret: "synthetic",
          ruName: "synthetic",
        },
      },
    );
    const runners = createPlatformWorkerJobComposition(
      { ...input, services: { ...input.services, channels: services } },
      censusRetention,
    ).scheduled;
    const runner = runners.find(({ name }) => name === sellerSetupRunner.name);
    expect(runner).toBeDefined();
    await expect(runner!.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("channels_ebay_setup_cycles"), [
      "sandbox",
      expect.any(Date),
      10,
      null,
      null,
    ]);
    expect(denied).not.toHaveBeenCalled();
    expect(input.controlPlane.claimScheduledRunner).not.toHaveBeenCalled();
    const omitted = registry.map((entry) =>
      entry.contextName !== "channels"
        ? entry
        : {
            ...entry,
            module: {
              ...entry.module,
              workerJobFactories: {
                ...entry.module.workerJobFactories,
                createChannelsEbaySellerSetupReconciliationRunners: () => [],
              },
            },
          },
    );
    expect(await census(censusInput("proof"), omitted)).not.toEqual(expectedCensus("proof"));
  });
  it("does not schedule Pricing recovery without the evaluation authority port", async () => {
    for (const profile of ["proof", "public"] as const) {
      const input = censusInput(profile, true, false);
      const result = await census(input);
      expect(result.scheduled?.some(({ name }) => name === recoveryRunner.name)).toBe(false);
      expect(input.claims.some(({ runnerName }) => runnerName === recoveryRunner.name)).toBe(false);
    }
  });
  it("detects removed, duplicate, schedule, lease, profile and missing-factory controls", async () => {
    const input = censusInput("proof");
    const change = (transform: (entry: Registry[number]) => Registry[number]) =>
      registry.map((entry) => (entry.contextName === "payments" ? transform(entry) : entry));
    const removed = change((entry) => ({
      ...entry,
      module: {
        ...entry.module,
        workerJobFactories: {
          ...entry.module.workerJobFactories,
          createPaymentsWalletFundingReconciliationRunners: () => [],
        },
      },
    }));
    expect(await census(censusInput("proof"), removed)).not.toEqual(expectedCensus("proof"));
    const omittedDeletion = registry.map((entry) =>
      entry.contextName !== "channels"
        ? entry
        : {
            ...entry,
            module: {
              ...entry.module,
              workerJobFactories: {
                ...entry.module.workerJobFactories,
                createChannelsEbayAccountDeletionConsumerRunners: () => [],
              },
            },
          },
    );
    expect(await census(censusInput("proof"), omittedDeletion)).not.toEqual(expectedCensus("proof"));
    const duplicate = change((entry) => ({
      ...entry,
      manifest: {
        ...entry.manifest,
        scheduledJobs: [...entry.manifest.scheduledJobs!, entry.manifest.scheduledJobs![0]!],
      },
    }));
    expect(() => createPlatformWorkerJobComposition(input, censusRetention, duplicate)).toThrow(
      /payments.*duplicate job/,
    );
    const missing = change((entry) => ({ ...entry, module: { ...entry.module, workerJobFactories: {} } }));
    expect(() => createPlatformWorkerJobComposition(input, censusRetention, missing)).toThrow(
      /payments.*missing factory/,
    );
    const lease = change((entry) => ({
      ...entry,
      manifest: {
        ...entry.manifest,
        scheduledJobs: entry.manifest.scheduledJobs!.map((job) => ({ ...job, lockScope: "changed-lease" })),
      },
    }));
    expect(() => createPlatformWorkerJobComposition(input, censusRetention, lease)).toThrow(/payments.*lease/);
    const profile = change((entry) => ({
      ...entry,
      manifest: {
        ...entry.manifest,
        scheduledJobs: entry.manifest.scheduledJobs!.map((job) => ({ ...job, runtimeProfiles: ["public"] })),
      },
    }));
    expect(await census(censusInput("proof"), profile)).not.toEqual(expectedCensus("proof"));
    const schedule = censusInput("proof");
    Reflect.set(schedule.config, "paymentReconciliationIntervalMs", 87654);
    expect(await census(schedule)).not.toEqual(expectedCensus("proof"));
    const metadata = change((entry) => ({
      ...entry,
      manifest: {
        ...entry.manifest,
        scheduledJobs: entry.manifest.scheduledJobs!.map((job) => ({
          ...job,
          schedule: { kind: "interval", intervalMs: 3 },
        })),
      },
    }));
    await expect(census(censusInput("proof"), metadata)).rejects.toThrow();
  });
  it("admits a new job on an already registered module without a host edit", () => {
    const input = censusInput("proof");
    const runner: WorkerRunner = {
      name: "payments.synthetic-new-job",
      kind: "job",
      runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
    };
    const entries = registry.map((entry) =>
      entry.contextName !== "payments"
        ? entry
        : {
            ...entry,
            manifest: {
              ...entry.manifest,
              scheduledJobs: [
                ...entry.manifest.scheduledJobs!,
                {
                  id: runner.name,
                  runnerExport: "createSyntheticJob",
                  group: "scheduled",
                  order: 201,
                  runtimeProfiles: ["proof"],
                  schedule: { kind: "interval", intervalMs: 500 },
                  lockScope: `job:${runner.name}`,
                },
              ],
            },
            module: {
              ...entry.module,
              workerJobFactories: { ...entry.module.workerJobFactories, createSyntheticJob: () => [runner] },
            },
          },
    );
    expect(createPlatformWorkerJobComposition(input, censusRetention, entries).scheduled.at(-1)).toBe(runner);
  });
  it("uses canonical explicit lease overrides and detects implicit/explicit lease collisions", () => {
    const input = censusInput("proof");
    const runner: WorkerRunner = {
      name: "payments.synthetic-override",
      kind: "job",
      leaseName: "job:shared",
      runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
    };
    const template = registry.find((entry) => entry.contextName === "payments")!;
    const entry = {
      ...template,
      manifest: {
        ...template.manifest,
        scheduledJobs: [
          {
            id: runner.name,
            runnerExport: "createSyntheticJob",
            group: "jobs",
            order: 1,
            runtimeProfiles: ["proof"],
            schedule: { kind: "dispatch" },
            lockScope: "job:shared",
          },
        ],
      },
      module: { ...template.module, workerJobFactories: { createSyntheticJob: () => [runner] } },
    };
    expect(composeWorkerJobs([entry], input, "proof").jobs).toEqual([runner]);
    const mismatch = {
      ...entry,
      manifest: {
        ...entry.manifest,
        scheduledJobs: entry.manifest.scheduledJobs.map((job) => ({ ...job, lockScope: "job:different" })),
      },
    };
    expect(() => composeWorkerJobs([mismatch], input, "proof")).toThrow(/lease differs/);
    const implicit = { ...runner, name: "shared", leaseName: undefined };
    expect(() =>
      composeWorkerJobs([entry], input, "proof", [{ order: 2, group: "jobs", create: () => [implicit] }]),
    ).toThrow(/duplicate runner lease job:shared/);
  });
  it("keeps Catalog bulk on landing and source-only services eligible without activating other groups", () => {
    const input = censusInput("landing");
    const result = createPlatformWorkerJobComposition(input, censusRetention);
    expect(result.jobs).toHaveLength(4);
    expect(result.scheduled).toEqual([]);
    expect(result.dispatch).toEqual([]);
    expect(result["inventory-jobs"]).toEqual([]);
    expect(result["outbound-jobs"]).toEqual([]);
  });
  it("retains generic infrastructure call sites and uses the tested composition exactly once", () => {
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    for (const retained of baseline.retainedInfrastructure)
      expect(main.match(new RegExp(`(?<!import.*)\\b${retained.caller}\\(`, "g"))).toHaveLength(1);
    expect(main.match(/createPlatformWorkerJobComposition\(/g)).toHaveLength(1);
    expect(main).not.toMatch(
      /function create(?:CatalogBulk|Pricing|BulkRepriceIngestion|Settlement|NotificationDispatch).*Runners/,
    );
  });
});
