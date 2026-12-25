export { createDiscoveryRequestApiClient } from "./support/request-support/api-client";
export { createDiscoverySuggestionReader } from "./features/search/api/suggestion-reader-client";
export { DISCOVERY_SITEMAP_ENTITY_KINDS, DISCOVERY_SITEMAP_PAGE_SIZE } from "./support/market-support/queries";
export type { DiscoverySitemapEntityKind, DiscoverySitemapEntityCounts } from "./support/client-support/contracts";
export {
  appendAnonymousProductAlertCookie,
  ensureAnonymousProductAlertOwnerId,
  readAnonymousProductAlertOwnerId,
} from "./support/request-support/anonymous-product-alert";
export type { GoogleShoppingPayloadInput } from "@chase-sets/google-shopping-export";
export type {
  GoogleShoppingSyncMerchantClient,
  GoogleShoppingSyncProviderResult,
  GoogleShoppingSyncServices,
} from "./features/google-shopping-operations/api/sync-job";
export type { GoogleShoppingSyncMode } from "./features/google-shopping-operations/api/sync-job";
export { createDiscoveryUcpHandlers } from "./support/ucp-support/catalog";
export { createDiscoveryPublicListingLookup } from "./support/market-support/runtime";
export {
  discoveryRealtimeManifest,
  discoveryRealtimeRegistration,
  discoveryRealtimeRouteTopics,
  discoveryRealtimeTopicPolicyManifest,
  discoveryRealtimeTopics,
} from "./support/realtime-support/topics";

export type { DiscoveryServices } from "./support/runtime-support/services";

export { queryVocabularyPolicy } from "./features/search/domain/query-vocabulary-policy";

export { createDiscoverySearchEmbeddingEnrichmentRunners } from "./support/runtime-support/worker-jobs";
export { createDiscoverySearchHostPorts } from "./support/runtime-support/search-host-ports";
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
