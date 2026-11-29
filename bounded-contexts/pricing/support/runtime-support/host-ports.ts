import type { ChannelConnectionServices } from "@chase-sets/channels/server";
import { createChannelConnectionIdentityReader } from "../../features/economics/api/channel-connection-identity-reader";
import type { PricingHostPorts } from "./services";

export function createPricingHostPorts({
  hasPricingPool,
  commercialTermsResolver,
  getChannelConnections,
}: Readonly<{
  hasPricingPool: boolean;
  commercialTermsResolver: PricingHostPorts["commercialTermsResolver"] | undefined;
  getChannelConnections: () => Pick<ChannelConnectionServices, "getConnection"> | undefined;
}>): Pick<PricingHostPorts, "commercialTermsResolver" | "channelConnectionIdentityReader"> | undefined {
  if (!hasPricingPool) return undefined;
  if (!commercialTermsResolver) {
    throw new Error("Pricing cannot be mounted without the Commercial Terms resolver host port.");
  }

  return {
    commercialTermsResolver,
    channelConnectionIdentityReader: createChannelConnectionIdentityReader(getChannelConnections),
  };
}
