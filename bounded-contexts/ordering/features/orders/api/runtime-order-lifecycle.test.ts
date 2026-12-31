import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { defaultShippingQuotePolicy } from "../domain/policies";
import { defaultShippingRates, type ShippingRates } from "../domain/shipping-rates";
import {
  context,
  createCheckpointStore,
  createOrderingOrderRuntimeForTest,
  createSupplyDb,
  productMeasureForCandidate,
  shipFromAddress,
  shippingAddress,
  taxSnapshot,
  type SupplyCandidate,
} from "./runtime-test-harness";

const exactCommitment = (listingId: string, inventoryItemId: string) => ({
  listingId,
  inventoryItemId,
  listingVersion: 3,
  feeQuoteFingerprint: "sha256:fee-quote",
  listingEvidencePolicyId: "pol_listing_evidence",
  listingEvidencePolicyVersion: 2,
  listingEvidencePolicyHash: "sha256:policy",
  listingEvidenceSnapshot: {
    schemaVersion: 1 as const,
    policyHash: "sha256:policy",
    snapshotHash: `sha256:evidence:${listingId}`,
    createdAt: "2026-03-31T00:00:00.000Z",
    evidence: [],
  },
});

describe("ordering order runtime: order creation and cancellation", () => {
  it("constrains accepted-offer commitments to the accepting seller", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = createSupplyDb((params) => {
      expect(params?.[0]).toBe("lst_1");
      return [
        {
          listingId: "lst_1",
          sellerAccountId: "acc_seller",
          inventoryItemId: "inv_1",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          itemTitle: "Charizard",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          storageLocationName: "North shelf",
          shipFromCode: "CHI",
          priceAmount: "99.00",
          availableQuantity: 1,
          updatedAt: "2026-03-31T00:00:00.000Z",
        },
      ];
    });

    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      carts: {
        listCartLines: async () => [],
        checkout: async () => ({ version: 1 }),
      } as never,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });
    await services.createOrdersFromAcceptedOffer(
      {
        offerId: "off_1",
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        ...exactCommitment("lst_1", "inv_1"),
        catalogItemId: "cat_1",
        productId: "cat_1::",
        itemTitle: "Charizard",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        priceAmount: "10.00",
        marketplaceSalesFeePercentageBps: 500,
        marketplaceSalesFeeFixedAmount: "0.00",
        marketplaceSalesFeeCapAmount: "25.00",
        marketplaceSalesFeeUnitAmount: "0.50",
        sellerNetUnitAmount: "9.50",
        termsScheduleId: "cts_offer",
        termsAgreementId: null,
        termsResolvedAt: "2026-03-31T00:00:00.000Z",
        quantityRequested: 1,
        shippingDestinationSnapshot: shippingAddress,
      },
      context,
    );

    // 1 supply-candidate lookup + 1 read of the card's printing + 1 Order Capacity cap pre-check (m127,
    // non-locking fast path since the seller never set a cap) + 1
    // unconditional Open Order claim insert (untracked would under-count
    // if the seller sets a cap later while this order is still open) + 1 update that uses the place
    // reserved for the offer, in one transaction with that insert (BEGIN and COMMIT) + 1 update and 1 insert that
    // turn the units claimed for the offer into the order's own, in their transaction (BEGIN and COMMIT).
    expect(db.query).toHaveBeenCalledTimes(11);
    const createdEvent = readAllEvents().find((event) => event.eventType === "ordering.order.created");
    expect(createdEvent?.payload).toMatchObject({
      sourceType: "offer-acceptance",
      sourceReferenceId: "off_1",
      sellerAccountId: "acc_seller",
      commercialTermsSnapshot: {
        marketplaceSalesFeeAmount: "0.50",
        sellerNetAmount: "9.50",
        termsScheduleId: "cts_offer",
      },
      lines: [
        expect.objectContaining({
          marketplaceSalesFeeUnitAmount: "0.50",
          marketplaceSalesFeeTotalAmount: "0.50",
          sellerNetUnitAmount: "9.50",
          sellerNetTotalAmount: "9.50",
        }),
      ],
    });
  });

  it("groups accepted offer batches by buyer and seller into one allowance-bearing order", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = createSupplyDb((params) => {
      const listingId = String(params?.[0] ?? "");
      const productId = listingId === "lst_1" ? "cat_1::" : "cat_2::";
      return [
        {
          listingId,
          sellerAccountId: "acc_seller",
          inventoryItemId: productId === "cat_1::" ? "inv_1" : "inv_2",
          catalogItemId: productId === "cat_1::" ? "cat_1" : "cat_2",
          productId,
          itemTitle: productId === "cat_1::" ? "Charizard" : "Blastoise",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          storageLocationName: "A",
          shipFromCode: "A",
          priceAmount: "99.00",
          availableQuantity: 1,
          updatedAt: "2026-03-31T00:00:00.000Z",
        },
      ];
    });

    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      carts: {
        listCartLines: async () => [],
        checkout: async () => ({ version: 1 }),
      } as never,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });

    const result = await services.createOrdersFromAcceptedOfferBatch(
      {
        acceptanceBatchId: "ofb_1",
        offers: [
          {
            offerId: "off_1",
            buyerAccountId: "acc_buyer" as never,
            sellerAccountId: "acc_seller" as never,
            ...exactCommitment("lst_1", "inv_1"),
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            priceAmount: "10.00",
            marketplaceSalesFeePercentageBps: 500,
            marketplaceSalesFeeFixedAmount: "0.00",
            marketplaceSalesFeeCapAmount: "25.00",
            marketplaceSalesFeeUnitAmount: "0.50",
            sellerNetUnitAmount: "9.50",
            shippingAllowancePercentageBps: 500,
            termsScheduleId: "cts_offer",
            termsAgreementId: null,
            termsResolvedAt: "2026-03-31T00:00:00.000Z",
            quantityRequested: 1,
            shippingDestinationSnapshot: shippingAddress,
          },
          {
            offerId: "off_2",
            buyerAccountId: "acc_buyer" as never,
            sellerAccountId: "acc_seller" as never,
            ...exactCommitment("lst_2", "inv_2"),
            catalogItemId: "cat_2",
            productId: "cat_2::",
            itemTitle: "Blastoise",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            priceAmount: "10.00",
            marketplaceSalesFeePercentageBps: 500,
            marketplaceSalesFeeFixedAmount: "0.00",
            marketplaceSalesFeeCapAmount: "25.00",
            marketplaceSalesFeeUnitAmount: "0.50",
            sellerNetUnitAmount: "9.50",
            shippingAllowancePercentageBps: 500,
            termsScheduleId: "cts_offer",
            termsAgreementId: null,
            termsResolvedAt: "2026-03-31T00:00:00.000Z",
            quantityRequested: 1,
            shippingDestinationSnapshot: shippingAddress,
          },
        ],
      },
      context,
    );

    expect(result.orderIds).toHaveLength(1);
    const createdEvent = readAllEvents().find((event) => event.eventType === "ordering.order.created");
    expect(createdEvent?.payload).toMatchObject({
      sourceType: "offer-acceptance",
      sourceReferenceId: "ofb_1",
      buyerAccountId: "acc_buyer",
      sellerAccountId: "acc_seller",
      itemSubtotalAmount: "20.00",
      shippingAllowanceAmount: "0.80",
      shippingOverageAmount: "4.19",
      protectionAmount: "0.20",
      protectionAllowanceAmount: "0.20",
      protectionOverageAmount: "0.00",
      shippingChargeAmount: "4.19",
      totalAmount: "24.19",
      commercialTermsSnapshot: {
        marketplaceSalesFeeAmount: "1.00",
        sellerItemNetAmount: "19.00",
        shippingAllowanceAmount: "0.80",
        sellerShippingPayoutAmount: "4.19",
        protectionAmount: "0.20",
        protectionAllowanceAmount: "0.20",
        protectionOverageAmount: "0.00",
        sellerPayoutAmount: "22.99",
      },
    });
    expect((createdEvent?.payload as { lines?: unknown[] } | undefined)?.lines).toHaveLength(2);
  });

  // Three accepted offers for one buyer: two sealed boxes from one seller, which
  // merge into one order, and one from another seller.
  function createSealedBoxOfferBatch(shippingRatesResolver?: () => Promise<ShippingRates>) {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    // 4.3 ounces each plus 2 ounces of parcel packaging: one box bills as a
    // 7 ounce parcel and two merged boxes as an 11 ounce parcel.
    const sealedBox = (
      listingId: string,
      sellerAccountId: string,
      catalogItemId: string,
      inventoryItemId: string,
      itemTitle: string,
    ): SupplyCandidate => {
      const candidate: SupplyCandidate = {
        listingId,
        sellerAccountId,
        inventoryItemId,
        catalogItemId,
        productId: `${catalogItemId}::`,
        itemTitle,
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        storageLocationName: "A",
        shipFromCode: "A",
        priceAmount: "99.00",
        availableQuantity: 1,
        updatedAt: "2026-03-31T00:00:00.000Z",
      };
      return {
        ...candidate,
        productMeasureSnapshot: {
          ...productMeasureForCandidate(candidate),
          measureVersion: "test-sealed-box-v1",
          unitLengthInches: 7,
          unitWidthInches: 5,
          unitHeightInches: 2,
          unitWeightOunces: 4.3,
          physicalFlags: ["rigid"],
          stackBehavior: "stackable-height",
        },
      };
    };
    const supplyByListingId: Readonly<Record<string, SupplyCandidate>> = {
      lst_1: sealedBox("lst_1", "acc_seller", "cat_1", "inv_1", "Charizard"),
      lst_2: sealedBox("lst_2", "acc_seller", "cat_2", "inv_2", "Blastoise"),
      lst_3: sealedBox("lst_3", "acc_other_seller", "cat_3", "inv_3", "Venusaur"),
    };
    const db = createSupplyDb((params) => {
      const supply = supplyByListingId[String(params?.[0] ?? "")];
      return supply ? [supply] : [];
    });
    const quote = vi.fn(defaultShippingQuotePolicy.quote);
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      carts: {
        listCartLines: async () => [],
        checkout: async () => ({ version: 1 }),
      } as never,
      shippingQuotePolicy: { quote },
      shippingRatesResolver,
    });
    const offer = (offerId: string, listingId: string) => {
      const supply = supplyByListingId[listingId]!;
      return {
        offerId,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: supply.sellerAccountId as never,
        ...exactCommitment(listingId, supply.inventoryItemId),
        catalogItemId: supply.catalogItemId,
        productId: supply.productId,
        itemTitle: supply.itemTitle,
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        priceAmount: "10.00",
        marketplaceSalesFeePercentageBps: 500,
        marketplaceSalesFeeFixedAmount: "0.00",
        marketplaceSalesFeeCapAmount: "25.00",
        marketplaceSalesFeeUnitAmount: "0.50",
        sellerNetUnitAmount: "9.50",
        shippingAllowancePercentageBps: 500,
        termsScheduleId: "cts_offer",
        termsAgreementId: null,
        termsResolvedAt: "2026-03-31T00:00:00.000Z",
        quantityRequested: 1,
        shippingDestinationSnapshot: shippingAddress,
      };
    };
    const createdOrders = () =>
      readAllEvents()
        .filter((event) => event.eventType === "ordering.order.created")
        .map(
          (event) =>
            event.payload as Readonly<{
              sellerAccountId: string;
              commercialTermsSnapshot: Readonly<{ shippingRates?: ShippingRates }>;
            }>,
        );
    const createBatch = (acceptanceBatchId: string) =>
      services.createOrdersFromAcceptedOfferBatch(
        {
          acceptanceBatchId,
          offers: [offer("off_1", "lst_1"), offer("off_2", "lst_2"), offer("off_3", "lst_3")],
        },
        context,
      );
    return { quote, createdOrders, createBatch };
  }

  it("records the Shipping Rates the default policy quoted on merged and unmerged accepted offer batch orders", async () => {
    const { quote, createdOrders, createBatch } = createSealedBoxOfferBatch();

    const result = await createBatch("ofb_recorded_rates");

    expect(result.orderIds).toHaveLength(2);
    const mergedOrder = createdOrders().find((order) => order.sellerAccountId === "acc_seller");
    const unmergedOrder = createdOrders().find((order) => order.sellerAccountId === "acc_other_seller");

    // The merged order is re-quoted as one 11 ounce parcel: 499 + 7 x 32 cents.
    expect(mergedOrder).toMatchObject({
      sourceReferenceId: "ofb_recorded_rates",
      itemSubtotalAmount: "20.00",
      shippingBaseAmount: "7.23",
      shippingDiscountAmount: "0.80",
      shippingAllowanceAmount: "0.80",
      shippingOverageAmount: "6.43",
      protectionAmount: "0.20",
      protectionAllowanceAmount: "0.20",
      protectionOverageAmount: "0.00",
      shippingChargeAmount: "6.43",
      totalAmount: "26.43",
      shippingPlanSnapshot: { packageCount: 1, packages: [{ mailpieceClass: "parcel", billableWeightOunces: 11 }] },
      commercialTermsSnapshot: {
        sellerItemNetAmount: "19.00",
        shippingAllowanceAmount: "0.80",
        sellerShippingPayoutAmount: "6.43",
        sellerPayoutAmount: "25.23",
      },
    });
    // The unmerged order keeps its own 7 ounce parcel quote: 499 + 3 x 32 cents.
    expect(unmergedOrder).toMatchObject({
      sourceReferenceId: "ofb_recorded_rates",
      itemSubtotalAmount: "10.00",
      shippingBaseAmount: "5.95",
      shippingDiscountAmount: "0.40",
      shippingAllowanceAmount: "0.40",
      shippingOverageAmount: "5.55",
      protectionAmount: "0.10",
      protectionAllowanceAmount: "0.10",
      protectionOverageAmount: "0.00",
      shippingChargeAmount: "5.55",
      totalAmount: "15.55",
      shippingPlanSnapshot: { packageCount: 1, packages: [{ mailpieceClass: "parcel", billableWeightOunces: 7 }] },
    });

    const mergeQuote = quote.mock.calls.find(
      ([quoted]) => quoted.packagePlan.packages[0]?.billableWeightOunces === 11,
    )?.[0];
    expect(mergeQuote).toMatchObject({ sellerAccountId: "acc_seller", itemSubtotalAmount: "20.00" });
    expect(mergedOrder?.commercialTermsSnapshot.shippingRates).toEqual(defaultShippingRates);
    expect(mergedOrder?.commercialTermsSnapshot.shippingRates).toEqual(mergeQuote?.shippingRates);
    expect(unmergedOrder?.commercialTermsSnapshot.shippingRates).toEqual(defaultShippingRates);
    for (const [quoted] of quote.mock.calls) {
      expect(quoted.shippingRates).toEqual(defaultShippingRates);
    }
  });

  it("resolves the Shipping Rates once for an accepted offer batch and charges and records them on every order", async () => {
    // An 11 ounce standard parcel is 600 + 8 x 50 cents under these rates, and a 7 ounce one 600 + 4 x 50.
    const revisedRates: ShippingRates = {
      letterAmount: "2.00",
      standardParcelAmount: "6.00",
      expeditedParcelAmount: "8.50",
      priorityParcelAmount: "11.00",
      parcelIncludedOunces: 3,
      parcelAdditionalOunceAmount: "0.50",
    };
    // A second resolution, for another offer or for the merge, would reject.
    const shippingRatesResolver = vi
      .fn<() => Promise<ShippingRates>>()
      .mockResolvedValueOnce(revisedRates)
      .mockRejectedValue(new Error("The Shipping Rates were resolved more than once in one batch."));
    const { quote, createdOrders, createBatch } = createSealedBoxOfferBatch(shippingRatesResolver);

    const result = await createBatch("ofb_resolved_rates");

    expect(shippingRatesResolver).toHaveBeenCalledTimes(1);
    expect(result.orderIds).toHaveLength(2);
    const mergedOrder = createdOrders().find((order) => order.sellerAccountId === "acc_seller");
    const unmergedOrder = createdOrders().find((order) => order.sellerAccountId === "acc_other_seller");
    expect(mergedOrder).toMatchObject({
      itemSubtotalAmount: "20.00",
      shippingBaseAmount: "10.00",
      shippingDiscountAmount: "0.80",
      shippingOverageAmount: "9.20",
      shippingChargeAmount: "9.20",
      totalAmount: "29.20",
      shippingPlanSnapshot: { packageCount: 1, packages: [{ mailpieceClass: "parcel", billableWeightOunces: 11 }] },
      commercialTermsSnapshot: { shippingRates: revisedRates },
    });
    expect(unmergedOrder).toMatchObject({
      itemSubtotalAmount: "10.00",
      shippingBaseAmount: "8.00",
      shippingDiscountAmount: "0.40",
      shippingOverageAmount: "7.60",
      shippingChargeAmount: "7.60",
      totalAmount: "17.60",
      shippingPlanSnapshot: { packageCount: 1, packages: [{ mailpieceClass: "parcel", billableWeightOunces: 7 }] },
      commercialTermsSnapshot: { shippingRates: revisedRates },
    });
    // Each offer's own plan and the merge re-quote all applied the one resolved revision.
    expect(quote).toHaveBeenCalledTimes(4);
    for (const [quoted] of quote.mock.calls) {
      expect(quoted.shippingRates).toBe(revisedRates);
    }
  });

  it("creates no order from an accepted offer batch while the Shipping Rates cannot be resolved", async () => {
    const unavailable = new Error("Shipping Rates Policy is unavailable.");
    const shippingRatesResolver = vi
      .fn<() => Promise<ShippingRates>>()
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValue(defaultShippingRates);
    const { quote, createdOrders, createBatch } = createSealedBoxOfferBatch(shippingRatesResolver);

    await expect(createBatch("ofb_rates_unavailable")).rejects.toBe(unavailable);

    expect(createdOrders()).toEqual([]);
    expect(quote).not.toHaveBeenCalled();

    // The same batch creates its orders once the rates resolve.
    expect((await createBatch("ofb_rates_unavailable")).orderIds).toHaveLength(2);
  });

  it("creates buy-now orders from the requested listing only", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = createSupplyDb((params) => {
      expect(params?.[0]).toBe("lst_buy_now");
      return [
        {
          listingId: "lst_buy_now",
          sellerAccountId: "acc_seller",
          inventoryItemId: "inv_buy_now",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          itemTitle: "Charizard",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          storageLocationName: "North shelf",
          shipFromCode: "CHI",
          priceAmount: "12.00",
          availableQuantity: 2,
          updatedAt: "2026-03-31T00:00:00.000Z",
        },
      ];
    });

    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      carts: {
        listCartLines: async () => [],
        checkout: async () => ({ version: 1 }),
      } as never,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });

    await services.createOrdersFromCheckout(
      {
        buyerAccountId: "acc_buyer" as never,
        checkoutSessionId: "chk_buy_now",
        sourceType: "buy-now",
        shippingOption: "standard",
        shippingAddress,
        lines: [
          {
            listingId: "lst_buy_now",
            cartLineId: null,
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            quantity: 1,
          },
        ],
      },
      context,
    );

    const createdEvent = readAllEvents().find((event) => event.eventType === "ordering.order.created");
    expect(createdEvent?.payload).toMatchObject({
      sourceType: "buy-now",
      sourceReferenceId: "chk_buy_now",
      lines: [
        expect.objectContaining({
          listingId: "lst_buy_now",
          inventoryItemId: "inv_buy_now",
          unitPriceAmount: "12.00",
        }),
      ],
    });
  });

  it("copies each listing fee-lock tranche into order lines for settlement", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = createSupplyDb(() => [
      {
        listingId: "lst_fee_locks",
        sellerAccountId: "acc_seller",
        inventoryItemId: "inv_fee_locks",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        itemTitle: "Charizard",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        storageLocationName: "North shelf",
        shipFromCode: "CHI",
        priceAmount: "12.00",
        availableQuantity: 3,
        feeLocks: [
          {
            unitCount: 2,
            terms: {
              shippingAllowancePercentageBps: 500,
              termsScheduleId: "cts_founder",
              termsAgreementId: "cta_founder",
              termsResolvedAt: "2026-07-01T00:00:00.000Z",
            },
            marketplaceSalesFeeUnitAmount: "0.00",
            sellerNetUnitAmount: "12.00",
          },
          {
            unitCount: 1,
            terms: {
              shippingAllowancePercentageBps: 500,
              termsScheduleId: "cts_standard",
              termsAgreementId: null,
              termsResolvedAt: "2026-09-01T00:00:00.000Z",
            },
            marketplaceSalesFeeUnitAmount: "0.60",
            sellerNetUnitAmount: "11.40",
          },
        ],
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    ]);
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      carts: { listCartLines: async () => [], checkout: async () => ({ version: 1 }) } as never,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });

    await services.createOrdersFromCheckout(
      {
        buyerAccountId: "acc_buyer" as never,
        checkoutSessionId: "chk_fee_locks",
        sourceType: "buy-now",
        shippingOption: "standard",
        shippingAddress,
        lines: [
          {
            listingId: "lst_fee_locks",
            cartLineId: null,
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            quantity: 3,
          },
        ],
      },
      context,
    );

    const created = readAllEvents().find((event) => event.eventType === "ordering.order.created");
    expect(created?.payload).toMatchObject({
      commercialTermsSnapshot: {
        marketplaceSalesFeeAmount: "0.60",
        termsScheduleId: null,
        termsAgreementId: null,
      },
      lines: [
        expect.objectContaining({
          quantity: 1,
          marketplaceSalesFeeUnitAmount: "0.60",
        }),
        expect.objectContaining({
          quantity: 2,
          marketplaceSalesFeeUnitAmount: "0.00",
        }),
      ],
    });
  });

  it("threads byte-exact capped listing economics into a multi-quantity order", async () => {
    const examples = [
      { productId: "cat_10::", price: "10.00", quantity: 1, fee: "0.50", net: "9.50" },
      { productId: "cat_400::", price: "400.00", quantity: 1, fee: "20.00", net: "380.00" },
      { productId: "cat_600::", price: "600.00", quantity: 1, fee: "25.00", net: "575.00" },
      { productId: "cat_1000::", price: "1000.00", quantity: 3, fee: "25.00", net: "975.00" },
    ] as const;
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = createSupplyDb((params) => {
      const lookup = String(params?.[0]);
      const example = examples.find(
        (candidate) => candidate.productId === lookup || `lst_${candidate.price}` === lookup,
      )!;
      const productId = example.productId;
      return [
        {
          listingId: `lst_${example.price}`,
          sellerAccountId: "acc_seller",
          inventoryItemId: `inv_${example.price}`,
          catalogItemId: productId.split("::")[0]!,
          productId,
          itemTitle: `$${example.price} item`,
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          storageLocationName: "North shelf",
          shipFromCode: "CHI",
          priceAmount: example.price,
          availableQuantity: example.quantity,
          feeLocks: [
            {
              unitCount: example.quantity,
              terms: {
                marketplaceSalesFeePercentageBps: 500,
                marketplaceSalesFeeFixedAmount: "0.00",
                marketplaceSalesFeeCapAmount: "25.00",
                shippingAllowancePercentageBps: 500,
                termsScheduleId: "cts_standard",
                termsAgreementId: null,
                termsResolvedAt: "2026-07-12T00:00:00.000Z",
              },
              marketplaceSalesFeeUnitAmount: example.fee,
              sellerNetUnitAmount: example.net,
            },
          ],
          updatedAt: "2026-07-12T00:00:00.000Z",
        },
      ];
    });
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      carts: { listCartLines: async () => [], checkout: async () => ({ version: 1 }) } as never,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });

    await services.createOrdersFromCheckout(
      {
        buyerAccountId: "acc_buyer" as never,
        checkoutSessionId: "chk_cap_examples",
        sourceType: "buy-now",
        shippingOption: "standard",
        shippingAddress,
        lines: examples.map((example) => ({
          listingId: `lst_${example.price}`,
          cartLineId: null,
          catalogItemId: example.productId.split("::")[0]!,
          productId: example.productId,
          itemTitle: `$${example.price} item`,
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          quantity: example.quantity,
        })),
      },
      context,
    );

    const created = readAllEvents().find((event) => event.eventType === "ordering.order.created");
    expect(created?.payload).toMatchObject({
      itemSubtotalAmount: "4010.00",
      commercialTermsSnapshot: {
        marketplaceSalesFeeAmount: "120.50",
        sellerNetAmount: "3889.50",
        marketplaceSalesFeeLines: examples.map((example) => ({
          unitPriceAmount: example.price,
          quantity: example.quantity,
          marketplaceSalesFeePercentageBps: 500,
          marketplaceSalesFeeFixedAmount: "0.00",
          marketplaceSalesFeeCapAmount: "25.00",
          marketplaceSalesFeeUnitAmount: example.fee,
          marketplaceSalesFeeTotalAmount: example.quantity === 1 ? example.fee : "75.00",
        })),
      },
    });
  });

  it("reuses orders already created for a checkout session", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
        expect(sql).toContain("FROM ordering_order_source_claims");
        expect(params).toEqual(["cart-checkout", "chk_existing"]);
        return {
          rows: [
            {
              source_type: "cart-checkout",
              source_reference_id: "chk_existing",
              buyer_account_id: "acc_buyer",
              order_ids: ["ord_existing"],
              status: "created",
            },
          ],
        };
      }),
    };

    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      carts: {
        listCartLines: async () => [],
        checkout: async () => ({ version: 1 }),
      } as never,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });

    const result = await services.createOrdersFromCheckout(
      {
        buyerAccountId: "acc_buyer" as never,
        checkoutSessionId: "chk_existing",
        sourceType: "cart-checkout",
        shippingOption: "standard",
        shippingAddress,
        lines: [
          {
            listingId: null,
            cartLineId: "cli_1",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            quantity: 1,
          },
        ],
      },
      context,
    );

    expect(result.orderIds).toEqual(["ord_existing"]);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(readAllEvents()).toEqual([]);
  });

  it("releases inventory reservations when a buyer cancels a pending order", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();

    const db = {
      connect: async () => ({ query: db.query, release: () => {} }),
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM ordering_order_pages")) {
          return {
            rows: [
              {
                order_id: "ord_1",
                source_type: "cart-checkout",
                source_reference_id: null,
                buyer_account_id: "acc_buyer",
                buyer_display_name: "Buyer",
                seller_account_id: "acc_seller",
                seller_display_name: "Seller",
                shipping_option: "standard",
                item_subtotal_amount: "20.00",
                shipping_base_amount: "4.99",
                shipping_discount_amount: "0.00",
                shipping_charge_amount: "4.99",
                sales_tax_amount: "0.00",
                total_amount: "24.99",
                marketplace_sales_fee_amount: "1.00",
                seller_net_amount: "19.00",
                taxable_amount: "24.99",
                tax_jurisdiction_country: "US",
                tax_jurisdiction_state: "IL",
                tax_rate_bps: 0,
                tax_provider_name: "local-tax-stub",
                tax_provider_quote_reference: null,
                tax_quoted_at: "2026-03-31T00:00:00.000Z",
                terms_schedule_id: "cts_default",
                terms_agreement_id: null,
                terms_resolved_at: "2026-03-31T00:00:00.000Z",
                status: "pending-payment",
                created_at: "2026-03-31T00:00:00.000Z",
                updated_at: "2026-03-31T00:00:00.000Z",
                cancelled_at: null,
                cancellation_reason: null,
                ready_for_fulfillment_at: null,
                line_count: 1,
                total_quantity: 1,
              },
            ],
          };
        }

        if (sql.includes("FROM ordering_order_line_pages")) {
          return {
            rows: [],
          };
        }

        if (sql.includes("FROM ordering_order_hold_pages")) {
          return {
            rows: [
              {
                hold_id: "hld_1",
                inventory_item_id: "inv_1",
                seller_account_id: "acc_seller",
                quantity: 1,
                status: "active",
                created_at: "2026-03-31T00:00:00.000Z",
                released_at: null,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };

    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      carts: {
        listCartLines: async () => [],
        checkout: async () => ({ version: 1 }),
      } as never,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });

    await services.commandHandler({
      streamId: "ordering.order-ord_1",
      command: {
        type: "CreateOrder",
        orderId: "ord_1" as never,
        sourceType: "cart-checkout",
        sourceReferenceId: null,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        itemSubtotalAmount: "20.00",
        shippingBaseAmount: "4.99",
        shippingDiscountAmount: "0.00",
        shippingChargeAmount: "4.99",
        shippingPlanSnapshot: {} as never,
        salesTaxAmount: "0.00",
        taxSnapshot,
        totalAmount: "24.99",
        shippingDestinationSnapshot: shippingAddress,
        shippingOriginSnapshot: shipFromAddress,
        commercialTermsSnapshot: {
          marketplaceSalesFeeAmount: "1.00",
          sellerNetAmount: "19.00",
          termsScheduleId: "cts_default",
          termsAgreementId: null,
          termsResolvedAt: "2026-03-31T00:00:00.000Z",
        },
        lines: [
          {
            lineId: "oli_1" as never,
            listingId: "lst_1",
            inventoryItemId: "inv_1",
            catalogItemId: "cat_1",
            productId: "cat_1::" as never,
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            gradedCard: null,
            unitPriceAmount: "20.00",
            quantity: 1,
            lineTotalAmount: "20.00",
            marketplaceSalesFeeUnitAmount: "1.00",
            marketplaceSalesFeeTotalAmount: "1.00",
            sellerNetUnitAmount: "19.00",
            sellerNetTotalAmount: "19.00",
          },
        ],
        reservationRequests: [
          {
            reservationRequestId: "rsv_1",
            inventoryItemId: "inv_1",
            sellerAccountId: "acc_seller",
            quantity: 1,
          },
        ],
      },
      context,
    });
    await services.commandHandler({
      streamId: "ordering.order-ord_1",
      command: {
        type: "RecordReservationConfirmed",
        reservationRequestId: "rsv_1",
        holdId: "hld_1",
        confirmedAt: "2026-03-31T00:00:00.000Z",
      },
      context,
    });

    await services.cancelPurchase({ orderId: "ord_1", buyerAccountId: "acc_buyer" }, context);

    const cancellationEvent = readAllEvents().find((event) => event.eventType === "ordering.order.cancelled");
    expect(cancellationEvent?.payload).toMatchObject({
      reason: "buyer-cancelled",
      reservationRequests: [
        expect.objectContaining({
          reservationRequestId: "rsv_1",
          holdId: "hld_1",
          status: "confirmed",
        }),
      ],
    });
  });

  it("lets a buyer cancel a paid purchase before fulfillment packing starts", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      connect: async () => ({ query: db.query, release: () => {} }),
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM ordering_order_pages")) {
          return {
            rows: [
              {
                order_id: "ord_1",
                source_type: "cart-checkout",
                source_reference_id: null,
                buyer_account_id: "acc_buyer",
                buyer_display_name: "Buyer",
                seller_account_id: "acc_seller",
                seller_display_name: "Seller",
                shipping_option: "standard",
                item_subtotal_amount: "20.00",
                shipping_base_amount: "4.99",
                shipping_discount_amount: "0.00",
                shipping_allowance_amount: "4.99",
                shipping_overage_amount: "0.00",
                shipping_charge_amount: "4.99",
                sales_tax_amount: "0.00",
                total_amount: "24.99",
                marketplace_sales_fee_amount: "1.00",
                seller_net_amount: "19.00",
                seller_item_net_amount: "19.00",
                seller_payout_amount: "23.99",
                shipping_allowance_percentage_bps: 500,
                taxable_amount: "24.99",
                tax_jurisdiction_country: "US",
                tax_jurisdiction_state: "IL",
                tax_rate_bps: 0,
                tax_provider_name: "local-tax-stub",
                tax_provider_quote_reference: null,
                tax_quoted_at: "2026-03-31T00:00:00.000Z",
                shipping_destination_snapshot: shippingAddress,
                shipping_origin_snapshot: shipFromAddress,
                terms_schedule_id: "cts_default",
                terms_agreement_id: null,
                terms_resolved_at: "2026-03-31T00:00:00.000Z",
                status: "ready-for-fulfillment",
                created_at: "2026-03-31T00:00:00.000Z",
                updated_at: "2026-04-01T00:00:00.000Z",
                cancelled_at: null,
                cancellation_reason: null,
                ready_for_fulfillment_at: "2026-04-01T00:00:00.000Z",
                self_service_cancellation_available: true,
                cancellation_unavailable_reason: null,
                line_count: 1,
                total_quantity: 1,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };

    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });

    await services.commandHandler({
      streamId: "ordering.order-ord_1",
      command: {
        type: "CreateOrder",
        orderId: "ord_1" as never,
        sourceType: "cart-checkout",
        sourceReferenceId: null,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        itemSubtotalAmount: "20.00",
        shippingBaseAmount: "4.99",
        shippingDiscountAmount: "0.00",
        shippingChargeAmount: "4.99",
        shippingPlanSnapshot: {} as never,
        salesTaxAmount: "0.00",
        taxSnapshot,
        totalAmount: "24.99",
        shippingDestinationSnapshot: shippingAddress,
        shippingOriginSnapshot: shipFromAddress,
        commercialTermsSnapshot: {
          marketplaceSalesFeeAmount: "1.00",
          sellerNetAmount: "19.00",
          termsScheduleId: "cts_default",
          termsAgreementId: null,
          termsResolvedAt: "2026-03-31T00:00:00.000Z",
        },
        lines: [
          {
            lineId: "oli_1" as never,
            listingId: "lst_1",
            inventoryItemId: "inv_1",
            catalogItemId: "cat_1",
            productId: "cat_1::" as never,
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            gradedCard: null,
            unitPriceAmount: "20.00",
            quantity: 1,
            lineTotalAmount: "20.00",
            marketplaceSalesFeeUnitAmount: "1.00",
            marketplaceSalesFeeTotalAmount: "1.00",
            sellerNetUnitAmount: "19.00",
            sellerNetTotalAmount: "19.00",
          },
        ],
        reservationRequests: [
          {
            reservationRequestId: "rsv_1",
            inventoryItemId: "inv_1",
            sellerAccountId: "acc_seller",
            quantity: 1,
          },
        ],
      },
      context,
    });
    await services.commandHandler({
      streamId: "ordering.order-ord_1",
      command: {
        type: "RecordReservationConfirmed",
        reservationRequestId: "rsv_1",
        holdId: "hld_1",
        confirmedAt: "2026-03-31T00:01:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "ordering.order-ord_1",
      command: {
        type: "MarkReadyForFulfillment",
        readyForFulfillmentAt: "2026-04-01T00:00:00.000Z",
      },
      context,
    });

    await services.cancelPurchase({ orderId: "ord_1", buyerAccountId: "acc_buyer" }, context);

    expect(readAllEvents().some((event) => event.eventType === "ordering.order.cancelled")).toBe(true);
  });

  it("routes buyer cancellation to support after fulfillment packing starts", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM ordering_order_pages")) {
          return {
            rows: [
              {
                order_id: "ord_1",
                source_type: "cart-checkout",
                source_reference_id: null,
                buyer_account_id: "acc_buyer",
                buyer_display_name: "Buyer",
                seller_account_id: "acc_seller",
                seller_display_name: "Seller",
                shipping_option: "standard",
                item_subtotal_amount: "20.00",
                shipping_base_amount: "4.99",
                shipping_discount_amount: "0.00",
                shipping_allowance_amount: "4.99",
                shipping_overage_amount: "0.00",
                shipping_charge_amount: "4.99",
                sales_tax_amount: "0.00",
                total_amount: "24.99",
                marketplace_sales_fee_amount: "1.00",
                seller_net_amount: "19.00",
                seller_item_net_amount: "19.00",
                seller_payout_amount: "23.99",
                shipping_allowance_percentage_bps: 500,
                taxable_amount: "24.99",
                tax_jurisdiction_country: "US",
                tax_jurisdiction_state: "IL",
                tax_rate_bps: 0,
                tax_provider_name: "local-tax-stub",
                tax_provider_quote_reference: null,
                tax_quoted_at: "2026-03-31T00:00:00.000Z",
                shipping_destination_snapshot: shippingAddress,
                shipping_origin_snapshot: shipFromAddress,
                terms_schedule_id: "cts_default",
                terms_agreement_id: null,
                terms_resolved_at: "2026-03-31T00:00:00.000Z",
                status: "ready-for-fulfillment",
                created_at: "2026-03-31T00:00:00.000Z",
                updated_at: "2026-04-01T00:00:00.000Z",
                cancelled_at: null,
                cancellation_reason: null,
                ready_for_fulfillment_at: "2026-04-01T00:00:00.000Z",
                self_service_cancellation_available: false,
                cancellation_unavailable_reason: "fulfillment-started",
                line_count: 1,
                total_quantity: 1,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };

    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });

    await expect(services.cancelPurchase({ orderId: "ord_1", buyerAccountId: "acc_buyer" }, context)).rejects.toThrow(
      "Purchase cancellation is now handled through support because fulfillment has started.",
    );
  });
});

