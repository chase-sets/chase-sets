import { describe, expect, it } from "vitest";
import { PostageLabelProviderError, PostageLiveModeError, PostageRateChangedError, labelDocumentType } from ".";
import type { PostageLabelProvider } from ".";

describe("postage label provider contract", () => {
  it("tells a label document's type from its first bytes only", () => {
    const bytes = (...values: number[]) => Uint8Array.from(values);
    expect(labelDocumentType(new TextEncoder().encode("%PDF-1.7"))).toBe("application/pdf");
    expect(labelDocumentType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe("image/png");
    expect(labelDocumentType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(labelDocumentType(new TextEncoder().encode("<html>"))).toBeNull();
    expect(labelDocumentType(new TextEncoder().encode("%PDF"))).toBeNull();
    expect(labelDocumentType(bytes())).toBeNull();
  });

  it("keeps USPS purchase and void capabilities behind one port", () => {
    const provider = {
      providerName: "contract-test",
      providerMode: "test",
      purchaseUspsLabel: async () => ({
        providerName: "contract-test",
        providerMode: "test",
        providerShipmentId: "provider_shipment_1",
        providerLabelId: "provider_label_1",
        providerRateId: "provider_rate_1",
        carrierName: "USPS",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        labelReference: "provider_label_1",
        labelDocumentUrl: "https://labels.test/label.pdf",
        trackingIdentifier: "940000000000000000",
        postageAmountCents: 499,
        postageCurrency: "USD",
        purchasedAt: "2026-04-02T00:00:00.000Z",
      }),
      voidLabel: async () => ({
        providerName: "contract-test",
        providerMode: "test",
        refundReference: "refund_1",
        refundStatus: "submitted",
        voidedAt: "2026-04-02T00:10:00.000Z",
      }),
    } satisfies PostageLabelProvider;

    expect(provider.providerName).toBe("contract-test");
  });

  it("says nothing was bought only when that is certain", () => {
    const rate = { message: "The price changed.", quotedAmountCents: 499, currentAmountCents: 525 };
    expect(new PostageLabelProviderError({ kind: "provider", message: "No answer." }).nothingBought).toBe(false);
    expect(new PostageRateChangedError(rate).nothingBought).toBe(true);
    expect(new PostageLiveModeError({ message: "Live postage is off." }).nothingBought).toBe(true);
  });

  it("classifies provider capability failures without provider-specific payloads", () => {
    const error = new PostageLabelProviderError({
      kind: "capability",
      capability: "signature-delivery-confirmation",
      message: "Signature delivery confirmation is unavailable.",
      providerName: "contract-test",
      providerMode: "test",
    });

    expect(error.name).toBe("postage_provider_capability_failure");
    expect(error.kind).toBe("capability");
    expect(error.capability).toBe("signature-delivery-confirmation");
    expect(error.providerName).toBe("contract-test");
    expect(error.providerMode).toBe("test");
    expect(error.message).toBe("Signature delivery confirmation is unavailable.");
  });
});
