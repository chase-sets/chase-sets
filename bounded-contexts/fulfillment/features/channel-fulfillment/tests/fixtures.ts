import { vi } from "vitest";
import type { ChannelOrderFulfillmentAcceptedPayload } from "@chase-sets/event-core/public-event-payloads";
import { defaultPostagePolicy } from "@chase-sets/product-measures";
import type { ChannelPackagePlanPorts } from "../api/package-plan-ports";

export const accepted: ChannelOrderFulfillmentAcceptedPayload = {
  accountId: "acc_seller",
  providerKey: "tcgplayer",
  connectionId: "con_1",
  externalOrderReference: "synthetic-order",
  acceptedAt: "2026-09-10T12:00:00.000Z",
  orderedAt: "2026-09-10T10:00:00.000Z",
  status: "active",
  shippingOption: "standard",
  shipTo: {
    name: "Synthetic Recipient",
    line1: "1 Test St",
    city: "Chicago",
    state: "IL",
    postalCode: "60601",
    country: "US",
  },
  lines: [
    {
      saleKey: {
        version: "v1",
        providerKey: "tcgplayer",
        sellerEnvironmentLineage: "lineage",
        orderLineIdentity: "line-1",
      },
      inventoryItemId: "inv_1",
      storageLocationId: "loc_1",
      catalogItemId: "cat_1",
      productId: "prod_1",
      itemTitle: "Synthetic item",
      quantity: 2,
      unitPriceAmount: "250.00",
    },
  ],
  productAmount: "500.00",
  shippingAmount: "2.50",
  currencyCode: "USD",
};

export function largeObservation(count: number): ChannelOrderFulfillmentAcceptedPayload {
  const line = accepted.lines[0]!;
  const lines = Array.from({ length: count }, (_, index) => ({
    ...line,
    productId: `prod_${String(index).padStart(40, "0")}`,
    inventoryItemId: `inv_${index}`,
    saleKey: { ...line.saleKey, orderLineIdentity: `line-${index}` },
    itemTitle: "雪".repeat(74),
  }));
  return { ...accepted, lines, productAmount: (500 * count).toFixed(2) };
}

export function ports() {
  return {
    postagePolicyResolver: vi.fn<ChannelPackagePlanPorts["postagePolicyResolver"]>(async () => defaultPostagePolicy),
    productMeasureResolver: vi.fn<ChannelPackagePlanPorts["productMeasureResolver"]>(async () => []),
    storageLocationShipFromResolver: vi.fn<ChannelPackagePlanPorts["storageLocationShipFromResolver"]>(async () => ({
      name: "Shelf 2",
      ship_from_code: "MAIN",
      ship_from_address: {
        name: "Synthetic Seller",
        line1: "2 Test St",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        country: "US",
      },
      is_archived: true,
    })),
  };
}
