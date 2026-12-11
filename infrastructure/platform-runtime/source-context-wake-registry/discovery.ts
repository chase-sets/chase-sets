import { registryEntry } from "../source-context-wake-registry-entry";

export const discoveryWakeRegistryEntry = registryEntry({
  sourceContextName: "discovery",
  owner: "Discovery",
  rolloutState: "eligible",
  phase: "phase-3-expansion",
  rolloutWave: "wave-3-platform-expansion",
  priorityLane: "standard",
  expectedEventVolume: "medium",
  wakeStoreLoadEstimate: "low",
  affectedProjectionNames: [
    "discovery:discovery-product-alert-page-projection",
    "discovery:platform-policy-document-projection",
    "customer-feedback:customer-feedback-csat-outcome-fact-projection",
  ],
  routeDependencyIds: [
    "discovery.catalog-publish-to-suggestions-receipt",
    "discovery.item-detail-listing-publication-self-refresh",
    "discovery.item-detail-ship-from-setup-self-refresh",
    "discovery.saved-list-addition-picker-self-refresh",
  ],
});
