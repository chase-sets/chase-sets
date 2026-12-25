import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  drainProjectionGroups,
  refreshProjectionGroupStatuses,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  createProjectionGroupLeasePort,
  representativeCommerceStateDataProfiles,
  seedApiHostIfEmpty,
} from "@chase-sets/platform-runtime/api";
import { createPostgresPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { publishRepresentativeListings } from "@chase-sets/catalog-seed";
import { apiContextRegistry } from "../src/context-registry";
import {
  runRepresentativeCommerceState,
  type RepresentativeCommerceStateRunOptions,
} from "../src/representative-commerce-state";

vi.mock("@chase-sets/platform-runtime/control-plane", async (original) => {
  const actual = await original<typeof import("@chase-sets/platform-runtime/control-plane")>();
  return {
    ...actual,
    bootstrapPlatformControlPlane: vi.fn(),
    createPostgresPlatformControlPlane: vi.fn(actual.createPostgresPlatformControlPlane),
  };
});
vi.mock("@chase-sets/platform-runtime/api", async (original) => {
  const actual = await original<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    seedApiHostIfEmpty: vi.fn(),
    createProjectionGroupLeasePort: vi.fn(actual.createProjectionGroupLeasePort),
  };
});
vi.mock("@chase-sets/bounded-context-runtime", async (original) => ({
  ...(await original<object>()),
  getProjectionGroup: (_runtime: unknown, context: string, projection: string) => ({
    targetContextName: context,
    projectionName: projection,
  }),
  syncProjectionGroup: vi.fn(),
  drainProjectionGroups: vi.fn(),
  // Staging runs the native Discovery host, which these runs wait on; it has caught up.
  refreshProjectionGroupStatuses: vi.fn(async ({ projectionGroups }: { projectionGroups: readonly object[] }) =>
    projectionGroups.map((group) => ({
      ...group,
      blockedStreamCount: 0,
      subscriptions: [
        { checkpointKey: "synthetic-checkpoint", lastGlobalPosition: "1", sourceHeadGlobalPosition: "1" },
      ],
    })),
  ),
}));
vi.mock("@chase-sets/catalog/server", async (original) => ({
  ...(await original<object>()),
  reconcileRepresentativeProductContentsScenario: vi.fn(async () => true),
}));
vi.mock("@chase-sets/catalog-seed", async (original) => {
  const actual = await original<typeof import("@chase-sets/catalog-seed")>();
  const candidate = { catalogItemId: "synthetic-pokemon" };
  return {
    ...actual,
    prepareRepresentativeCatalogUsageCandidatesByIds: vi.fn(async () => [candidate]),
    prepareRepresentativeCatalogUsageCandidates: vi.fn(async () => [candidate]),
    prioritizeRepresentativeCatalogUsageCandidates: vi.fn(() => [candidate]),
    selectRepresentativeCatalogUsageCandidates: vi.fn(() => [candidate]),
    reconcileRepresentativeMarketplaceCatalogItems: vi.fn(async () => 1),
    reconcileRepresentativeInventoryCatalogItems: vi.fn(async () => 1),
    ensureRepresentativeInventoryStock: vi.fn(async () => [
      {
        catalogItemId: candidate.catalogItemId,
        accountId: "synthetic-seller",
        inventoryItemId: "synthetic-stock",
        selectedOptions: [],
        totalQuantity: 2,
      },
    ]),
    publishRepresentativeListings: vi.fn(actual.publishRepresentativeListings),
    submitRepresentativeOffers: vi.fn(async () => []),
    acceptRepresentativeOffers: vi.fn(async () => []),
    reconcileRepresentativeOrderingSupplyState: vi.fn(async () => ({})),
    observeRepresentativeDiscoveryMarketState: vi.fn(async () => ({})),
  };
});

