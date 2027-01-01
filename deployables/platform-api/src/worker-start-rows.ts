import { createMarketplaceListingConsumer } from "@chase-sets/marketplace/server";
import { activateMarketplaceLabelPostage } from "@chase-sets/settlement/server";
import type { PlatformApiRuntimeProfile } from "@chase-sets/platform-runtime/runtime-profiles";
import type { createSeedCommandPools } from "./database-pools";

/**
 * Writes the two rows a worker needs before it starts: who Marketplace is as a consumer of sessions and
 * connections, and the moment label postage counts from. A row that is there stays as it is. A worker writes them
 * too, except with the landing profile, where neither is needed.
 */
export async function recordWorkerStartRows(
  pools: Pick<ReturnType<typeof createSeedCommandPools>, "marketplace" | "settlement">,
  runtimeProfile: PlatformApiRuntimeProfile,
): Promise<void> {
  if (runtimeProfile === "landing") return;
  await createMarketplaceListingConsumer(pools.marketplace).initialize();
  await activateMarketplaceLabelPostage(pools.settlement);
}
