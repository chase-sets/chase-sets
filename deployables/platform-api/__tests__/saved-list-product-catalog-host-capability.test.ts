import { describe, expect, it, vi } from "vitest";
import type { module as collectionsModule } from "@chase-sets/collections";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createPlatformApiHost } from "../src/app";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";

const fixture = vi.hoisted(() => ({
  ports: undefined as Readonly<Record<string, unknown>> | undefined,
  catalogPool: undefined as ReturnType<typeof createPlatformApiPools>["catalog"] | undefined,
  hasPlatformCatalogPool: false,
}));
vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (registry, hostName, options) => {
      fixture.ports = options.hostPorts;
      fixture.hasPlatformCatalogPool = options.pools.catalog !== undefined;
      // The platform has already composed the ports. Supply a fixture pool for
      // the runtime's required Catalog subscriptions without changing those ports.
      return actual.createApiHost(registry, hostName, {
        ...options,
        pools: { ...options.pools, catalog: options.pools.catalog ?? fixture.catalogPool },
      });
    },
  } satisfies typeof actual;
});

type CollectionsServices = ReturnType<typeof collectionsModule.createServices>;
type AddProductInput = Parameters<CollectionsServices["discovery"]["addProduct"]>[0];

const input: AddProductInput = {
  ownerAccountId: "acc_fixture" as AddProductInput["ownerAccountId"],
  destination: { kind: "existing", listId: "sl_fixture" as AddProductInput["destination"]["listId"] },
  addCommandId: "cmd_fixture" as AddProductInput["addCommandId"],
  lineId: "sll_fixture" as AddProductInput["lineId"],
  product: {
    catalogItemId: "cat_fixture" as AddProductInput["product"]["catalogItemId"],
    productId: "cat_fixture::" as AddProductInput["product"]["productId"],
    selectedOptions: [],
  },
  trackedQuantity: 1,
  sourceSurface: "search",
};
const context: EventStoreContext = {
  tenantId: "tnt_fixture" as EventStoreContext["tenantId"],
  audit: {
    performedByUserId: "usr_fixture" as EventStoreContext["audit"]["performedByUserId"],
    forAccountId: input.ownerAccountId,
  },
};

describe("Saved List Product Catalog host capability", () => {
  it.each([
    { hasCatalogPool: true, code: "product-not-found" },
    { hasCatalogPool: false, code: "catalog-unavailable" },
  ])("uses the Collections lookup with Catalog pool=$hasCatalogPool", async ({ hasCatalogPool, code }) => {
    const pools = createPlatformApiPools({
      runtimeProfile: "public",
      sharedDatabaseUrl: "postgresql://localhost/shared",
      contextDatabaseUrls: { catalog: "postgresql://localhost/catalog" },
      port: 6182,
    });
    try {
      fixture.ports = undefined;
      fixture.catalogPool = pools.catalog;
      const query = vi.spyOn(pools.catalog, "query").mockResolvedValue({ rows: [] });
      const runtime = createPlatformApiHost({
        runtimeProfile: "public",
        pools: hasCatalogPool ? pools : { ...pools, catalog: undefined },
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          processorGateway: createFakePaymentProcessorGateway(),
        },
      });
      expect(fixture.hasPlatformCatalogPool).toBe(hasCatalogPool);
      expect(runtime.mountedContexts.some((entry) => entry.contextName === "catalog")).toBe(true);
      expect(fixture.ports).toBeDefined();
      if (hasCatalogPool) {
        expect(fixture.ports).toHaveProperty("savedListProductCatalog.resolveProduct", expect.any(Function));
      } else {
        expect(fixture.ports).not.toHaveProperty("savedListProductCatalog");
      }

      const collections = runtime.services.collections as CollectionsServices;
      await expect(collections.discovery.addProduct(input, context)).rejects.toMatchObject({ code });
      if (hasCatalogPool) {
        expect(query).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("catalog_admin_catalog_item_detail_pages"),
          [input.product.catalogItemId],
        );
      } else {
        expect(query).not.toHaveBeenCalled();
      }
    } finally {
      fixture.catalogPool = undefined;
      await closePlatformApiPools(pools);
    }
  });
});
