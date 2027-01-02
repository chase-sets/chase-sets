import { createChannelConnectionIdentityReader } from "../../features/economics/api/channel-connection-identity-reader";
import type { SellerMarketEvidenceSubjectResolver } from "../../features/price-signals/integrations/channels/seller-market-evidence-projection";
import type { PricingHostPorts } from "./services";

type ResolveSellerMarketEvidenceSubject = SellerMarketEvidenceSubjectResolver["resolve"];

export function createPricingHostPorts({
  hasPricingPool,
  commercialTermsResolver,
  getChannelConnections,
  getSellerMarketEvidenceSubjects,
  sellerMarketNames,
  channelUnitsSoldTogether,
}: Readonly<{
  hasPricingPool: boolean;
  commercialTermsResolver: PricingHostPorts["commercialTermsResolver"] | undefined;
  getChannelConnections: Parameters<typeof createChannelConnectionIdentityReader>[0];
  /** Channels' pseudonym lookup for seller market evidence, read only when a projection needs it. */
  getSellerMarketEvidenceSubjects?: () => ResolveSellerMarketEvidenceSubject | undefined;
  /** Inventory's lookup of what TCGplayer calls a seller's own products. */
  sellerMarketNames?: PricingHostPorts["sellerMarketNames"];
  /** Channels' lookup of what sold together in a seller's TCGplayer orders. */
  channelUnitsSoldTogether?: PricingHostPorts["channelUnitsSoldTogether"];
}>):
  | Pick<
      PricingHostPorts,
      | "commercialTermsResolver"
      | "channelConnectionIdentityReader"
      | "sellerMarketEvidenceSubjects"
      | "sellerMarketNames"
      | "channelUnitsSoldTogether"
    >
  | undefined {
  if (!hasPricingPool) return undefined;
  if (!commercialTermsResolver) {
    throw new Error("Pricing cannot be mounted without the Commercial Terms resolver host port.");
  }

  return {
    commercialTermsResolver,
    channelConnectionIdentityReader: createChannelConnectionIdentityReader(getChannelConnections),
    ...(getSellerMarketEvidenceSubjects
      ? {
          sellerMarketEvidenceSubjects: {
            resolve: async (subject: string) => {
              const resolve = getSellerMarketEvidenceSubjects();
              // Unavailable is not erased: the projection retries rather than dropping evidence.
              if (!resolve) throw new Error("Channels is not mounted to resolve seller market evidence.");
              return resolve(subject);
            },
          },
        }
      : {}),
    ...(sellerMarketNames ? { sellerMarketNames } : {}),
    ...(channelUnitsSoldTogether ? { channelUnitsSoldTogether } : {}),
  };
}
