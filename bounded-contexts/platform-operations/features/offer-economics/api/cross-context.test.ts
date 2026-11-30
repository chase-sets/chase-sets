import { describe, expect, it, vi } from "vitest";
import { createOfferEconomicsCrossContext } from "./cross-context";
import type { OfferEconomicsCrossContextPort } from "./offer-economics-contracts";

function fixture() {
  return {
    marketplace: {
      getLockedFeeListingCohortSummary: vi.fn<OfferEconomicsCrossContextPort["getLockedFeeListingCohortSummary"]>(),
    },
    pricing: {
      getSellerCohortGmvSummary: vi.fn<OfferEconomicsCrossContextPort["getSellerCohortGmvSummary"]>(),
      getSellerCohortWeeklyGmv: vi.fn<OfferEconomicsCrossContextPort["getSellerCohortWeeklyGmv"]>(),
      getPlatformKpiSummary: vi.fn(async (_params: { from: string; to: string }) => ({
        gmvAmount: "901.23",
        tradeCount: 9,
      })),
    },
    commercialTerms: {
      resolveStandardScheduleTerms: vi.fn<OfferEconomicsCrossContextPort["resolveStandardScheduleTerms"]>(),
    },
    settlement: {
      getProtectionReserveSummary: vi.fn<OfferEconomicsCrossContextPort["getProtectionReserveSummary"]>(),
    },
  };
}

function resolveFrom<T>(source: object, result: T) {
  return function (this: unknown) {
    expect(this).toBe(source);
    return Promise.resolve(result);
  };
}

describe("Offer Economics cross-context assembly", () => {
  it("preserves source receivers, request and promise identity, and projects only platform GMV from KPIs", async () => {
    const sources = fixture();
    const range = { from: "2026-07-01", to: "2026-07-12" };
    const cohortRange = { ...range, sellerAccountIds: ["acc_synthetic"] };
    const scheduleRequest = { accountType: "business", effectiveAt: "2026-07-12T12:00:00.000Z" };
    const reads = [
      sources.marketplace.getLockedFeeListingCohortSummary.mockImplementation(
        resolveFrom(sources.marketplace, {
          listingsCreatedCount: 5,
          lockedSellerAccountIds: cohortRange.sellerAccountIds,
          weeklyListingsCreated: [],
        }),
      ),
      sources.pricing.getSellerCohortGmvSummary.mockImplementation(
        resolveFrom(sources.pricing, { gmvAmount: "300.00", tradeCount: 2, unitVolume: 2 }),
      ),
      sources.pricing.getSellerCohortWeeklyGmv.mockImplementation(resolveFrom(sources.pricing, [])),
      sources.commercialTerms.resolveStandardScheduleTerms.mockResolvedValue({
        accountType: "business",
        marketplaceSalesFeePercentageBps: 900,
        marketplaceSalesFeeFixedAmount: "0.15",
        scheduleId: "cts_synthetic",
        scheduleLabel: "Business Default",
        resolvedAt: scheduleRequest.effectiveAt,
      }),
      sources.settlement.getProtectionReserveSummary.mockImplementation(
        resolveFrom(sources.settlement, {
          contributionAmount: "10.00",
          allowanceAmount: "9.00",
          overageAmount: "1.00",
          reversalAmount: "0.00",
          coveredOrderCount: 1,
        }),
      ),
    ] as const;

    const port = createOfferEconomicsCrossContext(sources);
    if (!port) throw new Error("Expected a mounted Offer Economics port.");
    for (const read of [...reads, sources.pricing.getPlatformKpiSummary]) expect(read).not.toHaveBeenCalled();

    const requests = [range, cohortRange, cohortRange, scheduleRequest, range];
    const results = [
      port.getLockedFeeListingCohortSummary(range),
      port.getSellerCohortGmvSummary(cohortRange),
      port.getSellerCohortWeeklyGmv(cohortRange),
      port.resolveStandardScheduleTerms(scheduleRequest),
      port.getProtectionReserveSummary(range),
    ];
    reads.forEach((read, index) => {
      expect(read).toHaveBeenCalledTimes(1);
      expect(read.mock.calls[0]?.[0]).toBe(requests[index]);
      expect(results[index]).toBe(read.mock.results[0]?.value);
    });

    await expect(port.getPlatformGmvSummary(range)).resolves.toStrictEqual({ gmvAmount: "901.23" });
    expect(sources.pricing.getPlatformKpiSummary).toHaveBeenCalledTimes(1);
    expect(sources.pricing.getPlatformKpiSummary.mock.calls[0]?.[0]).toBe(range);
  });

  it.each(["marketplace", "pricing", "commercialTerms", "settlement"] as const)(
    "returns no port without %s and does not invoke any source",
    (missing) => {
      const sources = fixture();
      expect(createOfferEconomicsCrossContext({ ...sources, [missing]: undefined })).toBeUndefined();
      for (const source of Object.values(sources)) {
        for (const read of Object.values(source)) expect(read).not.toHaveBeenCalled();
      }
    },
  );

  it("preserves producer failures, including a synchronous KPI failure as a rejected promise", async () => {
    const sources = fixture();
    const failure = new Error("Synthetic read failure");
    sources.marketplace.getLockedFeeListingCohortSummary.mockRejectedValue(failure);
    sources.pricing.getPlatformKpiSummary.mockImplementation(() => {
      throw failure;
    });
    const port = createOfferEconomicsCrossContext(sources);
    if (!port) throw new Error("Expected a mounted Offer Economics port.");
    const range = { from: "2026-07-01", to: "2026-07-12" };

    await expect(port.getLockedFeeListingCohortSummary(range)).rejects.toBe(failure);
    await expect(port.getPlatformGmvSummary(range)).rejects.toBe(failure);
  });
});
