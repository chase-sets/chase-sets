// The system these specs run against. The Corten marketplace browser gate sets
// CHASE_SETS_BROWSER_E2E_SYSTEM=corten-marketplace; a test that reads marketplace-web's own DOM
// shape is skipped there with the reason it differs.
export const onCortenMarketplace = process.env.CHASE_SETS_BROWSER_E2E_SYSTEM === "corten-marketplace";

// A run against a deployed host, the same signal as playwright.config.ts's deployed profile (the staging
// advisory sets it; the required PR browser gate starts the seeded sandbox instead). Deployed catalogs omit
// the local and dev seed's browse pagination fixtures, and deployed registration is invitation-only.
export const onDeployedMarketplace = process.env.PLAYWRIGHT_SKIP_WEB_SERVER === "true";
