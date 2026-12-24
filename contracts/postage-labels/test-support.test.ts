import { describe, expect, it } from "vitest";
import { createSandboxPostageLabelProvider } from "./test-support";

describe("sandbox postage label adapter", () => {
  it("creates deterministic test USPS metadata", async () => {
    const provider = createSandboxPostageLabelProvider();

    const label = await provider.purchaseUspsLabel({
      subjectKind: "shipment",
      subjectId: "shp_test_123",
      idempotencyKey: "shipment:shp_test_123:purchase-usps-label:initial",
      serviceLevel: "USPS_GROUND_ADVANTAGE",
      sender: {
        name: "Seller",
        street1: "1 Main St",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        country: "US",
      },
      recipient: {
        name: "Buyer",
        street1: "2 Market St",
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        country: "US",
      },
      package: {
        mailpieceClass: "letter",
        lengthInches: 7,
        widthInches: 5,
        heightInches: 1,
        weightOunces: 4,
      },
    });

    expect(label.providerName).toBe("sandbox-usps");
    expect(label.carrierName).toBe("USPS");
    expect(label.labelDocumentUrl).toContain("shp_test_123");
    // Bought in one step, it can be taken back by another process, by either call.
    const { providerShipmentId, providerLabelId, trackingIdentifier } = label;
    const other = createSandboxPostageLabelProvider();
    await expect(other.voidLabel({ providerShipmentId, providerLabelId, trackingIdentifier })).resolves.toMatchObject({
      refundStatus: "submitted",
    });
    await expect(other.refundUspsShipment!({ providerShipmentId })).resolves.toMatchObject({ status: "submitted" });
  });

  it("quotes the price a purchase charges, buys a shipment once and refuses above a reviewed price", async () => {
    const provider = createSandboxPostageLabelProvider();
    const address = {
      name: "A",
      street1: "1 Main St",
      city: "Austin",
      state: "TX",
      postalCode: "78701",
      country: "US",
    };
    const request = {
      subjectKind: "channel-fulfillment-record" as const,
      subjectId: "cfr_1",
      serviceLevel: "First",
      sender: address,
      recipient: address,
      package: {
        mailpieceClass: "letter" as const,
        lengthInches: 9.5,
        widthInches: 4.125,
        heightInches: 0.1,
        weightOunces: 1,
      },
    };
    const quote = await provider.quoteUspsLabel!(request);
    expect(quote).toMatchObject({ postageAmountCents: 73, postageCurrency: "USD", serviceLevel: "First" });
    const letter = await provider.createUspsShipment!({ ...request, idempotencyKey: "k1" });
    await expect(provider.retrieveUspsShipment!(letter)).resolves.toBeNull();
    const buy = {
      providerShipmentId: letter.providerShipmentId,
      serviceLevel: "First",
      maxPostage: { amountCents: 73, currency: "USD" },
    };
    const bought = await provider.buyUspsShipment!(buy);
    expect(bought).toMatchObject({ postageAmountCents: 73, trackingIdentifier: null });
    await expect(provider.buyUspsShipment!(buy)).resolves.toBe(bought);
    await expect(provider.retrieveUspsShipment!(letter)).resolves.toBe(bought);
    // The label's document is generated for the shipment it names, and refused for any other address.
    const document = await provider.readLabelDocument!({
      providerShipmentId: bought.providerShipmentId,
      labelDocumentUrl: bought.labelDocumentUrl!,
    });
    expect(document.contentType).toBe("application/pdf");
    expect(new TextDecoder().decode(document.bytes)).toContain(bought.providerShipmentId);
    // A document larger than the caller will hold is refused.
    await expect(
      provider.readLabelDocument!({
        providerShipmentId: bought.providerShipmentId,
        labelDocumentUrl: bought.labelDocumentUrl!,
        maxBytes: document.bytes.byteLength - 1,
      }),
    ).rejects.toMatchObject({ name: "postage_provider_error" });
    await expect(
      provider.readLabelDocument!({
        providerShipmentId: bought.providerShipmentId,
        labelDocumentUrl: "https://example.test/label.pdf",
      }),
    ).rejects.toMatchObject({ name: "postage_provider_error" });
    const parcel = await provider.createUspsShipment!({
      ...request,
      serviceLevel: "USPS_GROUND_ADVANTAGE",
      idempotencyKey: "k2",
    });
    await expect(
      provider.buyUspsShipment!({ ...buy, providerShipmentId: parcel.providerShipmentId }),
    ).rejects.toMatchObject({ name: "postage_rate_changed", quotedAmountCents: 73, currentAmountCents: 499 });
    await expect(provider.retrieveUspsShipment!(parcel)).resolves.toBeNull();
  });

  it("never lets one sandbox instance answer for another's shipment", async () => {
    const address = {
      name: "A",
      street1: "1 Main St",
      city: "Austin",
      state: "TX",
      postalCode: "78701",
      country: "US",
    };
    const request = {
      subjectKind: "channel-fulfillment-record" as const,
      subjectId: "cfr_1",
      serviceLevel: "USPS_GROUND_ADVANTAGE",
      sender: address,
      recipient: address,
      package: { mailpieceClass: "parcel" as const, lengthInches: 6, widthInches: 4, heightInches: 1, weightOunces: 3 },
    };
    const first = createSandboxPostageLabelProvider();
    const second = createSandboxPostageLabelProvider();
    const mine = await first.createUspsShipment!({ ...request, idempotencyKey: "op_a" });
    const theirs = await second.createUspsShipment!({ ...request, idempotencyKey: "op_b" });
    expect(mine.providerShipmentId).not.toBe(theirs.providerShipmentId);
    await expect(first.createUspsShipment!({ ...request, idempotencyKey: "op_a" })).resolves.toEqual(mine);
    const buy = { serviceLevel: request.serviceLevel, maxPostage: { amountCents: 499, currency: "USD" } };
    const bought = await second.buyUspsShipment!({ ...buy, providerShipmentId: theirs.providerShipmentId });
    expect(bought.trackingIdentifier).toMatch(/^9400\d{18}$/);
    // The first instance never made the second's shipment: it neither reports it unbought nor buys it.
    await expect(first.retrieveUspsShipment!(theirs)).rejects.toMatchObject({ name: "postage_provider_error" });
    await expect(
      first.buyUspsShipment!({ ...buy, providerShipmentId: theirs.providerShipmentId }),
    ).rejects.toMatchObject({ name: "postage_provider_error" });
    await expect(first.refundUspsShipment!(theirs)).rejects.toMatchObject({ name: "postage_provider_error" });
    await expect(first.retrieveUspsShipment!(mine)).resolves.toBeNull();
  });
});
