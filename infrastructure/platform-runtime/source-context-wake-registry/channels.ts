import { registryEntry } from "../source-context-wake-registry-entry";

export const channelsWakeRegistryEntry = registryEntry({
  sourceContextName: "channels",
  owner: "Channels",
  rolloutState: "not-eligible",
  phase: "phase-3-expansion",
  rolloutWave: "wave-4-deferred-or-not-eligible",
  priorityLane: "bulk",
  expectedEventVolume: "low",
  wakeStoreLoadEstimate: "none",
  affectedProjectionNames: [
    "channels:channel-connection-projection",
    "channels:channel-fulfillment-observation-retry",
    "channels:channel-listing-desired-state-reaction",
    "channels:channel-owned-publication-state",
    "channels:ebay-seller-setup-reconciliation",
    "channels:platform-policy-document-projection",
    "channels:tcgplayer-csv-projection",
    "fulfillment:fulfillment-channel-observation-subscription",
    "fulfillment:fulfillment-channel-tracking-writeback-subscription",
    "pricing:pricing-seller-market-evidence-projection",
  ],
  routeDependencyIds: [
    "channels.activation-to-manual-sync",
    "channels.connect-to-detail",
    "channels.publication-settings-to-detail",
  ],
});
