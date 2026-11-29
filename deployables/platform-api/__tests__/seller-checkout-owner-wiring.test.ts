import { describe, expect, it, vi } from "vitest";
import { module as checkoutModule } from "@chase-sets/checkout";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import * as platformRuntime from "@chase-sets/platform-runtime/api";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";

const owner = { kind: "account", accountId: "acc_synthetic_owner" } as const;
const origin = {
  name: "Synthetic",
  line1: "1 Main St",
  line2: null,
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};

function createOwnerWiringPools() {
  return createPlatformApiPools({
    runtimeProfile: "public",
    sharedDatabaseUrl: "postgresql://localhost/synthetic_never_connected",
    contextDatabaseUrls: {
      checkout: "postgresql://localhost/synthetic_checkout_never_connected",
      fulfillment: "postgresql://localhost/synthetic_fulfillment_never_connected",
      settlement: "postgresql://localhost/synthetic_settlement_never_connected",
    },
    port: 6182,
  });
}

describe("seller checkout production owner host port", () => {
  it("passes manifest-selected readers into Checkout using the real, distinct owner pools", async () => {
    const pools = createOwnerWiringPools();
    const checkout = pools.checkout as PgTransactionalPool;
    const fulfillment = pools.fulfillment as PgTransactionalPool;
    const settlement = pools.settlement as PgTransactionalPool;
    expect(checkout).not.toBe(fulfillment);
    expect(checkout).not.toBe(settlement);
    expect(fulfillment).not.toBe(settlement);
    const checkoutQuery = vi.spyOn(checkout, "query").mockResolvedValue({ rows: [] });
    const fulfillmentQuery = vi.spyOn(fulfillment, "query").mockResolvedValue({ rows: [] });
    const settlementQuery = vi.spyOn(settlement, "query").mockResolvedValue({ rows: [] });
    const create = vi.spyOn(checkoutModule, "createServices");
    try {
      const host = createPlatformApiHost({
        runtimeProfile: "public",
        pools,
        hostPorts: { capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" } },
      });
      const services = host.services.checkout;
      expect(services).toBeDefined();
      expect(create).toHaveBeenCalledTimes(1);
      const call = create.mock.calls[0];
      const owners = call?.[1]?.sellerCheckoutOwners;
      expect(owners).toBeDefined();
      if (!owners) throw new Error("Manifest omitted sellerCheckoutOwners");
      expect((await owners.readRisk(owner)).rowState).toBe("absent");
      await owners.resolveOrigin(owner, { origin, labelPreference: "prepaid-label" });
      await owners.readFulfillment({ owner, shipFromLocationId: "sfl_synthetic", labelPreference: "prepaid-label" });
      expect(settlementQuery).toHaveBeenCalledWith(expect.stringContaining("settlement_account_risk_sources"), [
        owner.accountId,
      ]);
      expect(fulfillmentQuery).toHaveBeenCalledWith(expect.stringContaining("WHERE s.stream_id"), [
        "fulfillment.seller-shipping-account:acc_synthetic_owner",
      ]);
      expect(checkoutQuery).not.toHaveBeenCalled();
      expect(settlementQuery).toHaveBeenCalledTimes(1);
      expect(fulfillmentQuery).toHaveBeenCalledTimes(2);
    } finally {
      create.mockRestore();
      checkoutQuery.mockRestore();
      fulfillmentQuery.mockRestore();
      settlementQuery.mockRestore();
      await closePlatformApiPools(pools);
    }
  });

  it.each(["fulfillment", "settlement"] as const)(
    "mounts Checkout but blocks seller readiness when the %s pool is missing from the owner binding",
    async (missingOwner) => {
      const pools = createOwnerWiringPools();
      const checkoutQuery = vi.spyOn(pools.checkout, "query").mockResolvedValue({ rows: [] });
      const fulfillmentQuery = vi.spyOn(pools.fulfillment, "query").mockResolvedValue({ rows: [] });
      const settlementQuery = vi.spyOn(pools.settlement, "query").mockResolvedValue({ rows: [] });
      const createCheckout = vi.spyOn(checkoutModule, "createServices");
      const createApiHost = platformRuntime.createApiHost;
      const createRuntime = vi
        .spyOn(platformRuntime, "createApiHost")
        .mockImplementationOnce((registry, name, options) => {
          expect(options.pools[missingOwner]).toBeUndefined();
          // The public runtime requires a pool for each mounted context. Restore this fixture pool only after
          // the platform has selected its optional owner binding, leaving those host ports unchanged.
          return createApiHost(registry, name, {
            ...options,
            pools: { ...options.pools, [missingOwner]: pools[missingOwner] },
          });
        });
      try {
        const host = createPlatformApiHost({
          runtimeProfile: "public",
          pools: { ...pools, [missingOwner]: undefined },
          hostPorts: { capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" } },
        });
        expect(host.services.checkout).toBeDefined();
        expect(createCheckout).toHaveBeenCalledTimes(1);
        expect(createCheckout.mock.calls[0]?.[1]?.sellerCheckoutOwners).toBeUndefined();

        const app = buildPlatformApiApp(host, {
          resolveActor: async () => ({
            sessionId: "ses_synthetic",
            tenantId: "tnt_synthetic",
            userId: "usr_synthetic",
            accountId: owner.accountId,
            membershipId: "mbr_synthetic",
            roleKey: "owner",
            permissions: ["listings.view", "offers.view"],
          }),
        });
        const response = await app.request("/api/marketplace/account/sell-list/readiness", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ shipFrom: origin, label: { preference: "prepaid-label" } }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          readiness: {
            sellerReadiness: {
              status: "blocked",
              risk: "blocked",
              shipFrom: "blocked",
              label: "blocked",
              provider: "blocked",
            },
            ownerReads: { owner, risk: null, origin: null, fulfillment: null },
          },
        });
        expect(checkoutQuery).toHaveBeenCalled();
        expect(fulfillmentQuery).not.toHaveBeenCalled();
        expect(settlementQuery).not.toHaveBeenCalled();
      } finally {
        createRuntime.mockRestore();
        createCheckout.mockRestore();
        checkoutQuery.mockRestore();
        fulfillmentQuery.mockRestore();
        settlementQuery.mockRestore();
        await closePlatformApiPools(pools);
      }
    },
  );
});
