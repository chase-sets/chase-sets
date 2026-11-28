import { describe, expect, it, vi } from "vitest";
import type { module as collectionsModule } from "@chase-sets/collections";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createPlatformApiHost } from "../src/app";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";

const captured = vi.hoisted(() => ({ ports: undefined as Readonly<Record<string, unknown>> | undefined }));
vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (registry, hostName, options) => {
      captured.ports = options.hostPorts;
      // All production profiles include Catalog. Omit only its registry entry for the no-pool control.
      const entries = options.pools.catalog ? registry : registry.filter((entry) => entry.contextName !== "catalog");
      return actual.createApiHost(entries, hostName, options);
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
    { mounted: true, code: "product-not-found" },
    { mounted: false, code: "catalog-unavailable" },
  ])("sets the real Collections lookup behavior with Catalog mounted=$mounted", async ({ mounted, code }) => {
    const pools = createPlatformApiPools({
      runtimeProfile: "public",
      sharedDatabaseUrl: "postgresql://localhost/shared",
      contextDatabaseUrls: { catalog: "postgresql://localhost/catalog" },
      port: 6182,
    });
    try {
      captured.ports = undefined;
      const query = vi.spyOn(pools.catalog, "query").mockResolvedValue({ rows: [] });
      const runtime = createPlatformApiHost({
        runtimeProfile: "public",
        pools: mounted ? pools : { ...pools, catalog: undefined },
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          processorGateway: createFakePaymentProcessorGateway(),
        },
      });
      expect(runtime.mountedContexts.some((entry) => entry.contextName === "catalog")).toBe(mounted);
      expect(captured.ports).toBeDefined();
      if (mounted) {
        expect(captured.ports).toHaveProperty("savedListProductCatalog.resolveProduct", expect.any(Function));
      } else {
        expect(captured.ports).not.toHaveProperty("savedListProductCatalog");
      }

      const collections = runtime.services.collections as CollectionsServices;
      await expect(collections.discovery.addProduct(input, context)).rejects.toMatchObject({ code });
      if (mounted) {
        expect(query).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("catalog_admin_catalog_item_detail_pages"),
          [input.product.catalogItemId],
        );
      } else {
        expect(query).not.toHaveBeenCalled();
      }
    } finally {
      await closePlatformApiPools(pools);
    }
  });
});
