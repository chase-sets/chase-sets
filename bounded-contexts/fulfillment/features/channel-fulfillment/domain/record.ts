import { createHash } from "node:crypto";
import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentIdentity,
  ChannelOrderFulfillmentStatus,
} from "@chase-sets/event-core/public-event-payloads";
import {
  buildPackagePlan,
  type PackagePlanLine,
  type PostagePolicy,
  type ProductMeasureSnapshot,
} from "@chase-sets/product-measures";

export function channelFulfillmentRecordId(identity: ChannelOrderFulfillmentIdentity) {
  // A differing seller or tenant must collide with the original, not create another record.
  const key = JSON.stringify([identity.connectionId, identity.providerKey, identity.externalOrderReference]);
  return `cfr_${createHash("sha256").update(key).digest("hex")}`;
}

/**
 * What an order's lines measure. A card that is not linked to a Product measures as any single card
 * does; anything else without a Product has no known size, and none is guessed.
 */
export function channelPlanLines(
  lines: ChannelOrderFulfillmentAcceptedPayload["lines"],
  measures: ReadonlyMap<string, ProductMeasureSnapshot | null>,
): readonly PackagePlanLine[] {
  return lines.map((line) => {
    const { quantity } = line;
    if (line.productId !== null)
      return { productId: line.productId, quantity, measure: measures.get(line.productId) ?? null };
    const productId = line.saleKey.orderLineIdentity;
    return { productId, quantity, measure: line.listing.singleCard ? { ...unlinkedCard, productId } : null };
  });
}

const unlinkedCard = {
  catalogItemId: "",
  selectedOptions: [],
  measureVersion: "unlinked-single-card-v1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.012,
  unitWeightOunces: 0.064,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "conservative-estimate",
} as const satisfies Omit<ProductMeasureSnapshot, "productId">;

export type ChannelRecordState = "awaiting-packing" | "label-attached" | "dispatched" | "delivered" | "cancelled";

export function statusDecision(state: ChannelRecordState, providerStatus: ChannelOrderFulfillmentStatus) {
  if (providerStatus === "active" || state === "cancelled" || state === "delivered") return null;
  return state === "awaiting-packing" ? "cancelled" : "provider-change-flagged";
}

export function createChannelRecord(
  data: ChannelOrderFulfillmentAcceptedPayload,
  policy: PostagePolicy,
  lines: readonly PackagePlanLine[],
  origins: ChannelFulfillmentRecordSnapshot["origins"],
): ChannelFulfillmentRecordSnapshot {
  const input = {
    shippingOption: data.shippingOption,
    itemSubtotalAmount: data.productAmount,
    postagePolicy: {
      ...policy,
      signatureRequiredShippingOptions: [...policy.signatureRequiredShippingOptions, "priority"] as const,
      // No letter holds nothing, so an order that must be tracked is measured and weighed as a parcel.
      ...(data.label === "tracked" ? { maxLetterUnits: 0 } : {}),
    },
  };
  const packagePlan = buildPackagePlan({ ...input, lines });
  // An incomplete plan has no packages, but a known physical flag can still require signature.
  const measured = lines.filter((line) => line.measure !== null);
  const knownPolicy =
    packagePlan.missingProductIds.length && measured.length && policy.signatureRequiredPhysicalFlags.length
      ? buildPackagePlan({ ...input, lines: measured }).postagePolicySnapshot
      : null;
  const snapshot = packagePlan.postagePolicySnapshot;
  const exceptions: Array<ChannelFulfillmentRecordSnapshot["exceptions"][number]> = [];
  if (origins.some((origin) => !origin.shipFrom)) exceptions.push("ship-from-unresolved");
  if (packagePlan.missingProductIds.length) exceptions.push("missing-product-measures");
  return {
    sellerAccountId: data.accountId,
    connectionId: data.connectionId,
    providerKey: data.providerKey,
    externalOrderReference: data.externalOrderReference,
    orderedAt: data.orderedAt,
    acceptedAt: data.acceptedAt,
    status: data.status,
    shippingOption: data.shippingOption,
    lines: data.lines,
    shipTo: data.shipTo && recordedAddress(data.shipTo),
    ...(data.label ? { label: data.label } : {}),
    productAmount: data.productAmount,
    shippingAmount: data.shippingAmount,
    currencyCode: data.currencyCode,
    channelFulfillmentRecordId: channelFulfillmentRecordId(data),
    createdAt: data.acceptedAt,
    origins,
    packagePlan:
      snapshot && knownPolicy?.signatureRequired
        ? {
            ...packagePlan,
            postagePolicySnapshot: {
              ...snapshot,
              signatureRequired: true,
              signatureReasons: knownPolicy.signatureReasons,
              shippingEvidenceTier: knownPolicy.shippingEvidenceTier,
            },
          }
        : packagePlan,
    exceptions,
  };
}

function recordedAddress(address: NonNullable<ChannelOrderFulfillmentAcceptedPayload["shipTo"]>) {
  const { name, line1, line2, city, state, postalCode, country, phone } = address;
  return { name, line1, ...(line2 ? { line2 } : {}), city, state, postalCode, country, ...(phone ? { phone } : {}) };
}