describe("ordering order runtime: buyer cancellation across hold phases", () => {
  /** The purchase row Ordering's read model answers for one payment phase. */
  function purchaseRow(
    orderId: string,
    phase: Readonly<{
      status: string;
      self_service_cancellation_available: boolean;
      cancellation_unavailable_reason: string | null;
    }>,
  ) {
    return {
      order_id: orderId,
      source_type: "cart-checkout",
      source_reference_id: null,
      buyer_account_id: "acc_buyer",
      buyer_display_name: "Buyer",
      seller_account_id: "acc_seller",
      seller_display_name: "Seller",
      shipping_option: "standard",
      item_subtotal_amount: "20.00",
      shipping_base_amount: "4.99",
      shipping_discount_amount: "0.00",
      shipping_allowance_amount: "4.99",
      shipping_overage_amount: "0.00",
      shipping_charge_amount: "4.99",
      sales_tax_amount: "0.00",
      total_amount: "24.99",
      marketplace_sales_fee_amount: "1.00",
      seller_net_amount: "19.00",
      seller_item_net_amount: "19.00",
      seller_payout_amount: "23.99",
      shipping_allowance_percentage_bps: 500,
      taxable_amount: "24.99",
      tax_jurisdiction_country: "US",
      tax_jurisdiction_state: "IL",
      tax_rate_bps: 0,
      tax_provider_name: "local-tax-stub",
      tax_provider_quote_reference: null,
      tax_quoted_at: "2026-03-31T00:00:00.000Z",
      shipping_destination_snapshot: shippingAddress,
      shipping_origin_snapshot: shipFromAddress,
      terms_schedule_id: "cts_default",
      terms_agreement_id: null,
      terms_resolved_at: "2026-03-31T00:00:00.000Z",
      pending_payment_at: "2026-03-31T00:01:00.000Z",
      payment_deadline_at: "2026-03-31T01:01:00.000Z",
      payment_deadline_policy: "card-standard",
      created_at: "2026-03-31T00:00:00.000Z",
      updated_at: "2026-03-31T00:01:00.000Z",
      cancelled_at: null,
      cancellation_reason: null,
      ready_for_fulfillment_at: null,
      line_count: 1,
      total_quantity: 2,
      ...phase,
    };
  }

  async function pendingPaymentOrders(phases: Record<string, Parameters<typeof purchaseRow>[1]>) {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      connect: async () => ({ query: db.query, release: () => {} }),
      query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
        if (sql.includes("FROM ordering_order_pages")) {
          const orderId = String(params?.[0] ?? "");
          const phase = phases[orderId];
          return { rows: phase && params?.[1] === "acc_buyer" ? [purchaseRow(orderId, phase)] : [] };
        }
        return { rows: [] };
      }),
    };
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      shippingQuotePolicy: {
        quote: () => ({ shippingOption: "standard", baseAmount: "4.99", discountAmount: "0.00", chargeAmount: "4.99" }),
      },
    });

    for (const orderId of Object.keys(phases)) {
      await services.commandHandler({
        streamId: `ordering.order-${orderId}`,
        command: {
          type: "CreateOrder",
          orderId: orderId as never,
          sourceType: "cart-checkout",
          sourceReferenceId: null,
          buyerAccountId: "acc_buyer" as never,
          sellerAccountId: "acc_seller" as never,
          shippingOption: "standard",
          itemSubtotalAmount: "20.00",
          shippingBaseAmount: "4.99",
          shippingDiscountAmount: "0.00",
          shippingChargeAmount: "4.99",
          shippingPlanSnapshot: {} as never,
          salesTaxAmount: "0.00",
          taxSnapshot,
          totalAmount: "24.99",
          shippingDestinationSnapshot: shippingAddress,
          shippingOriginSnapshot: shipFromAddress,
          commercialTermsSnapshot: {
            marketplaceSalesFeeAmount: "1.00",
            sellerNetAmount: "19.00",
            termsScheduleId: "cts_default",
            termsAgreementId: null,
            termsResolvedAt: "2026-03-31T00:00:00.000Z",
          },
          lines: [
            {
              lineId: `oli_${orderId}` as never,
              listingId: "lst_1",
              inventoryItemId: `inv_${orderId}`,
              catalogItemId: "cat_1",
              productId: "cat_1::" as never,
              itemTitle: "Charizard",
              itemSubtitle: null,
              selectedOptions: [],
              productSummary: null,
              gradedCard: null,
              unitPriceAmount: "10.00",
              quantity: 2,
              lineTotalAmount: "20.00",
              marketplaceSalesFeeUnitAmount: "0.50",
              marketplaceSalesFeeTotalAmount: "1.00",
              sellerNetUnitAmount: "9.50",
              sellerNetTotalAmount: "19.00",
            },
          ],
          reservationRequests: [
            {
              reservationRequestId: `rsv_${orderId}`,
              inventoryItemId: `inv_${orderId}`,
              sellerAccountId: "acc_seller",
              quantity: 2,
            },
          ],
        },
        context,
      });
      await services.commandHandler({
        streamId: `ordering.order-${orderId}`,
        command: {
          type: "RecordReservationConfirmed",
          reservationRequestId: `rsv_${orderId}`,
          holdId: `hld_${orderId}`,
          confirmedAt: "2026-03-31T00:01:00.000Z",
        },
        context,
      });
    }

    const cancelledEvents = () => readAllEvents().filter((event) => event.eventType === "ordering.order.cancelled");
    return { services, cancelledEvents };
  }

  const releasable = {
    status: "pending-payment",
    self_service_cancellation_available: true,
    cancellation_unavailable_reason: null,
  };
  const paymentUnresolved = {
    status: "pending-payment",
    self_service_cancellation_available: false,
    cancellation_unavailable_reason: "payment-unresolved",
  };

  it("cancels each of the buyer's pending orders and publishes one release-bearing event per order", async () => {
    const { services, cancelledEvents } = await pendingPaymentOrders({ ord_a: releasable, ord_b: releasable });

    await services.cancelPurchase({ orderId: "ord_a", buyerAccountId: "acc_buyer" }, context);
    await services.cancelPurchase({ orderId: "ord_b", buyerAccountId: "acc_buyer" }, context);

    expect(cancelledEvents().map((event) => event.payload)).toEqual([
      expect.objectContaining({
        orderId: "ord_a",
        reason: "buyer-cancelled",
        buyerAccountId: "acc_buyer",
        statusBeforeCancellation: "pending-payment",
        reservationRequests: [expect.objectContaining({ holdId: "hld_ord_a", quantity: 2, status: "confirmed" })],
      }),
      expect.objectContaining({
        orderId: "ord_b",
        reason: "buyer-cancelled",
        reservationRequests: [expect.objectContaining({ holdId: "hld_ord_b", quantity: 2, status: "confirmed" })],
      }),
    ]);
  });

  it("refuses another account's cancellation without publishing a release", async () => {
    const { services, cancelledEvents } = await pendingPaymentOrders({ ord_a: releasable });

    await expect(services.cancelPurchase({ orderId: "ord_a", buyerAccountId: "acc_other" }, context)).rejects.toThrow(
      "Purchase not found.",
    );
    expect(cancelledEvents()).toHaveLength(0);
  });

  // Each phase's read-model answer, the cancel outcome, and the steady state a
  // later repeat (a reload the day after) must still see.
  it.each([
    ["no payment recorded", releasable, "cancelled"],
    ["definite payment failure recorded", releasable, "cancelled"],
    ["payment recorded, outcome unknown", paymentUnresolved, "protected"],
    ["payment captured before fulfillment-ready", paymentUnresolved, "protected"],
  ] as const)("%s → %s, and a repeat keeps that steady state", async (_phase, readModel, expected) => {
    const phases: Record<string, Parameters<typeof purchaseRow>[1]> = { ord_a: readModel };
    const { services, cancelledEvents } = await pendingPaymentOrders(phases);
    const cancel = () => services.cancelPurchase({ orderId: "ord_a", buyerAccountId: "acc_buyer" }, context);

    if (expected === "protected") {
      await expect(cancel()).rejects.toThrow("payment is still being confirmed");
      await expect(cancel()).rejects.toThrow("payment is still being confirmed");
      expect(cancelledEvents()).toHaveLength(0);
      return;
    }

    await cancel();
    expect(cancelledEvents()).toHaveLength(1);
    // A repeat while the read model still lags at pending reaches the cancelled
    // aggregate, which publishes nothing, so no second release can follow.
    await cancel();
    expect(cancelledEvents()).toHaveLength(1);
    // Once the read model answers the cancelled steady state, a repeat is refused outright.
    phases.ord_a = {
      status: "cancelled",
      self_service_cancellation_available: false,
      cancellation_unavailable_reason: "already-cancelled",
    };
    await expect(cancel()).rejects.toThrow("Only pending purchases can be cancelled.");
    expect(cancelledEvents()).toHaveLength(1);
  });
});
