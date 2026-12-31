import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { DiscoveryRuntimeDeps } from "../runtime-support";
import {
  createDiscoveryItemDetailRuntime,
  type DiscoveryItemDetailServices,
} from "../../features/item-detail/api/runtime";
import { createDiscoveryMarketRuntime, type DiscoveryMarketServices } from "../market-support/runtime";
import type { DiscoveryCardSetsServices } from "../../features/search/api/card-sets-route";
import {
  createDiscoveryItemSearchRuntime,
  type DiscoveryItemSearchServices,
  type DiscoverySearchRetrievalOptions,
} from "../../features/search/api/runtime";
import { readCardSets } from "../../features/search/read-model/card-sets";

export type DiscoveryItemsServices = Readonly<{
  market: DiscoveryMarketServices;
  search: DiscoveryItemSearchServices;
  cardSets: DiscoveryCardSetsServices;
  detail: DiscoveryItemDetailServices;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createDiscoveryItemRuntime(
  deps: DiscoveryRuntimeDeps,
  searchRetrieval: DiscoverySearchRetrievalOptions,
): DiscoveryItemsServices {
  const market = createDiscoveryMarketRuntime(deps);
  const search = createDiscoveryItemSearchRuntime(deps, searchRetrieval);
  const detail = createDiscoveryItemDetailRuntime(deps, {
    semanticSimilarItemsEnabled: Boolean(searchRetrieval.provider),
  });

  return {
    market,
    search,
    cardSets: { readCardSets: (catalogItemIds, title) => readCardSets(deps.db, catalogItemIds, title) },
    detail,
    projectors: [...market.projectors, ...search.projectors, ...detail.projectors],
  };
}
