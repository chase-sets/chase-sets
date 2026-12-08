import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import {
  createOfferEconomicsCrossContext,
  type PlatformOperationsServices,
} from "@chase-sets/platform-operations/server";
import { describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

const captured = vi.hoisted((): { port?: unknown } => ({}));
vi.mock("@chase-sets/platform-operations/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-operations/server")>();
  return { ...actual, createOfferEconomicsCrossContext: vi.fn(actual.createOfferEconomicsCrossContext) };
});
vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (...args: Parameters<typeof actual.createApiHost>) => {
      captured.port = args[2].hostPorts?.offerEconomicsCrossContext;
      return actual.createApiHost(...args);
    },
  };
});

const range = { from: "2026-07-01", to: "2026-07-12" };

function compose(runtimeProfile: "public" | "landing") {
  const factory = vi.mocked(createOfferEconomicsCrossContext).mockClear();
  const unexpectedCall = async (): Promise<never> => {
    throw new Error("Unexpected pool call");
  };
  const pools: Record<string, PgTransactionalPool> = Object.fromEntries(
    getPlatformApiContextsForRuntimeProfile(runtimeProfile).map((context) => [
      context,
      { query: unexpectedCall, connect: unexpectedCall },
    ]),
  );
  const runtime = createPlatformApiHost({
    pools,
    runtimeProfile,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  const { offerEconomics } = runtime.services["platform-operations"] as PlatformOperationsServices;
  return { factory, offerEconomics, query: (context: string) => vi.spyOn(pools[context]!, "query") };
}

describe("Offer Economics API composition", () => {
  it("uses the owner factory's exact port and binds each read to its producer pool", async () => {
    const { factory, offerEconomics, query } = compose("public");
    expect(factory).toHaveBeenCalledTimes(1);
    expect(captured.port).toBeDefined();
    expect(captured.port).toBe(factory.mock.results[0]?.value);
    expect(offerEconomics.crossContextAvailable).toBe(true);

    const sellerIds = ["acc_synthetic"];
    const marketplace = query("marketplace")
      .mockResolvedValueOnce({ rows: [{ listings_created_count: "1", locked_seller_account_ids: sellerIds }] })
      .mockResolvedValueOnce({ rows: [] });
    const pricing = query("pricing")
      .mockResolvedValueOnce({ rows: [{ gmv_amount: "10.00", trade_count: 1, unit_volume: 1 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ gmv_amount: "100.00", trade_count: 9 }] });
    const commercialTerms = query("commercial-terms").mockResolvedValueOnce({ rows: [] });
    const settlement = query("settlement").mockResolvedValueOnce({ rows: [] });

    await expect(
      offerEconomics.getOfferEconomicsSnapshot({ ...range, accountType: "business" }),
    ).resolves.toMatchObject({
      listingsCreatedCount: 1,
      lockedGmvAmount: "10.00",
      platformGmvAmount: "100.00",
      lockedGmvShareRatio: "0.1000",
      protectionReserve: { available: true },
    });
    expect(marketplace.mock.calls.map(([, params]) => params)).toEqual([
      [range.from, range.to],
      [range.from, range.to],
    ]);
    expect(pricing.mock.calls.map(([, params]) => params)).toEqual([
      [sellerIds, range.from, range.to],
      [sellerIds, range.from, range.to],
      [range.from, range.to],
    ]);
    expect(commercialTerms).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("platform_policy_documents"), [
      "commercial-terms.marketplace-sales-fee-schedule",
      expect.any(String),
    ]);
    expect(settlement).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("settlement_protection_reserve_facts"), [
      "2026-07-01T00:00:00.000Z",
      "2026-07-13T00:00:00.000Z",
    ]);
  });

  it("leaves the port absent in the landing host and uses the owner's zero fallback", async () => {
    const { factory, offerEconomics } = compose("landing");
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.results[0]?.value).toBeUndefined();
    expect(captured.port).toBeUndefined();
    expect(offerEconomics.crossContextAvailable).toBe(false);
    await expect(offerEconomics.getOfferEconomicsSnapshot(range)).resolves.toMatchObject({
      listingsCreatedCount: 0,
      lockedGmvAmount: "0.00",
      platformGmvAmount: "0.00",
      standardScheduleSource: { scheduleId: null, scheduleLabel: null },
      protectionReserve: { available: false },
    });
  });
});
