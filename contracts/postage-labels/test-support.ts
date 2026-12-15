import { createHash } from "node:crypto";
import {
  PostageLabelProviderError,
  PostageRateChangedError,
  type BoughtPostageLabel,
  type PostageLabelProvider,
} from "./index";

/** The sandbox's fixed USPS rates: a First-Class letter, then every parcel service. */
function sandboxRateCents(serviceLevel: string) {
  return serviceLevel.trim().toLowerCase() === "first" ? 73 : 499;
}

/**
 * A shipment id derived from the purchase that asked for it, so ids never repeat across sandbox
 * instances: a stored id can only ever name the shipment its own purchase created.
 */
function sandboxShipmentId(idempotencyKey: string) {
  return `sandbox_shipment_${createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 24)}`;
}

function unknownShipment() {
  return new PostageLabelProviderError({
    kind: "provider",
    message: "The sandbox has no such shipment.",
    providerName: "sandbox-usps",
    providerMode: "test",
  });
}

export function createSandboxPostageLabelProvider(): PostageLabelProvider {
  // Like the real provider, a shipment is bought at most once. A shipment this instance never made
  // is an error, never "not bought": it may be another instance's, bought or not.
  const shipments = new Map<string, { serviceLevel: string; label: BoughtPostageLabel | null }>();
  return {
    providerName: "sandbox-usps",
    providerMode: "test",
    async verifyAddress(request) {
      return {
        providerName: "sandbox-usps",
        providerMode: "test",
        status: "verified",
        checkedAt: new Date().toISOString(),
        address: request.address,
        suggestedAddress: null,
        messages: [],
      };
    },
    async quoteUspsLabel(request) {
      return {
        providerName: "sandbox-usps",
        providerMode: "test",
        carrierName: "USPS",
        serviceLevel: request.serviceLevel,
        postageAmountCents: sandboxRateCents(request.serviceLevel),
        postageCurrency: "USD",
      };
    },
    async createUspsShipment(request) {
      const providerShipmentId = sandboxShipmentId(request.idempotencyKey);
      if (!shipments.has(providerShipmentId))
        shipments.set(providerShipmentId, { serviceLevel: request.serviceLevel, label: null });
      return { providerName: "sandbox-usps", providerMode: "test", providerShipmentId };
    },
    async buyUspsShipment(request) {
      const shipment = shipments.get(request.providerShipmentId);
      if (!shipment) throw unknownShipment();
      if (shipment.label) return shipment.label;
      const rate = sandboxRateCents(shipment.serviceLevel);
      if (request.maxPostage.currency !== "USD" || rate > request.maxPostage.amountCents) {
        throw new PostageRateChangedError({
          message: "The sandbox rate is not the reviewed price.",
          quotedAmountCents: request.maxPostage.amountCents,
          currentAmountCents: rate,
          providerName: "sandbox-usps",
          providerMode: "test",
        });
      }
      const id = request.providerShipmentId;
      shipment.label = {
        providerName: "sandbox-usps",
        providerMode: "test",
        providerShipmentId: id,
        providerLabelId: `${id}_label`,
        carrierName: "USPS",
        serviceLevel: shipment.serviceLevel,
        labelDocumentUrl: `https://sandbox.chasesets.test/labels/${id}.pdf`,
        trackingIdentifier:
          shipment.serviceLevel.trim().toLowerCase() === "first"
            ? null
            : `9400${BigInt(`0x${id.slice(-15)}`)
                .toString()
                .padStart(18, "0")
                .slice(-18)}`,
        postageAmountCents: rate,
        postageCurrency: "USD",
        purchasedAt: new Date().toISOString(),
      };
      return shipment.label;
    },
    async retrieveUspsShipment(request) {
      const shipment = shipments.get(request.providerShipmentId);
      if (!shipment) throw unknownShipment();
      return shipment.label;
    },
    async purchaseUspsLabel(request) {
      const rate = sandboxRateCents(request.serviceLevel);
      const suffix = request.idempotencyKey.replace(/[^a-zA-Z0-9]/g, "").slice(-10) || "TEST";
      return {
        providerName: "sandbox-usps",
        providerMode: "test",
        providerShipmentId: `sandbox_shipment_${suffix}`,
        providerLabelId: `sandbox_label_${suffix}`,
        providerRateId: `sandbox_rate_${request.serviceLevel}`,
        carrierName: "USPS",
        serviceLevel: request.serviceLevel,
        labelReference: `sandbox_label_${suffix}`,
        labelDocumentUrl: `https://sandbox.chasesets.test/labels/${request.subjectId}.pdf`,
        trackingIdentifier: `9400${suffix.padStart(18, "0").slice(0, 18)}`,
        postageAmountCents: rate,
        postageCurrency: "USD",
        purchasedAt: new Date().toISOString(),
      };
    },
    async voidLabel(request) {
      return {
        providerName: "sandbox-usps",
        providerMode: "test",
        refundReference: `sandbox_refund_${request.providerLabelId}`,
        refundStatus: "submitted",
        voidedAt: new Date().toISOString(),
      };
    },
  };
}
