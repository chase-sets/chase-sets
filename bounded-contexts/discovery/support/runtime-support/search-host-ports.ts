import {
  recordDiscoverySearchQuerySignal,
  recordDiscoveryQueryEmbeddingLoad,
  recordDiscoverySearchRetrievalFailure,
} from "@chase-sets/observability";
import { createSearchFacetCache } from "../../features/search/read-model/search-facet-cache";
import type { DiscoveryHostPorts } from "./services";

export function createDiscoverySearchHostPorts(
  searchEmbeddingConfig: DiscoveryHostPorts["searchEmbeddingConfig"],
): Pick<DiscoveryHostPorts, "searchEmbeddingConfig" | "searchTelemetry" | "searchFacetCache"> {
  return {
    searchEmbeddingConfig,
    searchFacetCache: createSearchFacetCache(),
    searchTelemetry: {
      recordSearchQuery: recordDiscoverySearchQuerySignal,
      recordQueryEmbeddingLoad: recordDiscoveryQueryEmbeddingLoad,
      recordSearchRetrievalFailure: recordDiscoverySearchRetrievalFailure,
    },
  };
}
