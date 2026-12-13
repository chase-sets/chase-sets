// The system these specs run against. The Corten marketplace browser gate sets
// CHASE_SETS_BROWSER_E2E_SYSTEM=corten-marketplace; a test that reads marketplace-web's own DOM
// shape is skipped there with the reason it differs.
export const onCortenMarketplace = process.env.CHASE_SETS_BROWSER_E2E_SYSTEM === "corten-marketplace";

// A configured non-loopback MARKETPLACE_WEB_URL is a deployed marketplace (the staging advisory sets one).
// Deployed catalogs omit the local and dev seed's browse pagination fixtures.
const configuredMarketplaceUrl = process.env.MARKETPLACE_WEB_URL?.trim();
export const onDeployedMarketplace =
  !!configuredMarketplaceUrl &&
  !["localhost", "127.0.0.1", "[::1]"].includes(new URL(configuredMarketplaceUrl).hostname);
