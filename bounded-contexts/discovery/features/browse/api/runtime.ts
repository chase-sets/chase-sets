import type { DiscoveryRuntimeDeps } from "../../../support/runtime-support";
import { getDiscoveryBrowseSetPageBySlug, type DiscoveryBrowseSetPageRow } from "../read-model/queries";
import { createSearchFacetCache } from "../../search/read-model/search-facet-cache";
import { readSetDirectory, type DiscoverySetSummary } from "../read-model/set-directory";

export type DiscoveryBrowseServices = Readonly<{
  getSetBySlug: (slug: string, editionKey: string | null) => Promise<DiscoveryBrowseSetPageRow | null>;
  listSets: () => Promise<readonly DiscoverySetSummary[]>;
}>;

export function createDiscoveryBrowseRuntime(deps: DiscoveryRuntimeDeps): DiscoveryBrowseServices {
  // Counting reads every item, so it is shared like search's filter counts.
  const counted = createSearchFacetCache<readonly DiscoverySetSummary[]>();
  return {
    getSetBySlug: (slug, editionKey) => getDiscoveryBrowseSetPageBySlug(deps.db, slug, editionKey),
    listSets: () => counted.read("sets", () => readSetDirectory(deps.db)),
  };
}
