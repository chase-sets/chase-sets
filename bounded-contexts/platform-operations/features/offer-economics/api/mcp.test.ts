import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import { createOfferEconomicsMcpHandlers } from "./mcp";
import type { OfferEconomicsServices } from "./offer-economics-runtime";

const viewerActor = {
  sessionId: "sess_1",
  tenantId: "tnt_1",
  userId: "usr_1",
  accountId: "acc_admin",
  membershipId: "mem_1",
  roleKey: "platform-admin",
  permissions: ["insights-dashboards.view"],
} satisfies ResolvedActor;

const unauthorizedActor = { ...viewerActor, permissions: [] } satisfies ResolvedActor;

const sampleSnapshot = {
  from: "2026-05-13",
  to: "2026-07-12",
  listingsCreatedCount: 5,
  lockedSellerAccountCount: 1,
  lockedGmvAmount: "300.00",
  lockedTradeCount: 2,
  platformGmvAmount: "6000.00",
  lockedGmvShareRatio: "0.0500",
  standardFeePercentageBps: 900,
  standardFeeFixedAmount: "0.15",
  standardScheduleSource: { scheduleId: "cts_seed_personal_default", scheduleLabel: "Personal Default" },
  foregoneFeeEstimateAmount: "27.30",
  weeklySellThrough: [],
  protectionReserve: { available: false as const, reason: "pending" },
};

function services(): OfferEconomicsServices {
  return {
    crossContextAvailable: true,
    getOfferEconomicsSnapshot: vi.fn(async () => sampleSnapshot),
  };
}

describe("offer-economics MCP handlers (#4075)", () => {
  it("returns the offer-economics summary for a viewer actor via the tool", async () => {
    const fakeServices = services();
    const handlers = createOfferEconomicsMcpHandlers(fakeServices);

    const result = await handlers.toolHandlers["platform-operations.get-offer-economics-summary"]!({
      actor: viewerActor,
      arguments: {},
    } as never);

    expect(result).toEqual({ snapshot: sampleSnapshot });
  });

  it.each([
    [{ to: "2026-12-28" }, { from: "2026-10-30", to: "2026-12-28" }],
    [
      { from: "2028-02-29", to: "2028-03-01" },
      { from: "2028-02-29", to: "2028-03-01" },
    ],
  ])("reads the days %j", async (args, days) => {
    const fakeServices = services();
    const handlers = createOfferEconomicsMcpHandlers(fakeServices);

    await handlers.toolHandlers["platform-operations.get-offer-economics-summary"]!({
      actor: viewerActor,
      arguments: args,
    } as never);

    expect(fakeServices.getOfferEconomicsSnapshot).toHaveBeenCalledWith(expect.objectContaining(days));
  });

  it.each([
    ["to", { to: "not-a-date" }],
    ["to", { to: "2026-02-30" }],
    ["to", { to: "2026-13-01" }],
    ["to", { to: "2026" }],
    ["to", { from: "2026-12-01", to: "tomorrow" }],
    ["to", { to: "0000-01-01" }],
    ["from", { from: "last week", to: "2026-12-28" }],
    ["from", { from: "2026-12-01T00:00:00Z" }],
  ])("says how to write %s in %j and reads nothing", async (key, args) => {
    const fakeServices = services();
    const handlers = createOfferEconomicsMcpHandlers(fakeServices);

    await expect(
      handlers.toolHandlers["platform-operations.get-offer-economics-summary"]!({
        actor: viewerActor,
        arguments: args,
      } as never),
    ).rejects.toThrow(`${key} must be a real date written as YYYY-MM-DD, for example 2026-12-28.`);
    expect(fakeServices.getOfferEconomicsSnapshot).not.toHaveBeenCalled();
  });

  it("returns the same summary via the resource URI", async () => {
    const fakeServices = services();
    const handlers = createOfferEconomicsMcpHandlers(fakeServices);

    const result = await handlers.resourceHandlers["chase-sets://platform-operations/offer-economics/summary"]!({
      actor: viewerActor,
      uri: "chase-sets://platform-operations/offer-economics/summary",
    } as never);

    expect(result).toEqual({ snapshot: sampleSnapshot });
  });

  it("rejects an actor without insights-dashboards.view", async () => {
    const fakeServices = services();
    const handlers = createOfferEconomicsMcpHandlers(fakeServices);

    await expect(
      handlers.toolHandlers["platform-operations.get-offer-economics-summary"]!({
        actor: unauthorizedActor,
        arguments: {},
      } as never),
    ).rejects.toThrow("insights-dashboards.view is required");
    expect(fakeServices.getOfferEconomicsSnapshot).not.toHaveBeenCalled();
  });
});