type SubscribingManifest = Readonly<{
  contextName: string;
  eventSubscriptions?: readonly Readonly<{ projectionName: string; eventTypes?: readonly string[] }>[];
}>;
const pictureEvent = /^catalog\.catalog-item\.(image-|product-asset-sets-)/;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function harness(currency: string | null = null, version = 0, fresh = false) {
  let present = !fresh;
  const row = {
    listing_id: "",
    product_id: "synthetic-pokemon::",
    status: "active",
    price_amount: "9.99",
    price_currency_code: currency,
    listing_stream_version: version,
    visible_quantity: 2,
  };
  const query = vi.fn(async (sql: string, params?: readonly unknown[]) => {
    if (sql.includes("WHERE listing_id = $1")) {
      row.listing_id = String(params?.[0]);
      return { rows: present ? [row] : [] };
    }
    return { rows: [] };
  });
  const updateListingPrice = vi.fn(async () => {
    row.price_currency_code = "USD";
    row.listing_stream_version += 1;
  });
  const createListing = vi.fn(async (input: { listingIdOverride: string }) => {
    present = true;
    row.listing_id = input.listingIdOverride;
    row.price_currency_code = "USD";
    row.listing_stream_version = 1;
    return { listingId: row.listing_id, feeQuoteFingerprint: "synthetic-quote" };
  });
  const summary = { active_listing_count: 1, total_visible_quantity: 2 };
  const detail = vi.fn(async () => ({ market_summary: summary, market_listings: [row] }));
  const services = {
    catalog: {
      db: { query },
      productMeasures: { resolveCatalogItemMeasures: vi.fn() },
      productContents: {
        upsertContentType: vi.fn(),
        upsertInclusionPolicy: vi.fn(),
        replaceProductContents: vi.fn(),
        readProductContentsAuthoringState: vi.fn(),
      },
    },
    inventory: { db: { query }, catalogItems: {}, items: {} },
    marketplace: {
      db: { query },
      listings: {
        readAuthoritativeListing: vi.fn(async ({ listingId }: { listingId: string }) => {
          row.listing_id = listingId;
          return present
            ? {
                kind: "present" as const,
                version: Math.max(row.listing_stream_version, 1),
                state: {
                  status: row.status,
                  priceAmount: row.price_amount,
                  priceCurrencyCode: row.price_currency_code,
                  feeQuoteFingerprint: "synthetic-quote",
                },
              }
            : { kind: "absent" as const };
        }),
        updateListingPrice,
        createListing,
        publishListing: vi.fn(),
        getSellerListing: vi.fn(async () => row),
        getMarketSummaryForItem: vi.fn(async () => summary),
        listItemListings: vi.fn(async () => [row]),
      },
    },
    discovery: { db: { query }, items: { detail: { getItemDetail: detail } } },
    identity: { db: { query } },
    settlement: { db: { query } },
    ordering: { db: { query } },
  };
  const completed: string[] = [];
  const options = {
    pools: {
      control: {
        query: vi.fn(async (sql: string, params?: readonly unknown[]) => ({
          rows: sql.includes("WITH claimable")
            ? [
                {
                  lease_name: params?.[0],
                  owner_id: params?.[1],
                  fencing_token: "1",
                  expires_at: "2026-11-16T00:00:00Z",
                },
              ]
            : [],
        })),
        connect: vi.fn(),
      },
    },
    runtime: { services, mountedContexts: [], projectionGroups: [], subscriptionRunners: [] },
    execution: { deploymentEnvironment: "staging", confirmation: "seed staging commerce" },
    evidenceOutPath: null,
    afterStepCompleted: (step: string) => {
      completed.push(step);
    },
  } as unknown as RepresentativeCommerceStateRunOptions;
  return { options, completed, row, detail, updateListingPrice, createListing };
}

function logged(type: string, method: "log" | "error" = "log") {
  return vi.mocked(console[method]).mock.calls.flatMap(([message]) => {
    try {
      const value = JSON.parse(String(message));
      return value.type === type ? [value] : [];
    } catch {
      return [];
    }
  });
}

