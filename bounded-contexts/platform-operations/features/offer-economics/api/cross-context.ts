import type { OfferEconomicsCrossContextPort } from "./offer-economics-contracts";

type OfferEconomicsSources = Readonly<{
  marketplace: Pick<OfferEconomicsCrossContextPort, "getLockedFeeListingCohortSummary"> | undefined;
  pricing:
    | (Pick<OfferEconomicsCrossContextPort, "getSellerCohortGmvSummary" | "getSellerCohortWeeklyGmv"> &
        Readonly<{ getPlatformKpiSummary: OfferEconomicsCrossContextPort["getPlatformGmvSummary"] }>)
    | undefined;
  commercialTerms: Pick<OfferEconomicsCrossContextPort, "resolveStandardScheduleTerms"> | undefined;
  settlement: Pick<OfferEconomicsCrossContextPort, "getProtectionReserveSummary"> | undefined;
}>;

export function createOfferEconomicsCrossContext({
  marketplace,
  pricing,
  commercialTerms,
  settlement,
}: OfferEconomicsSources): OfferEconomicsCrossContextPort | undefined {
  if (!marketplace || !pricing || !commercialTerms || !settlement) return undefined;

  return {
    getLockedFeeListingCohortSummary: (params) => marketplace.getLockedFeeListingCohortSummary(params),
    getSellerCohortGmvSummary: (params) => pricing.getSellerCohortGmvSummary(params),
    getSellerCohortWeeklyGmv: (params) => pricing.getSellerCohortWeeklyGmv(params),
    getPlatformGmvSummary: async (params) => {
      const summary = await pricing.getPlatformKpiSummary(params);
      return { gmvAmount: summary.gmvAmount };
    },
    resolveStandardScheduleTerms: (params) => commercialTerms.resolveStandardScheduleTerms(params),
    getProtectionReserveSummary: (params) => settlement.getProtectionReserveSummary(params),
  };
}
