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
  });

  it("quotes the price a purchase charges and refuses before buying above a reviewed price", async () => {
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
    const bought = await provider.purchaseUspsLabel({ ...request, idempotencyKey: "k1", maxPostageAmountCents: 73 });
    expect(bought.postageAmountCents).toBe(73);
    await expect(
      provider.purchaseUspsLabel({
        ...request,
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        idempotencyKey: "k2",
        maxPostageAmountCents: 73,
      }),
    ).rejects.toMatchObject({ name: "postage_rate_changed", quotedAmountCents: 73, currentAmountCents: 499 });
  });
});