describe("representative refresh phase isolation (synthetic runtime)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(drainProjectionGroups).mockResolvedValue(undefined);
    vi.mocked(syncProjectionGroup).mockResolvedValue(undefined);
    vi.mocked(seedApiHostIfEmpty).mockImplementation(async (_registry, _host, runtime, options) => {
      if (!options?.seedContextDrain) await drainProjectionGroups(runtime);
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("times out a contended direct sync with the representative error and never acquires after rejection", async () => {
    const state = harness();
    vi.stubEnv("REPRESENTATIVE_COMMERCE_STATE_STEP_TIMEOUT_MS", "150");
    const query = vi.mocked(state.options.pools!.control.query);
    const attempted = deferred();
    query.mockImplementation(async () => {
      attempted.resolve();
      return { rows: [], rowCount: 0 };
    });
    const run = runRepresentativeCommerceState(state.options);
    const rejected = expect(run).rejects.toThrow("step 'sync catalog.catalog-item-projection' exceeded 150ms");
    await attempted.promise;
    await vi.advanceTimersByTimeAsync(151);
    await rejected;
    const attempts = query.mock.calls.length;
    expect(attempts).toBe(1);
    query.mockResolvedValue({
      rows: [
        {
          lease_name: "projection-group:catalog.catalog-item-projection",
          owner_id: "seed:platform-api",
          fencing_token: "7",
          expires_at: "2026-11-16T00:00:00Z",
        },
      ],
      rowCount: 1,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(query).toHaveBeenCalledTimes(attempts);
    expect(syncProjectionGroup).not.toHaveBeenCalled();
    expect(logged("representative-commerce-state.complete")).toEqual([]);
  });

  it.each([
    [null, 0],
    ["USD", 0],
    ["USD", 2],
  ] as const)(
    "repairs or preserves retained %s/version %s before a pending unrelated full drain",
    async (currency, version) => {
      const state = harness(currency, version);
      const drain = deferred();
      vi.mocked(drainProjectionGroups).mockReturnValue(drain.promise);
      const run = runRepresentativeCommerceState(state.options);
      const observed = run.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      try {
        expect(state.detail).toHaveBeenCalled();
        expect(state.updateListingPrice).toHaveBeenCalledTimes(currency === "USD" && version > 0 ? 0 : 1);
        expect(logged("representative-commerce-state.complete")).toEqual([]);
        expect(state.completed).toContain("verify repaired Pokemon canary buyer visibility");
      } finally {
        drain.resolve();
        await observed;
      }
      await expect(run).resolves.toBeUndefined();
      expect(logged("representative-commerce-state.complete")).toHaveLength(1);
    },
  );

  it("ensures every fresh data profile before creating the canary and preserves rerun idempotence", async () => {
    const state = harness(null, 0, true);
    await runRepresentativeCommerceState(state.options);
    expect(createPostgresPlatformControlPlane).toHaveBeenCalledExactlyOnceWith(state.options.pools?.control);
    const controlPlane = vi.mocked(createPostgresPlatformControlPlane).mock.results[0]!.value;
    expect(createProjectionGroupLeasePort).toHaveBeenCalledExactlyOnceWith(controlPlane, "platform-api");
    expect(seedApiHostIfEmpty).toHaveBeenCalledWith(
      expect.anything(),
      "platform-api",
      expect.anything(),
      expect.objectContaining({
        enabledDataProfiles: representativeCommerceStateDataProfiles,
        projectionGroupLeasePort: vi.mocked(createProjectionGroupLeasePort).mock.results[0]!.value,
        substepTimeoutMs: 600_000,
        seedContextDrain: true,
      }),
    );
    expect(state.completed.indexOf("seed data profiles")).toBeLessThan(
      state.completed.indexOf("publish representative listings"),
    );
    const calls = vi.mocked(syncProjectionGroup).mock.calls;
    // Every environment leaves the search group to the native Discovery host and waits for it instead.
    expect(calls.map(([group]) => `${group.targetContextName}.${group.projectionName}`)).toEqual([
      "catalog.catalog-item-projection",
      "catalog.catalog-blueprint-projection",
      "catalog.catalog-dimension-projection",
      "catalog.catalog-product-contents-projection",
      "discovery.discovery-item-detail-projection",
      "marketplace.marketplace-identity-account-projection",
      "inventory.inventory-item-projection",
      "inventory.inventory-item-projection",
      "inventory.inventory-hold-projection",
      "marketplace.marketplace-inventory-supply-projection",
      "ordering.ordering-inventory-supply-input-projection",
      "marketplace.marketplace-listing-projection",
      "marketplace.marketplace-listing-projection",
      "discovery.discovery-market-projection",
      "ordering.ordering-marketplace-supply-input-projection",
      "marketplace.marketplace-offer-projection",
      "marketplace.marketplace-offer-projection",
      "marketplace.marketplace-offer-projection",
      "ordering.ordering-marketplace-offer-acceptance",
      "inventory.inventory-order-reservation-workflow",
      "inventory.inventory-hold-projection",
      "marketplace.marketplace-inventory-supply-projection",
      "marketplace.marketplace-listing-projection",
      "discovery.discovery-market-projection",
      "ordering.ordering-marketplace-supply-input-projection",
      "ordering.ordering-inventory-reservation-outcomes",
      "ordering.ordering-order-projection",
    ]);
    expect(
      vi
        .mocked(refreshProjectionGroupStatuses)
        .mock.calls.flatMap(([{ projectionGroups }]) =>
          projectionGroups.map((group) => `${group.targetContextName}.${group.projectionName}`),
        ),
    ).toEqual(["discovery.discovery-search-item-projection"]);
    for (const [, context] of calls) {
      expect(context).toEqual(
        expect.objectContaining({
          ownerId: expect.stringMatching(/^seed:platform-api:[0-9a-f-]{36}$/),
          fencingToken: "1",
          signal: expect.any(AbortSignal),
          throwIfLeaseLost: expect.any(Function),
        }),
      );
    }
    expect(drainProjectionGroups).toHaveBeenCalledExactlyOnceWith(
      state.options.runtime,
      { signal: expect.any(AbortSignal), settleIdleCheckpoints: true },
      vi.mocked(createProjectionGroupLeasePort).mock.results[0]!.value.runWithLease,
      expect.objectContaining({ recordSettled: expect.any(Function) }),
    );
    expect(state.createListing).toHaveBeenCalledWith(
      expect.objectContaining({ priceCurrencyCode: "USD", quantityCap: 2 }),
      expect.anything(),
    );
    await runRepresentativeCommerceState(state.options);
    expect(state.createListing).toHaveBeenCalledTimes(1);
    expect(state.updateListingPrice).not.toHaveBeenCalled();
  });

  it("leaves contended Source Observation replay to workers without dropping commerce projections", async () => {
    const state = harness();
    const itemProjector = { projectionName: "catalog-item-projection" };
    const observationProjector = { projectionName: "catalog-source-observation-projection" };
    const itemRunner = { ...itemProjector, targetContextName: "catalog" };
    const observationRunner = { ...observationProjector, targetContextName: "catalog" };
    const itemGroup = { ...itemRunner, subscriptionRunners: [itemRunner] };
    const observationGroup = { ...observationRunner, subscriptionRunners: [observationRunner] };
    const runtime = {
      ...state.options.runtime,
      mountedContexts: [{ contextName: "catalog", projectionHandlerSets: [itemProjector, observationProjector] }],
      projectionGroups: [itemGroup, observationGroup],
      subscriptionRunners: [itemRunner, observationRunner],
    } as unknown as NonNullable<RepresentativeCommerceStateRunOptions["runtime"]>;

    vi.mocked(seedApiHostIfEmpty).mockImplementation(async (_registry, _host, seedRuntime) => {
      expect(seedRuntime.projectionGroups).toEqual([itemGroup]);
      expect(seedRuntime.subscriptionRunners).toEqual([itemRunner]);
      expect(seedRuntime.mountedContexts[0]?.projectionHandlerSets).toEqual([itemProjector]);
    });
    vi.mocked(drainProjectionGroups).mockImplementation(async (drainRuntime) => {
      expect(drainRuntime.projectionGroups).toEqual([itemGroup]);
      expect(drainRuntime.subscriptionRunners).toEqual([itemRunner]);
    });

    await runRepresentativeCommerceState({ ...state.options, runtime });

    expect(drainProjectionGroups).toHaveBeenCalledTimes(1);
    expect(logged("representative-commerce-state.complete")).toHaveLength(1);
    expect(runtime.projectionGroups).toEqual([itemGroup, observationGroup]);
    expect(runtime.subscriptionRunners).toEqual([itemRunner, observationRunner]);
    expect(runtime.mountedContexts[0]?.projectionHandlerSets).toEqual([itemProjector, observationProjector]);
  });

  it("leaves every replay of Catalog's pictures to workers, so a release never waits for one", async () => {
    const state = harness();
    // Read from the manifests, so a context that starts keeping catalog pictures fails here until it is listed.
    const contexts: readonly Readonly<{ contextName: string; manifest: SubscribingManifest }>[] = apiContextRegistry;
    const pictureRunners = contexts.flatMap(({ contextName, manifest }) =>
      (manifest.eventSubscriptions ?? [])
        .filter(({ eventTypes = [] }) => eventTypes.length > 0 && eventTypes.every((type) => pictureEvent.test(type)))
        .map(({ projectionName }) => ({ targetContextName: contextName, projectionName })),
    );
    expect(pictureRunners).toEqual(
      expect.arrayContaining([
        { targetContextName: "checkout", projectionName: "checkout-catalog-picture-projection" },
        { targetContextName: "marketplace", projectionName: "marketplace-catalog-picture-projection" },
      ]),
    );
    const listingRunner = { targetContextName: "marketplace", projectionName: "marketplace-listing-projection" };
    const listingGroup = { ...listingRunner, subscriptionRunners: [listingRunner] };
    const pictureGroups = pictureRunners.map((runner) => ({ ...runner, subscriptionRunners: [runner] }));
    const runtime = {
      ...state.options.runtime,
      projectionGroups: [listingGroup, ...pictureGroups],
      subscriptionRunners: [listingRunner, ...pictureRunners],
    } as unknown as NonNullable<RepresentativeCommerceStateRunOptions["runtime"]>;

    await runRepresentativeCommerceState({ ...state.options, runtime });

    const seeded = vi.mocked(seedApiHostIfEmpty).mock.calls[0]![2];
    const drained = vi.mocked(drainProjectionGroups).mock.calls[0]![0];
    for (const scoped of [seeded, drained]) {
      expect(scoped.projectionGroups).toEqual([listingGroup]);
      expect(scoped.subscriptionRunners).toEqual([listingRunner]);
    }
    expect(runtime.projectionGroups).toEqual([listingGroup, ...pictureGroups]);
  });

  it("reports the capped remaining-drain failure after repair, never complete, then resumes without another price event", async () => {
    const state = harness();
    const drain = deferred();
    const draining = deferred();
    vi.mocked(drainProjectionGroups).mockImplementation(async (_runtime, context) => {
      draining.resolve();
      await new Promise<void>((resolve) => context!.signal!.addEventListener("abort", () => resolve(), { once: true }));
      await drain.promise;
    });
    const run = runRepresentativeCommerceState(state.options);
    const rejected = expect(run).rejects.toThrow("exceeded 600000ms");
    let settled = false;
    void run.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await draining.promise;
    await vi.advanceTimersByTimeAsync(600_001);
    expect(settled).toBe(false);
    drain.resolve();
    await rejected;
    expect(logged("representative-commerce-state.failed", "error")).toEqual([
      expect.objectContaining({
        failedStep: "drain remaining representative projections",
        lastCompletedStep: "verify repaired Pokemon canary buyer visibility",
      }),
    ]);
    expect(logged("representative-commerce-state.complete")).toEqual([]);
    vi.mocked(drainProjectionGroups).mockResolvedValue(undefined);
    await runRepresentativeCommerceState(state.options);
    expect(state.updateListingPrice).toHaveBeenCalledTimes(1);
    expect(logged("representative-commerce-state.complete")).toHaveLength(1);
  });

  it.each([
    "seed data profiles",
    "sync discovery.discovery-market-projection",
    "verify repaired Pokemon canary buyer visibility",
  ])("names the first failed required phase %s without completion", async (step) => {
    const state = harness();
    if (step === "seed data profiles")
      vi.mocked(seedApiHostIfEmpty).mockRejectedValueOnce(new Error("synthetic prerequisite failure"));
    else if (step.startsWith("sync"))
      vi.mocked(syncProjectionGroup).mockImplementation(async (group) => {
        if (group.targetContextName === "discovery" && group.projectionName === "discovery-market-projection")
          throw new Error("synthetic projection failure");
      });
    else state.row.visible_quantity = 0;
    await expect(runRepresentativeCommerceState(state.options)).rejects.toThrow();
    expect(logged("representative-commerce-state.failed", "error")[0]).toMatchObject({ failedStep: step });
    expect(logged("representative-commerce-state.complete")).toEqual([]);
    expect(drainProjectionGroups).not.toHaveBeenCalled();
  });

  it("rechecks buyer visibility after the remaining drain and offer side effects before completion", async () => {
    const state = harness();
    vi.mocked(drainProjectionGroups).mockImplementation(async () => {
      state.row.visible_quantity = 0;
    });
    await expect(runRepresentativeCommerceState(state.options)).rejects.toThrow("must be buyer-visible");
    expect(state.completed).toContain("verify repaired Pokemon canary buyer visibility");
    expect(logged("representative-commerce-state.failed", "error")[0]).toMatchObject({
      failedStep: "verify representative Pokemon canary buyer visibility",
    });
    expect(logged("representative-commerce-state.complete")).toEqual([]);
  });

  it("refuses production before any seed or seller command", async () => {
    const state = harness();
    await expect(
      runRepresentativeCommerceState({
        ...state.options,
        execution: { deploymentEnvironment: "production", confirmation: "seed staging commerce" },
      }),
    ).rejects.toThrow("cannot run");
    expect(seedApiHostIfEmpty).not.toHaveBeenCalled();
    expect(publishRepresentativeListings).not.toHaveBeenCalled();
  });
});
