import type { ChannelEnvironment } from "../../connections/domain/contracts";
import type { ChannelCompositionProfile } from "../../listing-composition/domain/contracts";
import type { OutboundOperationBudget } from "../../outbound-sync/domain/policy";

const environments: readonly ChannelEnvironment[] = ["sandbox", "production"];

/** Chase Sets sends eBay a price and a quantity. Everything else on the listing stays as the seller wrote it. */
export const ebayCompositionProfiles: readonly ChannelCompositionProfile[] = environments.map((environment) => ({
  identity: { providerKey: "ebay", environment },
  derivation: {
    sourceKind: "official-documentation",
    sourceRef:
      "https://developer.ebay.com/api-docs/sell/inventory/resources/inventory_item/methods/bulkUpdatePriceQuantity",
    sourceVersion: "Inventory API v1",
    capturedAt: "2026-12-21T00:00:00Z",
  },
  snapshotPreservedPlaceholder: "chase-sets:snapshot-preserved:ebay",
  title: { mode: "snapshot-preserved", maxLength: 4_096, snapshotField: "product.title" },
  description: { mode: "snapshot-preserved", maxLength: 100_000, snapshotField: "listingDescription" },
  category: { mode: "snapshot-preserved", maxKeyLength: 256, snapshotField: "categoryId" },
  condition: { mode: "snapshot-preserved", maxKeyLength: 256, snapshotField: "condition" },
  attributes: {
    mode: "snapshot-preserved",
    maxCount: 200,
    maxKeyLength: 256,
    maxValueLength: 4_096,
    snapshotField: "product.aspects",
  },
  quantity: { max: 1_000_000, draftField: "quantity" },
  price: { maxAmountMinor: Number.MAX_SAFE_INTEGER, allowedCurrencies: ["USD"], draftField: "price" },
  requiresProviderCatalogItemReference: false,
  requiresProviderProductReference: false,
  conditionDimensionId: null,
  forbiddenPatterns: [],
}));

/** An eBay outage is ridden out for hours before a listing counts as failed. */
const budget: OutboundOperationBudget = {
  maxRequestsPerWindow: 600,
  windowMs: 60_000,
  maxInFlightPerConnection: 8,
  maxAttempts: 50,
  baseBackoffMs: 30_000,
  maxBackoffMs: 600_000,
};
export const ebayOutboundBudgets: Readonly<Record<string, OutboundOperationBudget>> = Object.fromEntries(
  environments.map((environment) => [`ebay:${environment}`, budget]),
);
