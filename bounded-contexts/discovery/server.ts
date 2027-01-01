export { createDiscoverySuggestionReader } from "./features/search/api/suggestion-reader-client";
export type {
  GoogleShoppingSyncMerchantClient,
  GoogleShoppingSyncServices,
} from "./features/google-shopping-operations/api/sync-job";
export type { GoogleShoppingSyncMode } from "./features/google-shopping-operations/api/sync-job";
export { createDiscoveryUcpHandlers } from "./support/ucp-support/catalog";
export { createDiscoveryPublicListingLookup } from "./support/market-support/runtime";
export { discoveryRealtimeManifest, discoveryRealtimeTopicPolicyManifest } from "./support/realtime-support/topics";

export type { DiscoveryServices } from "./support/runtime-support/services";

export { createDiscoverySearchEmbeddingEnrichmentRunners } from "./support/runtime-support/worker-jobs";
export { createDiscoverySearchHostPorts } from "./support/runtime-support/search-host-ports";
export { searchEmbeddingWaitingSql } from "./features/search/read-model/waiting-embeddings";
export { aliasSearchContributionEnabled } from "./features/search/domain/alias-rollout";
export {
  DISCOVERY_SEARCH_EMBEDDINGS_ENV_VAR,
  discoverySearchEmbeddingEnrichmentEnabled,
} from "./features/search/domain/embedding-rollout";
export { isGoogleShoppingMarketplaceIndexingEnabled } from "./features/google-shopping-operations/api/feed-row-projection";
export {
  createGoogleShoppingJobRunners,
  createGoogleShoppingScheduledRunners,
  type GoogleShoppingWorkerPorts,
} from "./support/runtime-support/google-shopping-worker-jobs";
export { createDiscoveryPolicyConsoleSource } from "./support/runtime-support/policy-console-source";
export { createDiscoveryDurableJobRetentionTasks } from "./support/runtime-support/google-shopping-worker-jobs";
