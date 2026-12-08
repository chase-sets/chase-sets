import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { CheckoutOfferAcceptanceTermsSource } from "@chase-sets/checkout/server";
import {
  bindInventoryDraftListingConsumer,
  type InventoryDraftListingConsumer,
  type MarketplaceChannelInboundClampCapability,
  type MarketplaceServices,
} from "@chase-sets/marketplace/server";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";
import { apiContextRegistry } from "../src/context-registry";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";

type HostPorts = Readonly<{
  inventoryDraftListingConsumer: InventoryDraftListingConsumer;
  draftListingDelivery: InventoryDraftListingConsumer;
  offerAcceptanceTermsSource: CheckoutOfferAcceptanceTermsSource;
  marketplaceChannelInboundClamp: MarketplaceChannelInboundClampCapability;
}>;

const captured = vi.hoisted(() => ({
  ports: undefined as HostPorts | undefined,
  beforeComposition: undefined as ((ports: HostPorts) => void) | undefined,
}));
vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (...args: Parameters<typeof actual.createApiHost>) => {
      captured.ports = args[2].hostPorts as HostPorts;
      captured.beforeComposition?.(captured.ports);
      return actual.createApiHost(...args);
    },
  };
});

afterEach(() => {
  captured.ports = undefined;
  captured.beforeComposition = undefined;
  vi.restoreAllMocks();
});

function createApiHostFixture(includeMarketplacePool = true) {
  const unexpectedStorage = vi.fn(async (): Promise<never> => {
    throw new Error("The late-bound ports must not access storage in this fixture.");
  });
  const options = {
    runtimeProfile: "public",
    pools: Object.fromEntries(
      getPlatformApiContextsForRuntimeProfile("public")
        .filter((name) => includeMarketplacePool || name !== "marketplace")
        .map((name) => [name, { query: unexpectedStorage, connect: unexpectedStorage }]),
    ),
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  } satisfies Parameters<typeof createPlatformApiHost>[0];
  return { options, unexpectedStorage };
}

const context: EventStoreContext = {
  tenantId: "tnt_c4",
  audit: { performedByUserId: "usr_c4", forAccountId: "acc_c4" },
};
const unbound = { code: "inventory-draft-unavailable", diagnostic: "consumer-unbound" };

async function expectUnbound(port: InventoryDraftListingConsumer) {
  await Promise.all([
    expect(port.accept({}, context)).rejects.toMatchObject(unbound),
    expect(port.readReceipt("imr_c4_1", context)).rejects.toMatchObject(unbound),
  ]);
}

