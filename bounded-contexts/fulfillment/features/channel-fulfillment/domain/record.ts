import { createHash } from "node:crypto";
import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentIdentity,
  ChannelOrderFulfillmentStatus,
} from "@chase-sets/event-core/public-event-payloads";
import { buildPackagePlan, type PackagePlanLine, type PostagePolicy } from "@chase-sets/product-measures";

export function channelFulfillmentRecordId(identity: ChannelOrderFulfillmentIdentity) {
  // A differing seller or tenant must collide with the original, not create another record.
  const key = JSON.stringify([identity.connectionId, identity.providerKey, identity.externalOrderReference]);
  return `cfr_${createHash("sha256").update(key).digest("hex")}`;
}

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
