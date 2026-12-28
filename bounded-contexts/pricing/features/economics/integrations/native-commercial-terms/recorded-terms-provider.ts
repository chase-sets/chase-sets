import type { CommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { NativeMarketplaceEconomicsProvider } from "../../domain/contracts";
import type { ResolvedEconomicsPolicy } from "../../domain/policy";
import { TermsNotRecordedError } from "../../domain/recorded-terms";
import { createNativeMarketplaceEconomicsProvider } from "./provider";

/**
 * The marketplace provider for a price that can wait. It throws `TermsNotRecordedError` where the other one would
 * price without the seller's terms, or with those of an account only Identity knows yet, and passes a failed read on.
 */
export function createRecordedTermsEconomicsProvider(
  input: Readonly<{
    commercialTermsResolver: Pick<CommercialTermsResolver, "resolveRecordedListingTerms">;
    resolvePolicy: (effectiveAt: string) => Promise<ResolvedEconomicsPolicy>;
  }>,
): NativeMarketplaceEconomicsProvider {
  return {
    async resolve(request) {
      const recorded = await input.commercialTermsResolver.resolveRecordedListingTerms({
        accountId: request.accountId,
        amount: request.marketUnitPrice.amount,
        effectiveAt: request.effectiveAt,
      });
      if (recorded.kind === "wait") throw new TermsNotRecordedError(recorded.reason);
      return createNativeMarketplaceEconomicsProvider({
        commercialTermsResolver: {
          resolveListingTerms: async () => {
            if (recorded.kind === "none") throw new Error("The account has no commercial terms.");
            return recorded.terms;
          },
        },
        resolvePolicy: input.resolvePolicy,
      }).resolve(request);
    },
  };
}
