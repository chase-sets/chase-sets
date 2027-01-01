import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { FulfillmentServices } from "@chase-sets/fulfillment/server";
import type { MarketplaceServices } from "@chase-sets/marketplace/server";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type { createRepricingAttentionSourceFromReadModel, PricingServices } from "@chase-sets/pricing/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

type SellerAttentionSource = ReturnType<typeof createRepricingAttentionSourceFromReadModel>;

const { observeSources } = vi.hoisted(() => ({
  observeSources: vi.fn<(sources: readonly SellerAttentionSource[]) => void>(),
}));

vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (...args: Parameters<typeof actual.createApiHost>) => {
      observeSources(args[2].hostPorts?.sellerAttentionSources as readonly SellerAttentionSource[]);
      return actual.createApiHost(...args);
    },
  };
});

const sourceId = "pricing-repricing";
const context = { accountId: "acct-synthetic-seller", now: "2026-12-06T12:00:00.000Z" };

function compose(runtimeProfile: "public" | "landing") {
  const pricingQuery: PgQueryable["query"] = async (sql: string) => ({
    rows: sql.includes("SELECT count(*)::integer AS count") ? [{ count: 0 } as never] : [],
  });
  const unexpectedDbCall = async (): Promise<never> => {
    throw new Error("Unexpected database access in the Pricing attention host test.");
  };
  const pools = Object.fromEntries(
    getPlatformApiContextsForRuntimeProfile(runtimeProfile).map((name) => [
      name,
      { query: name === "pricing" ? pricingQuery : unexpectedDbCall, connect: unexpectedDbCall },
    ]),
  );
  return createPlatformApiHost({
    runtimeProfile,
    pools,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
}

describe("Pricing attention host binding", () => {
  beforeEach(() => {
    observeSources.mockReset();
  });

  it("omits repricing attention on the landing host without a Pricing pool", () => {
    const runtime = compose("landing");

    expect(runtime.services.pricing).toBeUndefined();
    expect(observeSources).toHaveBeenCalledOnce();
    const [sources] = observeSources.mock.calls[0]!;
    expect(sources.map(({ id }) => id)).not.toContain(sourceId);
  });

  it("fails closed before runtime assignment and reads the mounted halt for the requesting seller", async () => {
    let beforeRuntime: Promise<unknown> | undefined;
    observeSources.mockImplementationOnce((sources) => {
      const source = sources.find(({ id }) => id === sourceId);
      if (!source) throw new Error("Repricing attention was not wired on the public host.");
      beforeRuntime = expect(source.load(context)).rejects.toThrow("Pricing services are not composed on this host.");
    });
    const runtime = compose("public");
    expect(beforeRuntime).toBeDefined();
    await beforeRuntime;

    const { repricingPolicies } = runtime.services.pricing as PricingServices;
    const failure = new Error("Repricing Halt read failed.");
    const getHalt = vi
      .spyOn(repricingPolicies, "getHalt")
      .mockResolvedValueOnce({ engaged: true, engagedAt: context.now, releasedAt: null })
      .mockRejectedValueOnce(failure);
    const { sellerAttentionQueue } = runtime.services.marketplace as MarketplaceServices;

    const available = await sellerAttentionQueue.loadQueue(context);
    expect(available.sources.filter(({ id }) => id === sourceId)).toEqual([
      { id: sourceId, status: "available", itemCount: 1 },
    ]);
    expect(available.items.filter(({ source }) => source === sourceId)).toMatchObject([
      { summary: { code: "repricing-halt-engaged", params: {} } },
    ]);

    const otherSeller = { ...context, accountId: "acct-synthetic-other-seller" };
    const unavailable = await sellerAttentionQueue.loadQueue(otherSeller);
    expect(unavailable.sources.filter(({ id }) => id === sourceId)).toEqual([
      { id: sourceId, status: "unavailable", itemCount: 0, reason: "source unavailable" },
    ]);
    expect(unavailable.items.filter(({ source }) => source === sourceId)).toEqual([]);
    expect(getHalt.mock.calls).toEqual([[context.accountId], [otherSeller.accountId]]);
    expect(getHalt.mock.contexts).toEqual([repricingPolicies, repricingPolicies]);
  });

  it("reads the requesting seller's TCGplayer and eBay orders from the mounted Fulfillment services", async () => {
    const runtime = compose("public");
    const { postage } = (runtime.services.fulfillment as FulfillmentServices).channelFulfillment;
    const work = vi.spyOn(postage, "work").mockResolvedValueOnce({ readyCount: 12, blockedCount: 0, toShipCount: 0 });
    const queue = await (runtime.services.marketplace as MarketplaceServices).sellerAttentionQueue.loadQueue(context);
    expect(queue.sources.find(({ id }) => id === "fulfillment-channel-orders")).toEqual({
      id: "fulfillment-channel-orders",
      status: "available",
      itemCount: 1,
    });
    expect(queue.items.filter(({ source }) => source === "fulfillment-channel-orders")).toMatchObject([
      { summary: { code: "channel-orders-ready", params: { count: 12 } } },
    ]);
    expect(work.mock.calls).toEqual([[context.accountId]]);
  });
});
