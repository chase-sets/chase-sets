import { createHash } from "node:crypto";
import { vi } from "vitest";
import type {
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentLinePayload,
} from "@chase-sets/event-core/public-event-payloads";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { defaultPostagePolicy } from "@chase-sets/product-measures";
import type { ChannelPackagePlanPorts } from "../api/package-plan-ports";

export const accepted: ChannelOrderFulfillmentAcceptedPayload & {
  shipTo: NonNullable<ChannelOrderFulfillmentAcceptedPayload["shipTo"]>;
  lines: readonly Extract<ChannelOrderFulfillmentLinePayload, { productId: string }>[];
} = {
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

/** A card the seller's TCGplayer listing names and nothing here stocks. */
export function unlinkedLine(
  listing: Readonly<{ condition: string | null; singleCard: boolean }> = { condition: "Near Mint", singleCard: true },
): ChannelOrderFulfillmentLinePayload {
  const { saleKey, storageLocationId } = accepted.lines[0]!;
  return {
    saleKey: { ...saleKey, orderLineIdentity: "unlinked" },
    inventoryItemId: null,
    storageLocationId,
    catalogItemId: null,
    productId: null,
    itemTitle: "Umbreon · Neo Discovery · 13/75",
    quantity: 1,
    unitPriceAmount: "10.00",
    listing,
  };
}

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

/** An order as its channel stream reports it in parts: each part, then the acceptance that completes them. */
export function acceptedInParts(order: ChannelOrderFulfillmentAcceptedPayload, partBytes = 48_000) {
  const { accountId, connectionId, providerKey, externalOrderReference } = order;
  const identity = { accountId, connectionId, providerKey, externalOrderReference };
  const bytes = Buffer.from(JSON.stringify(order));
  const partCount = Math.ceil(bytes.length / partBytes);
  const at = (streamVersion: number) => ({
    id: `evt_${externalOrderReference}_${streamVersion}`,
    streamId: `channels.order-fulfillment-${externalOrderReference}`,
    streamVersion,
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_worker", forAccountId: accountId },
  });
  const parts: TransportEvent[] = Array.from({ length: partCount }, (_, partIndex) =>
    buildTransportEvent(
      "channels.order-fulfillment-observation.accepted-part",
      {
        ...identity,
        partIndex,
        bytes: bytes.subarray(partIndex * partBytes, (partIndex + 1) * partBytes).toString("base64"),
      },
      at(partIndex + 1),
    ),
  );
  const completed = buildTransportEvent(
    "channels.order-fulfillment-observation.accepted",
    { ...identity, status: order.status, partCount, orderSha256: createHash("sha256").update(bytes).digest("hex") },
    at(partCount + 1),
  );
  return { parts, completed };
}

/**
 * A one-page 4x6 label PDF that names its shipment, as any provider might return it. Written by
 * hand, not by a provider's test support, so fulfillment tests depend on no provider. Only
 * printable ASCII is written, so every byte offset in the cross-reference table is exact.
 */
export function labelPdf(text: string): Uint8Array {
  const safe = text.replace(/[^ -~]/g, "?").replace(/[\\()]/g, "\\$&");
  const stream = `BT /F1 14 Tf 24 400 Td (TEST LABEL) Tj 0 -24 Td (${safe}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 288 432] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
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
