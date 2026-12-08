import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type { PlatformOperationsServices } from "@chase-sets/platform-operations/server";
import { describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

const range = { from: "2026-07-01", to: "2026-07-07" };
const emptyKpis = {
  gmvAmount: "0.00",
  tradeCount: 0,
  orderCount: 0,
  unitVolume: 0,
  verifiedTradeCount: 0,
  activeBuyerCount: 0,
  activeSellerCount: 0,
};

function compose(runtimeProfile: "public" | "landing") {
  const pricingQuery = vi.fn<PgQueryable["query"]>(async () => ({ rows: [] }));
  const otherQuery = vi.fn(async (): Promise<never> => {
    throw new Error("Market analytics must not query another context's pool.");
  });
  const connect = async (): Promise<never> => {
    throw new Error("Market analytics must not open a transaction.");
  };
  const pools = Object.fromEntries(
    getPlatformApiContextsForRuntimeProfile(runtimeProfile).map((name) => [
      name,
      { query: name === "pricing" ? pricingQuery : otherQuery, connect },
    ]),
  );
  const runtime = createPlatformApiHost({
    runtimeProfile,
    pools,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  const { opsDashboard } = runtime.services["platform-operations"] as PlatformOperationsServices;
  return { runtime, opsDashboard, pricingQuery, otherQuery };
}

describe("Pricing market analytics host port", () => {
  it("installs all four reads against the Pricing pool in the public host", async () => {
    const { runtime, opsDashboard, pricingQuery, otherQuery } = compose("public");

    expect(runtime.services.pricing).toBeDefined();
    expect(opsDashboard.crossContextAvailable).toBe(true);
    expect(pricingQuery).not.toHaveBeenCalled();
    await expect(opsDashboard.getPlatformGmvSeries({ ...range, granularity: "weekly" })).resolves.toEqual([]);
    await expect(opsDashboard.getPlatformKpiSummary(range)).resolves.toEqual(emptyKpis);
    await expect(opsDashboard.getPlatformLiquiditySummary({ asOfDay: range.to })).resolves.toEqual({
      asOfDay: range.to,
      sellThroughRate: null,
      medianSpreadAmount: null,
      spreadSampleCount: 0,
    });
    await expect(opsDashboard.getTopCatalogItemsByGmv({ ...range, limit: 5 })).resolves.toEqual([]);
    expect(pricingQuery.mock.calls.map(([sql]) => sql)).toEqual([
      expect.stringContaining("pricing_platform_daily_rollups"),
      expect.stringContaining("active_buyer_count"),
      expect.stringContaining("pricing_product_market_aggregates"),
      expect.stringContaining("pricing_market_state_snapshots"),
      expect.stringContaining("pricing_catalog_item_inputs"),
    ]);
    expect(pricingQuery.mock.calls.map(([, params]) => params)).toEqual([
      [range.from, range.to, "week"],
      [range.from, range.to],
      undefined,
      [range.to],
      [range.from, range.to, 5],
    ]);
    expect(otherQuery).not.toHaveBeenCalled();
  });

  it("preserves the unavailable reads in the landing host without a Pricing pool", async () => {
    const { runtime, opsDashboard, pricingQuery, otherQuery } = compose("landing");

    expect(runtime.services.pricing).toBeUndefined();
    expect(opsDashboard.crossContextAvailable).toBe(false);
    const unavailable = "The ops dashboard's pricing/settlement cross-context read port is unavailable";
    expect(() => opsDashboard.getPlatformGmvSeries(range)).toThrow(unavailable);
    expect(() => opsDashboard.getPlatformLiquiditySummary({ asOfDay: range.to })).toThrow(unavailable);
    await expect(opsDashboard.getPlatformKpiSummary(range)).resolves.toEqual(emptyKpis);
    await expect(opsDashboard.getTopCatalogItemsByGmv(range)).resolves.toEqual([]);
    expect(pricingQuery).not.toHaveBeenCalled();
    expect(otherQuery).not.toHaveBeenCalled();
  });
});
