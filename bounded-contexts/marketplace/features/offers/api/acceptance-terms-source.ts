import type { AccountId, OfferId } from "@chase-sets/primitives/typed-ids";
import type { MarketplaceOfferServices } from "./runtime";

export function createMarketplaceOfferAcceptanceTermsSource(
  getOffers: () => Pick<MarketplaceOfferServices, "previewOfferAcceptanceTerms"> | undefined,
) {
  return {
    async previewOfferAcceptanceTerms(
      params: Readonly<{ offerId: string; sellerAccountId: string; listingId: string }>,
    ) {
      const offers = getOffers();
      if (!offers) {
        throw new Error("Marketplace Offer acceptance terms are unavailable.");
      }
      return offers.previewOfferAcceptanceTerms({
        offerId: params.offerId as OfferId,
        sellerAccountId: params.sellerAccountId as AccountId,
        listingId: params.listingId,
      });
    },
  };
}
