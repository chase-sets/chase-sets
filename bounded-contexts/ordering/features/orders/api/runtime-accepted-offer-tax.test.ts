import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import {
  createTaxQuoteHostPort,
  productionTaxQuoteProviderMissingMessage,
} from "../../tax-quotes/domain/required-tax-quotes";
import {
  context,
  createCheckpointStore,
  createOrderingOrderRuntimeForTest,
  createSupplyDb,
  shippingAddress,
} from "./runtime-test-harness";

const offer = {
  offerId: "off_1",
  buyerAccountId: context.audit.forAccountId,
  sellerAccountId: "acc_seller" as typeof context.audit.forAccountId,
  listingId: "lst_1",
  inventoryItemId: "inv_1",
  listingVersion: 1,
  catalogItemId: "cat_1",
  productId: "cat_1::",
  itemTitle: "Card",
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  priceAmount: "150.00",
  marketplaceSalesFeePercentageBps: 0,
  marketplaceSalesFeeFixedAmount: "0.00",
  marketplaceSalesFeeCapAmount: null,
  marketplaceSalesFeeUnitAmount: "0.00",
  sellerNetUnitAmount: "150.00",
  shippingAllowancePercentageBps: 0,
  shippingDestinationSnapshot: shippingAddress,
  termsScheduleId: null,
  termsAgreementId: null,
  termsResolvedAt: "2026-09-01T00:00:00.000Z",
  feeQuoteFingerprint: "sha256:tax-test",
  listingEvidencePolicyId: null,
  listingEvidencePolicyVersion: null,
  listingEvidencePolicyHash: "sha256:tax-test",
  listingEvidenceSnapshot: {
    schemaVersion: 1 as const,
    policyHash: "sha256:tax-test",
    snapshotHash: "sha256:tax-test",
    createdAt: "2026-09-01T00:00:00.000Z",
    evidence: [],
  },
  quantityRequested: 1,
};

function acceptOffers(taxProviderBackedQuotesRequired: boolean) {
  const db = createSupplyDb(() => [
    {
      listingId: "lst_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      itemTitle: "Card",
      itemSubtitle: null,
      selectedOptions: [],
      productSummary: null,
      storageLocationName: null,
      shipFromCode: "CHI",
      priceAmount: "150.00",
      availableQuantity: 5,
      updatedAt: "2026-09-01T00:00:00.000Z",
    },
  ]);
  const { eventStore, readAllEvents } = createInMemoryEventStore();
  const runtime = createOrderingOrderRuntimeForTest({
    db,
    eventStore,
    checkpointStore: createCheckpointStore(),
    shippingQuotePolicy: {
      quote: () => ({
        shippingOption: "standard",
        baseAmount: "4.99",
        discountAmount: "0.00",
        chargeAmount: "4.99",
      }),
    },
    ...(createTaxQuoteHostPort({
      deploymentEnvironment: "production",
      taxProviderBackedQuotesRequired,
    }) as Pick<Parameters<typeof createOrderingOrderRuntimeForTest>[0], "taxQuoteResolver">),
  });
  return { db, runtime, readAllEvents };
}

describe("accepted offers when production requires provider-backed tax quotes", () => {
  it.each(["one offer", "a batch"])("creates no order from %s while no provider is configured", async (kind) => {
    const { db, runtime, readAllEvents } = acceptOffers(true);

    await expect(
      kind === "a batch"
        ? runtime.createOrdersFromAcceptedOfferBatch({ acceptanceBatchId: "ofb_1", offers: [offer] }, context)
        : runtime.createOrdersFromAcceptedOffer(offer, context),
    ).rejects.toThrow(productionTaxQuoteProviderMissingMessage);

    expect(readAllEvents()).toEqual([]);
    expect(db.query.mock.calls.some(([sql]) => /(?:INSERT INTO|UPDATE) ordering_/.test(sql))).toBe(false);
  });

  it("creates the order when production does not require one", async () => {
    const { runtime, readAllEvents } = acceptOffers(false);

    await expect(runtime.createOrdersFromAcceptedOffer(offer, context)).resolves.toMatchObject({
      orderIds: [expect.any(String)],
    });

    expect(readAllEvents().map((event) => event.eventType)).toContain("ordering.order.created");
  });
});
