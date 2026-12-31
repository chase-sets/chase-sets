import { registryEntry } from "../source-context-wake-registry-entry";

export const pricingWakeRegistryEntry = registryEntry({
  sourceContextName: "pricing",
  owner: "Pricing",
  rolloutState: "not-eligible",
  phase: "phase-3-expansion",
  rolloutWave: "wave-4-deferred-or-not-eligible",
  priorityLane: "bulk",
  expectedEventVolume: "medium",
  wakeStoreLoadEstimate: "low",
  affectedProjectionNames: [
    "collections:collections-saved-list-valuation-projection",
    "marketplace:marketplace-managed-offer-reaction",
    "notifications:notifications-source-facts-outbox-projection",
    "pricing:platform-policy-document-projection",
    "pricing:pricing-economics-overrides-projection",
    "pricing:pricing-forecast-ledger-projection",
    "pricing:pricing-repricing-evaluation-projection",
    "pricing:pricing-repricing-evaluation-reaction",
    "pricing:pricing-repricing-halt-projection",
    "pricing:pricing-repricing-policy-projection",
  ],
  routeDependencyIds: [
    "pricing.seller-desk-repricing-policy-detail-self-refresh",
    "pricing.seller-desk-repricing-policy-list-refresh",
  ],
});