describe("issue-7169-c4-consumer-rollout platform-api", () => {
  it("calls the actual Marketplace consumer constructed by the real host and registry, without a fake receiver", async () => {
    const inventory = apiContextRegistry.find((entry) => entry.contextName === "inventory");
    const marketplace = apiContextRegistry.find((entry) => entry.contextName === "marketplace");
    if (!inventory || !marketplace) throw new Error("Expected Inventory and Marketplace in the API registry.");
    const createInventory = vi.spyOn(inventory.module, "createServices");
    const createMarketplace = vi.spyOn(marketplace.module, "createServices");
    const duringComposition: Promise<void>[] = [];
    captured.beforeComposition = (ports) => {
      duringComposition.push(expectUnbound(ports.inventoryDraftListingConsumer));
    };

    const { options, unexpectedStorage } = createApiHostFixture();
    const runtime = createPlatformApiHost(options);
    const ports = captured.ports;
    if (!ports) throw new Error("Expected the host to install ports.");
    expect(duringComposition).toHaveLength(1);
    await Promise.all(duringComposition);
    const port = ports.inventoryDraftListingConsumer;
    expect(ports.draftListingDelivery).toBe(port);
    expect(createInventory.mock.calls[0]?.[1].draftListingDelivery).toBe(port);
    // direct-draft-bypass control: the composition root binds only the outbox delivery port.
    expect(ports).not.toHaveProperty("draftListingCreator");
    const owner = createMarketplace.mock.results[0];
    if (owner?.type !== "return") throw new Error("Expected the mounted Marketplace service.");
    expect(runtime.services.marketplace).toBe(owner.value);
    const accept = vi.spyOn(owner.value.inventoryDraftListingConsumer, "accept");
    const readReceipt = vi.spyOn(owner.value.inventoryDraftListingConsumer, "readReceipt").mockResolvedValue(null);

    Reflect.deleteProperty(runtime.services, "marketplace");
    await expectUnbound(port);
    Reflect.set(runtime.services, "marketplace", owner.value);
    await expect(port.accept({}, context)).rejects.toMatchObject({ code: "inventory-draft-conflict" });
    await expect(port.readReceipt("imr_c4_1", context)).resolves.toBeNull();
    expect(accept).toHaveBeenCalledExactlyOnceWith({}, context);
    expect(readReceipt).toHaveBeenCalledExactlyOnceWith("imr_c4_1", context);
    expect(unexpectedStorage).not.toHaveBeenCalled();
  });

  it("passes a not-mounted clamp and unavailable draft and offer ports when the Marketplace pool is absent", async () => {
    const { options, unexpectedStorage } = createApiHostFixture(false);
    expect(() => createPlatformApiHost(options)).toThrow("is missing a pool for context 'marketplace'");
    const ports = captured.ports;
    if (!ports) throw new Error("Expected the real host ports before the missing-pool rejection.");
    expect(ports.marketplaceChannelInboundClamp).toEqual({ kind: "not-mounted" });
    await expectUnbound(ports.inventoryDraftListingConsumer);
    await expect(
      ports.offerAcceptanceTermsSource.previewOfferAcceptanceTerms({
        offerId: "off_synthetic",
        sellerAccountId: "acc_synthetic",
        listingId: "lst_synthetic",
      }),
    ).rejects.toThrow("Marketplace Offer acceptance terms are unavailable.");
    expect(unexpectedStorage).not.toHaveBeenCalled();
  });
  it("binds the imported consumer type, forwarding message and trusted context without reconstruction", async () => {
    const receipt = { synthetic: "receipt" };
    const accept = vi.fn(async () => receipt as never);
    const readReceipt = vi.fn(async () => null);
    const owner: Pick<MarketplaceServices, "inventoryDraftListingConsumer"> = {
      inventoryDraftListingConsumer: { accept, readReceipt },
    };
    const port: InventoryDraftListingConsumer = bindInventoryDraftListingConsumer(
      () => owner.inventoryDraftListingConsumer,
    );
    const message = { synthetic: "opaque-message" };
    const context = {
      tenantId: "tnt_c4",
      audit: { performedByUserId: "usr_c4", forAccountId: "acc_c4" },
    } as EventStoreContext;
    expect(await port.accept(message, context)).toBe(receipt);
    expect(accept).toHaveBeenCalledExactlyOnceWith(message, context);
    expect(await port.readReceipt("imr_c4_1", context)).toBeNull();
    expect(readReceipt).toHaveBeenCalledExactlyOnceWith("imr_c4_1", context);
  });

  it("fails closed when the context is not mounted, rather than accepting a placeholder", async () => {
    const port = bindInventoryDraftListingConsumer(() => undefined);
    const context = {
      tenantId: "tnt_c4",
      audit: { performedByUserId: "usr_c4", forAccountId: "acc_c4" },
    } as EventStoreContext;
    await expect(port.accept({}, context)).rejects.toMatchObject({
      code: "inventory-draft-unavailable",
      diagnostic: "consumer-unbound",
    });
    await expect(port.readReceipt("imr_c4_1", context)).rejects.toMatchObject({
      code: "inventory-draft-unavailable",
      diagnostic: "consumer-unbound",
    });
  });

  it("keeps the real composition root bound before any Inventory producer is enabled (unbound-consumer-port control)", () => {
    const source = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    expect(
      /const inventoryDraftListingConsumer = bindInventoryDraftListingConsumer\(\s*\(\) =>\s*readMarketplaceInventoryDraftListingConsumer\(runtime\?\.services\.marketplace\),\s*\)/.test(
        source,
      ),
    ).toBe(true);
    expect(source).not.toContain("createPlatformApiInventoryDraftListingConsumer");
    expect(/hostPorts:\s*\{\s*inventoryDraftListingConsumer,/.test(source)).toBe(true);
    expect(source).toContain("draftListingDelivery: inventoryDraftListingConsumer");
    expect(source).not.toContain("draftListingCreator");
    expect(source).not.toContain("createBatchDraftListingFromInventorySnapshot");
  });
});
