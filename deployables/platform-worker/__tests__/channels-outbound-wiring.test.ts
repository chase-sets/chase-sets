import { readFileSync } from "node:fs";
import { channelProviderRegistry } from "@chase-sets/channels";
import { isChannelsServices, OutboundSyncError, type ChannelsServices } from "@chase-sets/channels/server";
import {
  readConnectorLivenessAuthority,
  readConnectorLivenessAuthorityInTransaction,
  listConnectorLivenessCandidates,
} from "@chase-sets/channels/server";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { createWorkerRunnerLoop } from "@chase-sets/platform-runtime/worker";
import { describe, expect, it, vi } from "vitest";
import { createMarketplaceChannelInboundClampCapability } from "@chase-sets/marketplace/server";
import { createChannelsOutboundRunners } from "@chase-sets/channels/server";

describe("Channels outbound worker wiring", () => {
  it("can call the published liveness readers through the real server entrypoint", async () => {
    const db: PgQueryable = { query: vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [] }) };
    const input = { connectionId: "connection_never_paired" };
    expect(await readConnectorLivenessAuthority(db, input)).toBeNull();
    expect(await readConnectorLivenessAuthorityInTransaction(db, input)).toBeNull();
    expect(await listConnectorLivenessCandidates(db, { dueAt: "2026-10-07T12:00:00Z", limit: 100 })).toEqual({
      candidates: [],
      nextCursor: null,
    });
  });
  it("registers the isolated Channels runner in the existing jobs group", () => {
    const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(source).toContain("createPlatformWorkerJobComposition(");
    const owner = readFileSync(new URL("../../../bounded-contexts/channels/index.ts", import.meta.url), "utf8");
    expect(owner).toContain("workerJobFactories");
    expect(owner).toContain("createChannelsOutboundRunners");
  });

  it("uses the canonical expanded Channels service and injected provider registry", () => {
    const source = readFileSync(
      new URL("../../../bounded-contexts/channels/support/runtime-support/worker-jobs.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain('import { isChannelsServices } from "./services"');
    expect(source).toContain("const registry = candidate.providerRegistry;");
    expect(source).toContain('workflowName: "channels.outbound-operations"');
    expect(source).toContain("channelsOutboundOperationLaneCount");
    expect(source).not.toMatch(/services\.channels\s+as\s+\{/);
    expect(source).not.toMatch(/services\.channels\s+as\s+ChannelsServices/);
  });

  it("registers nothing when Channels service validation fails", () => {
    const config = { workerId: "worker-1", channelsOutboundOperationLaneCount: 2 };
    const candidate = validChannelsCandidate();
    expect(isChannelsServices(candidate)).toBe(true);
    const outboundOnly = {
      channels: {
        outboundSync: {
          recoverExpiredClaimedOperations: async () => 0,
          processNextInlineOperation: async () => 0,
        },
      },
    };
    const connectionsOnly = { channels: { connections: { getConnection: async () => null } } };
    const missingUsedMethod = {
      channels: {
        ...candidate,
        outboundSync: { recoverExpiredClaimedOperations: async () => 0 },
      },
    };
    const missingOrderPullProducer = {
      channels: {
        ...candidate,
        outboundSync: {
          recoverExpiredClaimedOperations: async () => 0,
          processNextInlineOperation: async () => 0,
        },
      },
    };

    expect(createChannelsOutboundRunners({ services: outboundOnly, config: config })).toEqual([]);
    expect(createChannelsOutboundRunners({ services: connectionsOnly, config: config })).toEqual([]);
    expect(createChannelsOutboundRunners({ services: missingUsedMethod, config: config })).toEqual([]);
    expect(createChannelsOutboundRunners({ services: missingOrderPullProducer, config: config })).toEqual([]);
  });

  it.each(["connectionHealth", "manualSync"] as const)(
    "requires the integrated %s service before running",
    (member) => {
      const candidate = validChannelsCandidate();
      const config = { workerId: "worker-1", channelsOutboundOperationLaneCount: 2 };
      expect(createChannelsOutboundRunners({ services: { channels: candidate }, config: config })).toHaveLength(2);
      const missing = Object.fromEntries(Object.entries(candidate).filter(([key]) => key !== member));
      expect(createChannelsOutboundRunners({ services: { channels: missing }, config: config })).toEqual([]);
    },
  );

  it("retains the exact configured runner set for a valid aggregate", async () => {
    const recoverExpiredClaimedOperations = vi.fn(async () => 2);
    const processNextInlineOperation = vi.fn(
      async (_input: Readonly<{ registry: unknown; claimOwnerId: string }>) => 3,
    );
    const scheduleDueOrderPulls = vi.fn(async (_input: Readonly<{ registry: unknown }>) => 1);
    const scheduleDueLiveExports = vi.fn<ChannelsServices["outboundSync"]["scheduleDueLiveExports"]>(async () => 4);
    const candidate = validChannelsCandidate({
      recoverExpiredClaimedOperations,
      processNextInlineOperation,
      scheduleDueOrderPulls,
      scheduleDueLiveExports,
    });
    const runners = createChannelsOutboundRunners({
      services: { channels: candidate },
      config: { workerId: "worker-1", channelsOutboundOperationLaneCount: 2 },
    });

    expect(runners.map((runner) => runner.name)).toEqual([
      "job:channels.outbound-operations.lane-1",
      "job:channels.outbound-operations.lane-2",
    ]);
    await expect(Promise.all(runners.map((runner) => runner.runOnce()))).resolves.toEqual([
      { processed: 10, lastGlobalPosition: "0" },
      { processed: 10, lastGlobalPosition: "0" },
    ]);
    expect(recoverExpiredClaimedOperations).toHaveBeenCalledTimes(2);
    // The background tick, never the claim endpoint, calls the bounded order-pull due runner.
    expect(scheduleDueOrderPulls).toHaveBeenCalledTimes(2);
    expect(scheduleDueLiveExports).toHaveBeenCalledTimes(2);
    expect(processNextInlineOperation.mock.calls.map(([input]) => input.claimOwnerId)).toEqual([
      "worker-1:job:channels.outbound-operations.lane-1",
      "worker-1:job:channels.outbound-operations.lane-2",
    ]);
  });

  it.each(["recoverExpiredClaimedOperations", "scheduleDueOrderPulls", "scheduleDueLiveExports"] as const)(
    "reports %s failure through the real worker failure path without stalling listing work",
    async (step) => {
      const failure = new OutboundSyncError(
        "order-pull-schedule-unavailable",
        "The order-pull authority could not be resolved.",
      );
      const processNextInlineOperation = vi.fn(async () => 1);
      const failingStep = vi.fn(async (): Promise<number> => {
        throw failure;
      });
      const [runner] = createChannelsOutboundRunners({
        services: {
          channels: validChannelsCandidate({
            recoverExpiredClaimedOperations: async () => 0,
            processNextInlineOperation,
            [step]: failingStep,
          }),
        },
        config: { workerId: "worker-1", channelsOutboundOperationLaneCount: 1 },
      });
      const statuses: Parameters<PlatformControlPlane["recordRunnerStatus"]>[0][] = [];
      const granted: Partial<PlatformControlPlane> = {
        acquireLease: async (input) => ({
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: "1",
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        }),
        renewLease: async () => true,
        releaseLease: async () => undefined,
        recordRunnerStatus: async (input) => {
          statuses.push(input);
        },
      };
      // Any other control-plane call is outside this runner's path and fails the test loudly.
      const controlPlane = new Proxy(granted, {
        get: (target, key) =>
          Reflect.get(target, key) ??
          (async () => {
            throw new Error(`Unexpected synthetic control-plane call ${String(key)}.`);
          }),
      }) as PlatformControlPlane;
      const runnerFailed = vi.fn();
      const onError = vi.fn();
      const loop = createWorkerRunnerLoop({
        workerId: "worker-1",
        controlPlane,
        runners: [runner!],
        maxConcurrentRunners: 1,
        leaseTtlMs: 60_000,
        leaseRenewIntervalMs: 60_000,
        pollIntervalMs: 5,
        failureBackoffBaseMs: 0,
        observer: { runnerFailed },
        onError,
      });
      loop.start();
      try {
        await vi.waitFor(() => expect(onError).toHaveBeenCalled());
      } finally {
        await loop.stop();
      }
      expect(onError).toHaveBeenCalledWith(failure, expect.objectContaining({ name: runner!.name }));
      expect(runnerFailed).toHaveBeenCalledWith(expect.objectContaining({ runnerName: runner!.name, error: failure }));
      expect(statuses).toContainEqual(
        expect.objectContaining({
          runnerName: runner!.name,
          state: "error",
          lastError: "The order-pull authority could not be resolved.",
        }),
      );
      // The same pass still processed listing work before the failure was reported.
      expect(processNextInlineOperation.mock.calls.length).toBeGreaterThanOrEqual(failingStep.mock.calls.length);
    },
  );

  it("mounts the real Marketplace-owned inbound clamp capability for Channels", () => {
    const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(source).toContain("createMarketplaceChannelInboundClampCapability(");
    expect(source).toContain("Boolean(pools.marketplace)");
    expect(source).toContain("readMarketplaceChannelInboundClampSource(runtime?.services.marketplace)");
    expect(source).toContain("marketplaceChannelInboundClamp,");
    expect(source).not.toContain("services.channelInboundClamp.engage(input, context)");
    expect(source).not.toContain("services.channelInboundClamp.recover(input, context)");
    expect(source).not.toContain("listingIds.slice(0, 500)");
  });

  it("executes engage and recover through the actual worker-host Channels-facing binding", async () => {
    const engage = vi.fn(async () => ({
      kind: "engaged" as const,
      requestedListingCount: 1,
      affectedListingCount: 1,
      clampedListingCount: 1,
      recoveryListingCount: 0,
    }));
    const recover = vi.fn(async () => ({
      kind: "released" as const,
      examinedListingCount: 1,
      releasedListingCount: 1,
      retainedListingCount: 0,
      recoveryListingCount: 0,
      heldListingCount: 0,
    }));
    const capability = createMarketplaceChannelInboundClampCapability(true, () => ({
      channelInboundClamp: { engage, recover },
    }));
    if (capability.kind !== "available") throw new Error("Expected worker-host Marketplace clamp binding.");
    const input = {
      accountId: "account-synthetic-worker-host",
      connectionId: "connection-synthetic-worker-host",
      runId: "run-synthetic-worker-host",
      listingIds: ["listing-synthetic-worker-host"],
    };
    const context = {
      tenantId: "tenant-synthetic-worker-host",
      audit: { performedByUserId: "user-synthetic-worker-host", forAccountId: input.accountId },
    } as never;

    await expect(capability.port.engage(input, context)).resolves.toMatchObject({ kind: "engaged" });
    await expect(capability.port.recover(input, context)).resolves.toMatchObject({ kind: "released" });
    expect(engage).toHaveBeenCalledWith(input, context);
    expect(recover).toHaveBeenCalledWith(input, context);
  });
});

function validChannelsCandidate(
  outboundSync: Partial<
    Pick<
      ChannelsServices["outboundSync"],
      | "recoverExpiredClaimedOperations"
      | "processNextInlineOperation"
      | "scheduleDueOrderPulls"
      | "scheduleDueLiveExports"
    >
  > = {},
) {
  return {
    ebayConnection: { callback: vi.fn<NonNullable<ChannelsServices["ebayConnection"]>["callback"]>() },
    ebaySellerSetup: {
      processListingCheck: vi.fn(async () => 0 as const),
      listingMatches: vi.fn<NonNullable<ChannelsServices["ebaySellerSetup"]>["listingMatches"]>(),
      load: vi.fn<NonNullable<ChannelsServices["ebaySellerSetup"]>["load"]>(),
      select: vi.fn<NonNullable<ChannelsServices["ebaySellerSetup"]>["select"]>(),
    } satisfies ChannelsServices["ebaySellerSetup"],
    ebayOrders: {
      sendDueShipments: vi.fn<ChannelsServices["ebayOrders"]["sendDueShipments"]>(),
      readDueOrders: vi.fn<ChannelsServices["ebayOrders"]["readDueOrders"]>(),
      salesStatus: vi.fn<ChannelsServices["ebayOrders"]["salesStatus"]>(),
      answerOrder: vi.fn<ChannelsServices["ebayOrders"]["answerOrder"]>(),
      shippingAddresses: vi.fn<ChannelsServices["ebayOrders"]["shippingAddresses"]>(),
    } satisfies ChannelsServices["ebayOrders"],
    ebayPublication: {
      descriptors: [],
      resumeListings: vi.fn<ChannelsServices["ebayPublication"]["resumeListings"]>(),
    } satisfies ChannelsServices["ebayPublication"],
    ebayNewListings: {
      newListings: vi.fn<ChannelsServices["ebayNewListings"]["newListings"]>(),
      processNewListings: vi.fn(async () => 0),
    } satisfies ChannelsServices["ebayNewListings"],
    ebayListingLabels: {
      listingLabels: vi.fn<ChannelsServices["ebayListingLabels"]["listingLabels"]>(),
      processListingLabels: vi.fn(async () => 0),
    } satisfies ChannelsServices["ebayListingLabels"],
    ebayListingStock: {
      listingStock: vi.fn<ChannelsServices["ebayListingStock"]["listingStock"]>(),
      processStockLists: vi.fn(async () => 0),
    } satisfies ChannelsServices["ebayListingStock"],
    ebayListingPhotos: {
      enabled: false,
      listingPhotos: vi.fn<ChannelsServices["ebayListingPhotos"]["listingPhotos"]>(),
      processListingPhotos: vi.fn(async () => 0),
    } satisfies ChannelsServices["ebayListingPhotos"],
    ebayCardOrigins: {
      missingCards: vi.fn<ChannelsServices["ebayCardOrigins"]["missingCards"]>(),
      confirmStillHere: vi.fn<ChannelsServices["ebayCardOrigins"]["confirmStillHere"]>(),
      processCardOrigins: vi.fn(async () => 0),
    } satisfies ChannelsServices["ebayCardOrigins"],
    ebayOutsideChanges: {
      enabled: false,
      compareListings: vi.fn(async () => 0),
    } satisfies ChannelsServices["ebayOutsideChanges"],
    channelListingRecheck: {
      enabled: false,
      recheckNext: vi.fn(async () => null),
    } satisfies ChannelsServices["channelListingRecheck"],
    providerRegistry: channelProviderRegistry,
    ebaySellerSetupReconciliation: {
      sweep: vi.fn<ChannelsServices["ebaySellerSetupReconciliation"]["sweep"]>(),
      readEligibility: vi.fn<ChannelsServices["ebaySellerSetupReconciliation"]["readEligibility"]>(),
    } satisfies ChannelsServices["ebaySellerSetupReconciliation"],
    ebayAccountDeletionReceipts: {
      recordEbayAccountDeletionReceipt:
        vi.fn<ChannelsServices["ebayAccountDeletionReceipts"]["recordEbayAccountDeletionReceipt"]>(),
      lookup: vi.fn<ChannelsServices["ebayAccountDeletionReceipts"]["lookup"]>(),
      countSubjectData: vi.fn<ChannelsServices["ebayAccountDeletionReceipts"]["countSubjectData"]>(),
      assertKeyringContinuity: vi.fn<ChannelsServices["ebayAccountDeletionReceipts"]["assertKeyringContinuity"]>(),
    } satisfies ChannelsServices["ebayAccountDeletionReceipts"],
    ebayReceiptExpiry: {
      cutoff: vi.fn<ChannelsServices["ebayReceiptExpiry"]["cutoff"]>(),
      batch: vi.fn<ChannelsServices["ebayReceiptExpiry"]["batch"]>(),
    } satisfies ChannelsServices["ebayReceiptExpiry"],
    ebayAccountDeletionConsumer: {
      batch: vi.fn<ChannelsServices["ebayAccountDeletionConsumer"]["batch"]>(),
      consume: vi.fn<ChannelsServices["ebayAccountDeletionConsumer"]["consume"]>(),
    } satisfies ChannelsServices["ebayAccountDeletionConsumer"],
    closeAccountConnections: vi.fn<ChannelsServices["closeAccountConnections"]>(),
    connections: { getConnection: async () => null },
    connectionAuthority: {
      capture: vi.fn<ChannelsServices["connectionAuthority"]["capture"]>(),
      registerConsumer: vi.fn<ChannelsServices["connectionAuthority"]["registerConsumer"]>(),
    } satisfies ChannelsServices["connectionAuthority"],
    ebayAccountDeletion: { config: null },
    storageLocationAuthority: { resolve: async () => null },
    credentials: { create: vi.fn(), replace: vi.fn(), rewrap: vi.fn(), resolve: vi.fn() },
    connectionHealth: {
      submitObservation: vi.fn(),
      readConnectionHealth: vi.fn(),
      listOpenReasonGenerations: vi.fn(),
      sweepConnectorLiveness: vi.fn<ChannelsServices["connectionHealth"]["sweepConnectorLiveness"]>(),
    } satisfies ChannelsServices["connectionHealth"],
    connectionAttention: { listOpenAttention: vi.fn(), resolveAttention: vi.fn() },
    listingComposition: {},
    outboundSync: {
      recoverExpiredClaimedOperations: async () => 0,
      processNextInlineOperation: async () => 0,
      scheduleDueOrderPulls: async () => 0,
      scheduleDueLiveExports: async () => 0,
      resumeUnconfirmedListings: async () => 0,
      ...outboundSync,
    },
    reconciliation: {
      reconcileDueConnections: async () => [],
      deliverHealthObservations: vi.fn(),
      readChannelDriftDetail: vi.fn(),
      readChannelDriftDecision: vi.fn(),
      acceptChannelDrift: vi.fn(),
      repushChannelListing: vi.fn(),
      readListingDifferences: vi.fn(),
      settleListingDifferences: vi.fn(),
    },
    tcgplayerCsv: {},
    tcgplayerOrders: { interpretConnection: vi.fn(), interpretDueConnections: vi.fn() },
    saleEarnings: { read: vi.fn(), saveStampCost: vi.fn() },
    liveExportSnapshots: {
      consumeConnection: vi.fn<ChannelsServices["liveExportSnapshots"]["consumeConnection"]>(),
      consumeDueConnections: vi.fn<ChannelsServices["liveExportSnapshots"]["consumeDueConnections"]>(),
      linkDueListings: vi.fn<ChannelsServices["liveExportSnapshots"]["linkDueListings"]>(),
    } satisfies ChannelsServices["liveExportSnapshots"],
    fulfillmentObservations: {
      interpretConnection: vi.fn(),
      interpretDueConnections: vi.fn(),
      shippingAddresses: vi.fn(),
    },
    manualSync: { resumeEndedRuns: async () => 0 },
    connectorFeed: {
      readAuthority: vi.fn(),
      withAuthority: vi.fn(),
      verifyCredential: vi.fn(),
      withGrantAuthority: async () => {
        throw new Error("Unexpected connector grant authority call in a worker wiring test");
      },
      readStagedImportDispatchPolicy: vi.fn<ChannelsServices["connectorFeed"]["readStagedImportDispatchPolicy"]>(),
      claim: vi.fn(),
      report: vi.fn(),
      ingest: vi.fn(),
      readAdmittedConnectorInboundEvents: vi.fn(),
      readConnectorLivenessAuthority: vi.fn<ChannelsServices["connectorFeed"]["readConnectorLivenessAuthority"]>(),
      readConnectorLivenessAuthorityInTransaction:
        vi.fn<ChannelsServices["connectorFeed"]["readConnectorLivenessAuthorityInTransaction"]>(),
      listConnectorLivenessCandidates: vi.fn<ChannelsServices["connectorFeed"]["listConnectorLivenessCandidates"]>(),
    } satisfies Partial<ChannelsServices["connectorFeed"]>,
    policies: {
      createPolicyDocument: vi.fn(),
      replacePolicyDocument: vi.fn(),
      revisePolicyDocument: vi.fn(),
      resolvePolicy: vi.fn(),
    },
    projectors: [],
    db: {},
  } satisfies Record<keyof ChannelsServices, unknown>;
}
