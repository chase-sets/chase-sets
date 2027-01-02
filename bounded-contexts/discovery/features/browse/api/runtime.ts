import type { DiscoveryRuntimeDeps } from "../../../support/runtime-support";
import { getDiscoveryBrowseSetPageBySlug, type DiscoveryBrowseSetPageRow } from "../read-model/queries";

export type DiscoveryBrowseServices = Readonly<{
  getSetBySlug: (slug: string, editionKey: string | null) => Promise<DiscoveryBrowseSetPageRow | null>;
}>;

export function createDiscoveryBrowseRuntime(deps: DiscoveryRuntimeDeps): DiscoveryBrowseServices {
  return {
    getSetBySlug: (slug, editionKey) => getDiscoveryBrowseSetPageBySlug(deps.db, slug, editionKey),
  };
}
