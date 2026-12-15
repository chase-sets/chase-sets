import { PostageRateChangedError, type PostageLabelProvider } from "./index";

/** The sandbox's fixed USPS rates: a First-Class letter, then every parcel service. */
function sandboxRateCents(serviceLevel: string) {
  return serviceLevel.trim().toLowerCase() === "first" ? 73 : 499;
}

export function createSandboxPostageLabelProvider(): PostageLabelProvider {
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
    async purchaseUspsLabel(request) {
      const rate = sandboxRateCents(request.serviceLevel);
      if (request.maxPostageAmountCents != null && rate > request.maxPostageAmountCents) {
        throw new PostageRateChangedError({
          message: "The sandbox rate is above the reviewed price.",
          quotedAmountCents: request.maxPostageAmountCents,
          currentAmountCents: rate,
          providerName: "sandbox-usps",
          providerMode: "test",
        });
      }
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
