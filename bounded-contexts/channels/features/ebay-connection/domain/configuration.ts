import type { ChannelConnectionSetupDeclaration, ChannelEnvironment } from "../../connections/domain/contracts";

export type EbayHosts = Readonly<{ api: string; identity: string; consent: string; listings: string }>;

// The only eBay addresses Chase Sets calls. The deployment picks the environment;
// a request never does.
const hosts: Readonly<Record<ChannelEnvironment, EbayHosts>> = {
  sandbox: {
    api: "https://api.sandbox.ebay.com",
    identity: "https://apiz.sandbox.ebay.com",
    consent: "https://auth.sandbox.ebay.com",
    listings: "https://graphqlapi.sandbox.ebay.com",
  },
  production: {
    api: "https://api.ebay.com",
    identity: "https://apiz.ebay.com",
    consent: "https://auth.ebay.com",
    listings: "https://graphqlapi.ebay.com",
  },
};
export const ebayHosts = (environment: ChannelEnvironment): EbayHosts => hosts[environment];

/** A seller's token with the environment that issued it, so it only ever goes to that environment's hosts. */
export type EbayGrant = Readonly<{ environment: ChannelEnvironment; accessToken: string }>;

export type EbayOAuthConfiguration = Readonly<{
  environment: ChannelEnvironment;
  clientId: string;
  clientSecret: string;
  ruName: string;
}>;

/**
 * Sandbox connections are available once their three values are set. Real seller accounts also
 * need the deployment to turn them on, and turning them on without usable values is an error
 * rather than a quietly missing channel. eBay marks each client secret with its environment.
 */
export function parseEbayOAuthConfiguration(
  environment: string,
  clientId: string | undefined,
  clientSecret: string | undefined,
  ruName: string | undefined,
  productionEnabled = false,
): EbayOAuthConfiguration | null {
  if (environment !== "sandbox" && environment !== "production") return null;
  if (environment === "production" && !productionEnabled) return null;
  const values = [clientId, clientSecret, ruName];
  const usable =
    values.every((value) => value?.trim() && value.length <= 2048 && !/[\r\n\u0000]/u.test(value)) &&
    !clientSecret!.startsWith(environment === "production" ? "SBX-" : "PRD-");
  if (usable) return { environment, clientId: clientId!, clientSecret: clientSecret!, ruName: ruName! };
  if (environment === "production") throw new Error("ebay_production_connection_configuration_invalid");
  return null;
}

export const ebaySetupDeclaration = (environment: ChannelEnvironment): ChannelConnectionSetupDeclaration => ({
  providerKey: "ebay",
  environment,
  requirements: {
    credential: "required",
    requiredPolicyKeys: ["ebay.fulfillment", "ebay.payment", "ebay.return"],
    binding: "one-or-more-current",
  },
});
