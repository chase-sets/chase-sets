import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";
import { apiContextRegistry } from "../src/context-registry";

afterEach(() => {
  vi.restoreAllMocks();
});

function mountedCapability() {
  const marketplace = apiContextRegistry.find((entry) => entry.contextName === "marketplace")!;
  const createServices = vi.spyOn(marketplace.module, "createServices");
  const orderingQuery = vi.fn(async () => ({ rows: [], rowCount: 0 }));
  const unexpected = async (): Promise<never> => {
    throw new Error("The binding must ask Ordering's database only.");
  };
  createPlatformApiHost({
    runtimeProfile: "public",
    pools: Object.fromEntries(
      getPlatformApiContextsForRuntimeProfile("public").map((name) => [
        name,
        name === "ordering"
          ? { query: orderingQuery, connect: async () => ({ query: orderingQuery, release: () => undefined }) }
          : { query: unexpected, connect: unexpected },
      ]),
    ),
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  const ports = createServices.mock.calls[0]?.[1];
  return { capability: ports?.offerOrderAdmission, readOrderSaleTerms: ports?.readOrderSaleTerms, orderingQuery };
}

describe("marketplace-offer-order-admission-production-binding", () => {
  it("gives Marketplace Ordering's admission, reading the seller's limit from Ordering", async () => {
    const { capability, orderingQuery } = mountedCapability();
    if (capability?.kind !== "available") throw new Error("Expected Ordering's admission in Marketplace host ports.");
    await expect(
      capability.port.admit({ attemptId: "attempt", sellerAccountId: "acc_seller", offers: [] }),
    ).resolves.toEqual({ status: "admitted" });
    expect(orderingQuery).toHaveBeenCalledWith(expect.stringContaining("FROM ordering_seller_order_capacity_inputs"), [
      "acc_seller",
    ]);
    expect(orderingQuery).toHaveBeenCalledWith(expect.stringContaining("FROM ordering_listing_quantities"), [[]]);
  });

  it("gives Marketplace's price preview Ordering's postage and protection, the compiled ones without a policy", async () => {
    const { readOrderSaleTerms } = mountedCapability();
    await expect(readOrderSaleTerms?.()).resolves.toMatchObject({
      orderProtectionBps: 100,
      letterMinor: 149,
      parcelMinor: 499,
    });
  });
});
