import { describe, expect, it } from "vitest";
import { createTaxQuoteHostPort, productionTaxQuoteProviderMissingMessage } from "@chase-sets/ordering/server";

const quoteInput = {
  buyerAccountId: "acc_buyer",
  sellerAccountId: "acc_seller",
  currencyCode: "usd",
  destinationAddress: {
    name: "Buyer",
    line1: "123 Test St",
    line2: null,
    city: "Columbus",
    state: "OH",
    postalCode: "43215",
    country: "US",
  },
  itemSubtotalAmount: "12.00",
  shippingAmount: "1.00",
} as const;

describe("platform api tax readiness", () => {
  it("refuses production tax quotes when collection requires a provider-backed resolver", async () => {
    const port = createTaxQuoteHostPort({
      deploymentEnvironment: "production",
      taxProviderBackedQuotesRequired: true,
    });

    await expect(port.taxQuoteResolver!.quoteTax(quoteInput)).rejects.toThrow(productionTaxQuoteProviderMissingMessage);
  });

  it("leaves Ordering's own resolver in place everywhere else", () => {
    for (const config of [
      { deploymentEnvironment: "production", taxProviderBackedQuotesRequired: false },
      { deploymentEnvironment: "staging", taxProviderBackedQuotesRequired: true },
      { deploymentEnvironment: "dev", taxProviderBackedQuotesRequired: true },
      { deploymentEnvironment: null, taxProviderBackedQuotesRequired: true },
      {},
    ]) {
      expect(createTaxQuoteHostPort(config)).toEqual({});
    }
  });
});
