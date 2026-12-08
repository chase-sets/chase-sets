import {
  recordDiscoverySearchQuerySignal,
  recordDiscoveryQueryEmbeddingLoad,
  recordDiscoverySearchRetrievalFailure,
} from "@chase-sets/observability";
import type { DiscoveryHostPorts } from "./services";

export function createDiscoverySearchHostPorts(
  searchEmbeddingConfig: DiscoveryHostPorts["searchEmbeddingConfig"],
): Pick<DiscoveryHostPorts, "searchEmbeddingConfig" | "searchTelemetry"> {
  return {
    searchEmbeddingConfig,
    searchTelemetry: {
      recordSearchQuery: recordDiscoverySearchQuerySignal,
      recordQueryEmbeddingLoad: recordDiscoveryQueryEmbeddingLoad,
      recordSearchRetrievalFailure: recordDiscoverySearchRetrievalFailure,
    },
  };
}
