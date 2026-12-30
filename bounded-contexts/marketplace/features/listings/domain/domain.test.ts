import { describe, expect, it } from "vitest";
import {
  decideMarketplaceListing,
  evolveMarketplaceListing,
  initialMarketplaceListingState,
  type AutoUnlistListingCommand,
  type CreateListingCommand,
  type MarketplaceListingCommand,
  type MarketplaceListingEvent,
  type MarketplaceListingFeeLock,
  type MarketplaceListingState,
  type OperatorUnlistListingCommand,
  type PublishListingCommand,
} from "./domain";
import { MarketplaceListingDomainError } from "./listing-error";
import { AuthoredTextRejectedError, authoredTextRejectionCodes } from "../../reviews/domain/authored-text-safeguard";

const shipFromAddress = {
  name: "Seller Shipping",
  company: null,
  line1: "1 Warehouse Way",
  line2: null,
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
  phone: null,
  email: null,
} as const;

function feeLock(overrides: Partial<MarketplaceListingFeeLock> = {}): MarketplaceListingFeeLock {
  return {
    unitCount: 3,
    terms: {
      marketplaceSalesFeePercentageBps: 500,
      marketplaceSalesFeeFixedAmount: "0.00",
      marketplaceSalesFeeCapAmount: "25.00",
      shippingAllowancePercentageBps: 500,
      termsScheduleId: "cts_standard",
      termsAgreementId: null,
      termsResolvedAt: "2026-07-12T12:00:00.000Z",
    },
    marketplaceSalesFeeUnitAmount: "1.00",
    sellerNetUnitAmount: "9.00",
    feeQuoteFingerprint: "fee_test",
    ...overrides,
  };
}

const evidenceRequirements = {
  policyId: null,
  policyVersion: null,
  policyHash: "sha256:policy",
  evaluatedAt: "2026-07-13T00:00:00.000Z",
  requirementHash: "sha256:requirements",
  matchedRuleIds: [],
  explanationCodes: [],
  requirements: {
    minimumPhotoCount: 0,
    requiredSlots: [],
    sellerTrustRequirements: [],
    buyerAcknowledgment: "none",
  },
} as const;

const publishListingCommand = {
  type: "PublishListing",
  publishedAt: "2026-05-09T14:00:00.000Z",
  readiness: {
    ready: true,
    requirementHash: evidenceRequirements.requirementHash,
    unmetCodes: [],
    coverage: {
      complete: true,
      unmetCodes: [],
      slots: [],
      activePhotoCount: 0,
      minimumPhotoCount: 0,
    },
  },
} satisfies PublishListingCommand;

const createListingCommand = {
  type: "CreateListing",
  listingId: "lst_test" as never,
  accountId: "acc_seller" as never,
  inventoryItemId: "itm_test",
  catalogItemId: "cat_test",
  productId: "cat_test::" as never,
  itemLanguageCode: "en",
  itemTitle: "Test Card",
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  productMeasureSnapshot: {
    catalogItemId: "cat_test",
    productId: "cat_test::",
    selectedOptions: [],
    measureVersion: "pm_test_v1",
    unitLengthInches: 3.5,
    unitWidthInches: 2.5,
    unitHeightInches: 0.01,
    unitWeightOunces: 0.1,
    physicalFlags: ["bendable"],
    stackBehavior: "stackable-thickness",
    source: "profile",
    confidence: "measured",
  },
  storageLocationName: "Main",
  shipFromCode: "AUS",
  shipFromAddress,
  priceAmount: "10.00",
  priceCurrencyCode: "USD",
  feeLock: feeLock(),
  quantityCap: 3,
  evidenceRequirements,
} satisfies CreateListingCommand;

const listingPhoto = {
  photoId: "lpho_1",
  originalFilename: "front.png",
  altText: null,
  sortOrder: 0,
  uploadedAt: "2026-05-21T00:00:00.000Z",
  assetSet: {
    kind: "listing-photo",
    sourceHash: "hash_1",
    source: {
      role: "source",
      width: 600,
      height: 840,
      density: null,
      mediaType: "image/webp",
      storageKey: "marketplace/listings/acc_seller/lst_test/lpho_1/source.webp",
      publicUrl: "https://assets.test/source.webp",
      byteSize: 1234,
      generatedAt: "2026-05-21T00:00:00.000Z",
    },
    variants: [
      {
        role: "catalog-detail",
        width: 480,
        height: 672,
        density: 1,
        mediaType: "image/webp",
        storageKey: "marketplace/listings/acc_seller/lst_test/lpho_1/detail.webp",
        publicUrl: "https://assets.test/detail.webp",
        byteSize: 900,
        generatedAt: "2026-05-21T00:00:00.000Z",
      },
    ],
  },
} as const;

describe("inventory capacity pause ownership", () => {
  it("replays explicit capacity provenance and clears blocked recovery on seller pause, publication and withdrawal", () => {
    const created = decideMarketplaceListing(initialMarketplaceListingState, createListingCommand).reduce(
      evolveMarketplaceListing,
      initialMarketplaceListingState,
    );
    const active = decideMarketplaceListing(created, publishListingCommand).reduce(evolveMarketplaceListing, created);
    const paused = decideMarketplaceListing(active, { type: "PauseListing", reason: "inventory-capacity" }).reduce(
      evolveMarketplaceListing,
      active,
    );
    expect(paused).toMatchObject({
      status: "paused",
      pauseReason: "inventory-capacity",
      inventoryCapacityRecoveryBlock: null,
    });
    const blocked = decideMarketplaceListing(paused, {
      type: "PauseListing",
      reason: "inventory-capacity",
      inventoryCapacityRecoveryBlock: "evidence-incomplete",
    }).reduce(evolveMarketplaceListing, paused);
    expect(blocked.inventoryCapacityRecoveryBlock).toBe("evidence-incomplete");
    expect(
      decideMarketplaceListing(blocked, {
        type: "PauseListing",
        reason: "inventory-capacity",
        inventoryCapacityRecoveryBlock: "evidence-incomplete",
      }),
    ).toEqual([]);
    for (const command of [{ type: "PauseListing" }, publishListingCommand, { type: "WithdrawListing" }] as const) {
      const next = decideMarketplaceListing(blocked, command).reduce(evolveMarketplaceListing, blocked);
      expect(next.inventoryCapacityRecoveryBlock).toBeNull();
      expect(next.pauseReason).toBe(command.type === "PauseListing" ? "seller" : null);
      expect(next.feeLocks).toEqual(active.feeLocks);
    }
  });

  it.each(["seller", "channel-inbound-dark", "policy-input-missing"] as const)(
    "never replaces a %s pause with capacity authority",
    (reason) => {
      const state = {
        ...initialMarketplaceListingState,
        listingId: "lst_test" as never,
        status: "paused" as const,
        pauseReason: reason,
      };
      expect(decideMarketplaceListing(state, { type: "PauseListing", reason: "inventory-capacity" })).toEqual([]);
    },
  );

  it("keeps missing historical pause reasons seller-owned and does not grant provenance to drafts or withdrawn Listings", () => {
    const old = evolveMarketplaceListing(initialMarketplaceListingState, {
      type: "marketplace.listing.paused",
      data: {} as never,
    });
    expect(old.pauseReason).toBe("seller");
    for (const status of ["draft", "withdrawn"] as const) {
      expect(() =>
        decideMarketplaceListing(
          { ...initialMarketplaceListingState, listingId: "lst_test" as never, status },
          { type: "PauseListing", reason: "inventory-capacity" },
        ),
      ).toThrow("Only active listings can be paused.");
    }
  });
});

describe("a typed quantity used up by Orders", () => {
  const apply = (state: MarketplaceListingState, ...commands: MarketplaceListingCommand[]) =>
    commands.reduce(
      (current, command) => decideMarketplaceListing(current, command).reduce(evolveMarketplaceListing, current),
      state,
    );
  const onSale = (overrides: Partial<CreateListingCommand> = {}) =>
    apply(initialMarketplaceListingState, { ...createListingCommand, ...overrides }, publishListingCommand);
  const sell = (units: number, orderId = "ord_1"): MarketplaceListingCommand => ({
    type: "SellListingQuantity",
    orderId,
    units,
  });
  const restock = feeLock({ unitCount: 2, feeQuoteFingerprint: "fee_restock" });
  const giveBack = (feeLocks: readonly MarketplaceListingFeeLock[]): MarketplaceListingCommand => ({
    type: "ReturnListingQuantity",
    orderId: "ord_1",
    feeLocks,
  });

  it("takes the newest units first and gives the same ones back on their own fee terms", () => {
    const listing = apply(onSale(), {
      type: "UpdateListingQuantityCap",
      quantityCap: 5,
      purchaseLimits: { maxUnitsPerOrder: 4 },
      addedUnitsFeeLock: restock,
    });
    const [sold] = decideMarketplaceListing(listing, sell(3));
    expect(sold).toMatchObject({
      type: "marketplace.listing.quantity-cap-updated",
      data: {
        quantityCap: 2,
        purchaseLimits: { maxUnitsPerOrder: 4 },
        feeLocks: [feeLock({ unitCount: 2 })],
        quantityUse: { orderId: "ord_1", change: "sold", units: 3, feeLocks: [feeLock({ unitCount: 1 }), restock] },
      },
    });
    const left = evolveMarketplaceListing(listing, sold!);
    expect(left).toMatchObject({ status: "active", quantityCap: 2 });
    const returned = apply(left, giveBack([feeLock({ unitCount: 1 }), restock]));
    expect(returned).toMatchObject({ status: "active", quantityCap: 5, feeLocks: listing.feeLocks });
  });

  it.each([3, 4])("goes off sale when Orders take the last units: %i of 3", (units) => {
    const events = decideMarketplaceListing(onSale(), sell(units));
    expect(events).toEqual([
      {
        type: "marketplace.listing.paused",
        data: {
          reason: "quantity-sold",
          quantityUse: { orderId: "ord_1", change: "sold", units: 3, feeLocks: [feeLock()] },
        },
      },
    ]);
    const soldOut = apply(onSale(), sell(units));
    expect(soldOut).toMatchObject({ status: "paused", pauseReason: "quantity-sold", pauseReasonBeforeSold: null });
    expect(() => decideMarketplaceListing(soldOut, publishListingCommand)).toThrow(
      "Every unit offered here has sold. Set a new quantity.",
    );
    expect(decideMarketplaceListing(soldOut, sell(1, "ord_2"))).toEqual([]);
    expect(decideMarketplaceListing(soldOut, { type: "PauseListing", reason: "inventory-capacity" })).toEqual([]);
  });

  it("leaves a Listing that offers everything in stock, and a withdrawn one, alone", () => {
    expect(decideMarketplaceListing(onSale({ followsStock: true }), sell(1))).toEqual([]);
    expect(decideMarketplaceListing(onSale({ followsStock: true }), giveBack([restock]))).toEqual([]);
    const withdrawn = apply(onSale(), { type: "WithdrawListing" });
    expect(decideMarketplaceListing(withdrawn, sell(1))).toEqual([]);
    expect(decideMarketplaceListing(withdrawn, giveBack([restock]))).toEqual([]);
  });

  it("counts a new quantity from zero once the old one has sold, all of it on current fee terms", () => {
    const soldOut = apply(onSale(), sell(3));
    const events = decideMarketplaceListing(soldOut, {
      type: "UpdateListingQuantityCap",
      quantityCap: 2,
      addedUnitsFeeLock: restock,
    });
    expect(events.map(({ type }) => type)).toEqual([
      "marketplace.listing.quantity-cap-updated",
      "marketplace.listing.paused",
    ]);
    expect(events.reduce(evolveMarketplaceListing, soldOut)).toMatchObject({
      quantityCap: 2,
      feeLocks: [restock],
      pauseReason: "inventory-capacity",
    });
  });

  it.each(["seller", "policy-input-missing", "channel-inbound-dark"] as const)(
    "keeps a %s pause that was there before the last unit sold, or came after it",
    (reason) => {
      const pause: MarketplaceListingCommand = { type: "PauseListing", reason };
      for (const soldOut of [apply(onSale(), pause, sell(3)), apply(onSale(), sell(3), pause)]) {
        expect(soldOut).toMatchObject({ pauseReason: "quantity-sold", pauseReasonBeforeSold: reason });
        expect(decideMarketplaceListing(soldOut, pause)).toEqual([]);
        for (const offered of [
          apply(soldOut, giveBack([feeLock()])),
          apply(soldOut, { type: "UpdateListingQuantityCap", quantityCap: 2, addedUnitsFeeLock: restock }),
        ])
          expect(offered).toMatchObject({ status: "paused", pauseReason: reason, pauseReasonBeforeSold: null });
      }
    },
  );

  it("forgets a channel's pause once the channel can be seen again, and no other pause", () => {
    const end: MarketplaceListingCommand = { type: "EndChannelInboundDark" };
    const pause = (reason: "seller" | "channel-inbound-dark"): MarketplaceListingCommand => ({
      type: "PauseListing",
      reason,
    });
    const dark = apply(onSale(), pause("channel-inbound-dark"));
    const ended = apply(dark, sell(3), end);
    expect(ended).toMatchObject({ status: "paused", pauseReason: "quantity-sold", pauseReasonBeforeSold: null });
    // Only a shortage is left, and that ends by itself.
    expect(apply(ended, giveBack([feeLock()]))).toMatchObject({ pauseReason: "inventory-capacity" });
    for (const other of [
      ended,
      onSale(),
      dark,
      apply(onSale(), sell(3)),
      apply(onSale(), pause("seller"), sell(3)),
      apply(dark, sell(3), pause("seller")),
    ])
      expect(decideMarketplaceListing(other, end)).toEqual([]);
  });
});

describe("marketplace listing no-op suppression", () => {
  it("canonicalizes listing prices before recording events", () => {
    const [event] = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      priceAmount: "007.50",
      priceCurrencyCode: "USD",
    });

    expect(event?.type).toBe("marketplace.listing.created");
    if (event?.type !== "marketplace.listing.created") {
      throw new Error("Expected a listing-created event.");
    }
    expect(event.data.priceAmount).toBe("7.50");
  });

  it("normalizes the seller-authored currency once beside the amount", () => {
    const [event] = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      priceCurrencyCode: " usd ",
    });

    expect(event).toMatchObject({
      type: "marketplace.listing.created",
      data: { priceAmount: "10.00", priceCurrencyCode: "USD" },
    });
  });

  it.each(["", "   ", "US", "USDD", "U1D"])("rejects an invalid listing currency %j", (priceCurrencyCode) => {
    expect(() =>
      decideMarketplaceListing(initialMarketplaceListingState, {
        ...createListingCommand,
        priceCurrencyCode,
      }),
    ).toThrow("Price currency code must be a three-letter ISO-4217 code.");
  });

  it("rehydrates historical amount-only creation as an explicitly incomplete price", () => {
    const [created] = decideMarketplaceListing(initialMarketplaceListingState, createListingCommand);
    if (created?.type !== "marketplace.listing.created") {
      throw new Error("Expected a listing-created event.");
    }
    const { priceCurrencyCode: _omittedHistoricalCurrency, ...historicalData } = created.data;

    const state = evolveMarketplaceListing(initialMarketplaceListingState, {
      ...created,
      data: historicalData,
    });

    expect(state).toMatchObject({ priceAmount: "10.00", priceCurrencyCode: null });
    expect(() => decideMarketplaceListing(state, publishListingCommand)).toThrow("Listing price is incomplete");
  });

  it("rejects listing prices above the shared money ceiling", () => {
    expect(() =>
      decideMarketplaceListing(initialMarketplaceListingState, {
        ...createListingCommand,
        priceAmount: "10000000000.00",
        priceCurrencyCode: "USD",
      }),
    ).toThrow();
  });

  function createdListing(overrides: Partial<CreateListingCommand> = {}) {
    return decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      ...overrides,
    }).reduce(evolveMarketplaceListing, initialMarketplaceListingState);
  }

  it("treats a normalized currency change as material while preserving pair no-op semantics", () => {
    const listing = createdListing();
    const currencyChange = decideMarketplaceListing(listing, {
      type: "UpdateListingPrice",
      priceAmount: "10.0",
      priceCurrencyCode: " eur ",
      feeLocks: listing.feeLocks,
    });

    expect(currencyChange).toHaveLength(1);
    expect(currencyChange[0]).toMatchObject({
      type: "marketplace.listing.price-updated",
      data: { priceAmount: "10.00", priceCurrencyCode: "EUR" },
    });
    expect(
      decideMarketplaceListing(listing, {
        type: "UpdateListingPrice",
        priceAmount: "10.0",
        priceCurrencyCode: " usd ",
        feeLocks: listing.feeLocks,
      }),
    ).toEqual([]);
  });

  describe("fee-lock mutation semantics", () => {
    it("locks every creation-time unit to the resolved terms snapshot", () => {
      const listing = createdListing();

      expect(listing.feeLocks).toEqual([feeLock()]);
      expect(listing.quantityCap).toBe(3);
    });

    it.each([
      {
        name: "accepts a requote that changes only price-dependent amounts and the fingerprint",
        requoted: feeLock({
          marketplaceSalesFeeUnitAmount: "1.25",
          sellerNetUnitAmount: "23.75",
          feeQuoteFingerprint: "fee_requoted",
        }),
        accepted: true,
      },
      {
        name: "rejects a price edit that substitutes only the terms schedule",
        requoted: feeLock({ terms: { ...feeLock().terms, termsScheduleId: "cts_current" } }),
        accepted: false,
      },
      {
        name: "rejects a price edit that substitutes only the fee percentage",
        requoted: feeLock({ terms: { ...feeLock().terms, marketplaceSalesFeePercentageBps: 900 } }),
        accepted: false,
      },
      {
        name: "rejects a price edit that substitutes only the terms agreement",
        requoted: feeLock({ terms: { ...feeLock().terms, termsAgreementId: "agr_current" } }),
        accepted: false,
      },
    ])("$name", ({ requoted, accepted }) => {
      const listing = createdListing();
      const decide = () =>
        decideMarketplaceListing(listing, {
          type: "UpdateListingPrice",
          priceAmount: "25.00",
          priceCurrencyCode: "USD",
          feeLocks: [requoted],
        });

      if (!accepted) {
        expect(decide).toThrow("Price edits cannot replace fee-lock tranche terms.");
        return;
      }

      expect(decide()).toEqual([
        expect.objectContaining({
          type: "marketplace.listing.price-updated",
          data: expect.objectContaining({ feeLocks: [requoted], termsScheduleId: "cts_standard" }),
        }),
      ]);
    });

    it("suppresses an equivalent price and locked quote", () => {
      const listing = createdListing();

      expect(
        decideMarketplaceListing(listing, {
          type: "UpdateListingPrice",
          priceAmount: "10.0",
          priceCurrencyCode: "USD",
          feeLocks: [feeLock({ marketplaceSalesFeeUnitAmount: "1.0" })],
        }),
      ).toEqual([]);
    });

    it("locks only restocked units to the current rate", () => {
      const listing = createdListing();
      const restockLock = feeLock({
        unitCount: 2,
        terms: {
          ...feeLock().terms,
          marketplaceSalesFeePercentageBps: 900,
          termsScheduleId: "cts_current",
          termsResolvedAt: "2026-08-12T12:00:00.000Z",
        },
        marketplaceSalesFeeUnitAmount: "1.80",
        sellerNetUnitAmount: "8.20",
        feeQuoteFingerprint: "fee_restock",
      });

      const [event] = decideMarketplaceListing(listing, {
        type: "UpdateListingQuantityCap",
        quantityCap: 5,
        addedUnitsFeeLock: restockLock,
      });

      expect(event?.type).toBe("marketplace.listing.quantity-cap-updated");
      if (event?.type !== "marketplace.listing.quantity-cap-updated") throw new Error("Expected quantity update.");
      expect(event.data.feeLocks).toEqual([feeLock(), restockLock]);
    });

    it("retires newest locked units on a decrease and requires fresh terms to add them again", () => {
      const initial = createdListing();
      const restockLock = feeLock({ unitCount: 2, feeQuoteFingerprint: "fee_restock" });
      const increased = decideMarketplaceListing(initial, {
        type: "UpdateListingQuantityCap",
        quantityCap: 5,
        addedUnitsFeeLock: restockLock,
      }).reduce(evolveMarketplaceListing, initial);
      const reduced = decideMarketplaceListing(increased, {
        type: "UpdateListingQuantityCap",
        quantityCap: 2,
        addedUnitsFeeLock: null,
      }).reduce(evolveMarketplaceListing, increased);

      expect(reduced.feeLocks).toEqual([feeLock({ unitCount: 2 })]);
      expect(() =>
        decideMarketplaceListing(reduced, {
          type: "UpdateListingQuantityCap",
          quantityCap: 3,
          addedUnitsFeeLock: null,
        }),
      ).toThrow("Quantity increases require current fee terms");
    });

    it("offers at most the units a Listing's page can keep", () => {
      const tooMany = "Listing quantity cap must be at most 2147483647.";
      expect(() =>
        decideMarketplaceListing(initialMarketplaceListingState, {
          ...createListingCommand,
          quantityCap: 2_147_483_648,
        }),
      ).toThrow(tooMany);
      const raise = (quantityCap: number) =>
        decideMarketplaceListing(createdListing(), {
          type: "UpdateListingQuantityCap",
          quantityCap,
          addedUnitsFeeLock: feeLock({ unitCount: quantityCap - createdListing().quantityCap }),
        });
      expect(raise(2_147_483_647)[0]?.data).toMatchObject({ quantityCap: 2_147_483_647 });
      expect(() => raise(2_147_483_648)).toThrow(tooMany);
    });

    it("records following stock only when it starts or stops", () => {
      const limits = { maxUnitsPerOrder: 1, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null };
      const [created] = decideMarketplaceListing(initialMarketplaceListingState, {
        ...createListingCommand,
        followsStock: true,
        purchaseLimits: limits,
      });
      expect(created?.data).toHaveProperty("followsStock", true);
      expect(createdListing().followsStock).toBe(false);
      const following = evolveMarketplaceListing(initialMarketplaceListingState, created!);
      const raise = {
        type: "UpdateListingQuantityCap",
        quantityCap: 4,
        addedUnitsFeeLock: feeLock({ unitCount: 1, feeQuoteFingerprint: "fee_restock" }),
      } as const;
      const [raised] = decideMarketplaceListing(following, raise);
      expect(raised?.data).not.toHaveProperty("followsStock");
      const after = evolveMarketplaceListing(following, raised!);
      expect(after).toMatchObject({ quantityCap: 4, followsStock: true, purchaseLimits: limits });
      const [stopped] = decideMarketplaceListing(after, {
        type: "UpdateListingQuantityCap",
        quantityCap: 4,
        followsStock: false,
        addedUnitsFeeLock: null,
      });
      expect(stopped?.data).toHaveProperty("followsStock", false);
      expect(evolveMarketplaceListing(after, stopped!).followsStock).toBe(false);
    });

    it("keeps new purchase limits set with the quantity", () => {
      const listing = createdListing();
      const [event] = decideMarketplaceListing(listing, {
        type: "UpdateListingQuantityCap",
        quantityCap: 3,
        purchaseLimits: { maxUnitsPerOrder: 1 },
        addedUnitsFeeLock: null,
      });
      expect(evolveMarketplaceListing(listing, event!).purchaseLimits.maxUnitsPerOrder).toBe(1);
    });

    it("allows purchase-limit changes without changing fee locks", () => {
      const listing = createdListing();
      const [event] = decideMarketplaceListing(listing, {
        type: "UpdateListingQuantityCap",
        quantityCap: 3,
        purchaseLimits: { maxUnitsPerOrder: 1 },
        addedUnitsFeeLock: null,
      });

      expect(event?.type).toBe("marketplace.listing.quantity-cap-updated");
      if (event?.type !== "marketplace.listing.quantity-cap-updated") throw new Error("Expected quantity update.");
      expect(event.data.feeLocks).toEqual(listing.feeLocks);
    });

    it("preserves fee locks across photos, publish, pause, automated unlisting, and resume", () => {
      const draft = createdListing();
      const withPhoto = decideMarketplaceListing(draft, {
        type: "AddListingPhotos",
        photos: [listingPhoto],
      }).reduce(evolveMarketplaceListing, draft);
      const active = decideMarketplaceListing(withPhoto, publishListingCommand).reduce(
        evolveMarketplaceListing,
        withPhoto,
      );
      const paused = decideMarketplaceListing(active, { type: "PauseListing" }).reduce(
        evolveMarketplaceListing,
        active,
      );
      const resumed = decideMarketplaceListing(paused, publishListingCommand).reduce(evolveMarketplaceListing, paused);
      const autoUnlisted = decideMarketplaceListing(resumed, {
        type: "AutoUnlistListing",
        reportId: "rpt_01ARYZ6S41TSV4RRFFQ69G5FAV",
        reportCount: 3,
        threshold: 3,
        autoUnlistedAt: "2026-07-12T13:00:00.000Z",
        listingEnforcementActionId: "lea_01ARYZ6S41TSV4RRFFQ69G5FAV",
      }).reduce(evolveMarketplaceListing, resumed);

      for (const state of [withPhoto, active, paused, resumed, autoUnlisted]) {
        expect(state.feeLocks).toEqual(draft.feeLocks);
      }
    });

    it("makes withdrawal terminal so relisting requires a new listing identity", () => {
      const draft = createdListing();
      const withdrawn = decideMarketplaceListing(draft, { type: "WithdrawListing" }).reduce(
        evolveMarketplaceListing,
        draft,
      );

      expect(() => decideMarketplaceListing(withdrawn, publishListingCommand)).toThrow(
        "Withdrawn listings cannot be published",
      );
      expect(() =>
        decideMarketplaceListing(withdrawn, {
          type: "UpdateListingPrice",
          priceAmount: "11.00",
          priceCurrencyCode: "USD",
          feeLocks: withdrawn.feeLocks,
        }),
      ).toThrow("Withdrawn listings cannot be updated");
      expect(() => decideMarketplaceListing(withdrawn, createListingCommand)).toThrow(
        "Listing has already been created",
      );

      const replacementLock = feeLock({
        terms: { ...feeLock().terms, marketplaceSalesFeePercentageBps: 900, termsScheduleId: "cts_current" },
      });
      const replacement = decideMarketplaceListing(initialMarketplaceListingState, {
        ...createListingCommand,
        listingId: "lst_relisted" as never,
        feeLock: replacementLock,
      }).reduce(evolveMarketplaceListing, initialMarketplaceListingState);
      expect(replacement.listingId).toBe("lst_relisted");
      expect(replacement.feeLocks).toEqual([replacementLock]);
    });

    it("keeps item, product, and condition selection immutable for the listing identity", () => {
      const listing = createdListing({
        inventoryItemId: "itm_original",
        productId: "cat_test::dim_condition:near_mint" as never,
        selectedOptions: [{ dimensionId: "dim_condition", optionId: "near_mint" }],
      });
      const repriced = decideMarketplaceListing(listing, {
        type: "UpdateListingPrice",
        priceAmount: "12.00",
        priceCurrencyCode: "USD",
        feeLocks: [
          feeLock({
            marketplaceSalesFeeUnitAmount: "1.20",
            sellerNetUnitAmount: "10.80",
            feeQuoteFingerprint: "fee_repriced",
          }),
        ],
      }).reduce(evolveMarketplaceListing, listing);

      expect(repriced).toMatchObject({
        inventoryItemId: "itm_original",
        productId: "cat_test::dim_condition:near_mint",
        selectedOptions: [{ dimensionId: "dim_condition", optionId: "near_mint" }],
      });
    });
  });

  describe("UpdateListingPurchaseLimits", () => {
    it("returns no events when purchase limits are unchanged", () => {
      const listing = createdListing({
        purchaseLimits: { maxUnitsPerOrder: 1 },
      });

      const events = decideMarketplaceListing(listing, {
        type: "UpdateListingPurchaseLimits",
        purchaseLimits: { maxUnitsPerOrder: 1 },
      });

      expect(events).toEqual([]);
    });

    it("returns no events when purchase limits are unset both before and after", () => {
      const listing = createdListing();

      const events = decideMarketplaceListing(listing, {
        type: "UpdateListingPurchaseLimits",
        purchaseLimits: null,
      });

      expect(events).toEqual([]);
    });

    it("emits an event when purchase limits change", () => {
      const listing = createdListing({
        purchaseLimits: { maxUnitsPerOrder: 1 },
      });

      const events = decideMarketplaceListing(listing, {
        type: "UpdateListingPurchaseLimits",
        purchaseLimits: { maxUnitsPerOrder: 2 },
      });

      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("marketplace.listing.purchase-limits-updated");
    });
  });
});

describe("marketplace listing purchase limits", () => {
  it("stores nullable buyer purchase limits on created listings", () => {
    const events = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      purchaseLimits: {
        maxUnitsPerOrder: 1,
        maxUnitsPerDay: null,
        maxUnitsPerCustomerAccount: 2,
      },
    });
    const state = events.reduce(evolveMarketplaceListing, initialMarketplaceListingState);

    expect(events[0]?.data).toMatchObject({
      purchaseLimits: {
        maxUnitsPerOrder: 1,
        maxUnitsPerDay: null,
        maxUnitsPerCustomerAccount: 2,
      },
    });
    expect(state.purchaseLimits).toEqual({
      maxUnitsPerOrder: 1,
      maxUnitsPerDay: null,
      maxUnitsPerCustomerAccount: 2,
    });
  });

  it("rejects purchase limits above the quantity cap or out of order", () => {
    expect(() =>
      decideMarketplaceListing(initialMarketplaceListingState, {
        ...createListingCommand,
        purchaseLimits: {
          maxUnitsPerOrder: 4,
        },
      }),
    ).toThrow("Maximum units per order cannot exceed the listing quantity cap.");

    expect(() =>
      decideMarketplaceListing(initialMarketplaceListingState, {
        ...createListingCommand,
        purchaseLimits: {
          maxUnitsPerOrder: 2,
          maxUnitsPerDay: 1,
        },
      }),
    ).toThrow("Maximum units per order cannot exceed maximum units per day.");
  });

  it("requires lowering affected limits when quantity cap is lowered", () => {
    const created = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      purchaseLimits: {
        maxUnitsPerOrder: 3,
      },
    }).reduce(evolveMarketplaceListing, initialMarketplaceListingState);

    expect(() =>
      decideMarketplaceListing(created, {
        type: "UpdateListingQuantityCap",
        quantityCap: 2,
        addedUnitsFeeLock: null,
      }),
    ).toThrow("Maximum units per order cannot exceed the listing quantity cap.");
  });
});

describe("marketplace listing photos", () => {
  it("stores normalized WebP listing photo asset sets on created listings", () => {
    const events = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      evidence: [listingPhoto],
    });
    const state = events.reduce(evolveMarketplaceListing, initialMarketplaceListingState);

    expect(events[0]?.data).toMatchObject({
      evidence: [
        {
          photoId: "lpho_1",
          assetSet: {
            kind: "listing-photo",
            source: { mediaType: "image/webp" },
          },
        },
      ],
    });
    expect(state.evidence[0]?.assetSet.variants[0]?.mediaType).toBe("image/webp");
  });

  it("publishes from generic readiness without interpreting product labels", () => {
    const draft = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      selectedOptions: [{ dimensionId: "localized-condition", optionId: "arbitrary-provider-value" }],
      productSummary: "Mint Pristine wording is display-only",
    }).reduce(evolveMarketplaceListing, initialMarketplaceListingState);

    expect(() => decideMarketplaceListing(draft, publishListingCommand)).not.toThrow();
    expect(() =>
      decideMarketplaceListing(draft, {
        ...publishListingCommand,
        readiness: { ...publishListingCommand.readiness, ready: false, unmetCodes: ["min-photo-count-unmet"] },
      }),
    ).toThrow("Listing evidence requirements are not met.");
    expect(() =>
      decideMarketplaceListing(draft, {
        ...publishListingCommand,
        readiness: { ...publishListingCommand.readiness, requirementHash: "sha256:stale" },
      }),
    ).toThrow("Listing evidence requirements changed.");
  });

  it("refuses a native Listing without a resolved shipping measure and emits nothing", () => {
    const { productMeasureSnapshot: _omittedMeasure, ...commandWithoutMeasure } = createListingCommand;
    for (const command of [commandWithoutMeasure, { ...createListingCommand, productMeasureSnapshot: null }]) {
      const emitted: MarketplaceListingEvent[] = [];
      let rejection: unknown;
      try {
        emitted.push(...decideMarketplaceListing(initialMarketplaceListingState, command));
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toBeInstanceOf(MarketplaceListingDomainError);
      expect(rejection).toMatchObject({
        code: "shipping-measure-missing",
        message: "Listings require a resolved shipping measure before creation.",
      });
      expect(emitted).toEqual([]);
    }
  });

  it("records the resolved shipping measure on the created native Listing", () => {
    const events = decideMarketplaceListing(initialMarketplaceListingState, createListingCommand);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "marketplace.listing.created",
      data: { productMeasureSnapshot: createListingCommand.productMeasureSnapshot },
    });
  });

  it("still folds a stored creation without a shipping measure and refuses to publish it", () => {
    const [created] = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      listingId: "lst_missing_measure" as never,
    });
    if (created?.type !== "marketplace.listing.created") {
      throw new Error("Expected a listing-created event.");
    }

    const draft = evolveMarketplaceListing(initialMarketplaceListingState, {
      ...created,
      data: { ...created.data, productMeasureSnapshot: null },
    });

    expect(draft).toMatchObject({ listingId: "lst_missing_measure", status: "draft", productMeasureSnapshot: null });
    expect(() => decideMarketplaceListing(draft, publishListingCommand)).toThrow(
      "Listings require a resolved shipping measure before publication.",
    );
  });
});

describe("marketplace listing evidence lifecycle", () => {
  function draftWithPhotos(photos: Array<Record<string, unknown>>) {
    return decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      evidence: photos as never,
    }).reduce(evolveMarketplaceListing, initialMarketplaceListingState);
  }

  const secondPhoto = {
    ...listingPhoto,
    photoId: "lpho_2",
    assetSet: { ...listingPhoto.assetSet, sourceHash: "hash_2" },
  };

  it("migrates legacy untyped photos into active, unclassified evidence with a derived revision", () => {
    const state = draftWithPhotos([listingPhoto]);
    expect(state.evidence[0]).toMatchObject({
      photoId: "lpho_1",
      status: "active",
      slotId: null,
      viewKind: null,
      assetRevision: "rev-hash_1",
    });
  });

  it("classifies an active evidence entry into a configured slot/view kind", () => {
    const state = draftWithPhotos([listingPhoto]);
    const next = decideMarketplaceListing(state, {
      type: "ClassifyListingPhoto",
      photoId: "lpho_1",
      slotId: "front",
      viewKind: "front",
      altText: "Front of the card",
    }).reduce(evolveMarketplaceListing, state);
    expect(next.evidence[0]).toMatchObject({ slotId: "front", viewKind: "front", altText: "Front of the card" });
  });

  it.each(["last Tuesday", "2026-12-01", "2026-12-01T10:00:00", "2026-12-01T10:00:00-05:00", "2026-02-30T10:00:00Z"])(
    "refuses %s as the time a photo was taken, wherever a photo is written",
    (capturedAt) => {
      const refusal = expect.objectContaining({
        code: "command-rejected",
        message: "A photo's capture time must be a UTC date and time, such as 2026-12-30T18:00:00Z.",
      });
      const state = draftWithPhotos([listingPhoto]);
      const refused = (command: MarketplaceListingCommand) => expect(() => decideMarketplaceListing(state, command));
      const photo = { ...secondPhoto, capturedAt } as never;
      refused({
        type: "ClassifyListingPhoto",
        photoId: "lpho_1",
        slotId: "front",
        viewKind: "front",
        capturedAt,
      }).toThrow(refusal);
      refused({ type: "ReplaceListingPhoto", replacedPhotoId: "lpho_1", photo }).toThrow(refusal);
      refused({ type: "AddListingPhotos", photos: [photo] }).toThrow(refusal);
      expect(() => draftWithPhotos([{ ...listingPhoto, capturedAt }])).toThrow(refusal);
    },
  );

  it("records, keeps and clears the time a photo was taken, and still reads an older one it would refuse", () => {
    const stored = draftWithPhotos([listingPhoto]);
    const older = { ...stored, evidence: stored.evidence.map((photo) => ({ ...photo, capturedAt: "last Tuesday" })) };
    const classify = (capturedAt?: string | null) =>
      decideMarketplaceListing(older, {
        type: "ClassifyListingPhoto",
        photoId: "lpho_1",
        slotId: "front",
        viewKind: "front",
        ...(capturedAt === undefined ? {} : { capturedAt }),
      }).reduce(evolveMarketplaceListing, older).evidence[0]!.capturedAt;
    expect(classify(" 2026-12-01T10:00:00.000Z ")).toBe("2026-12-01T10:00:00.000Z");
    expect(classify()).toBe("last Tuesday");
    expect(classify(null)).toBeNull();
    expect(classify(" ")).toBeNull();
  });

  it("replaces an active entry, retaining the prior entry as replaced", () => {
    const state = draftWithPhotos([listingPhoto]);
    const events = decideMarketplaceListing(state, {
      type: "ReplaceListingPhoto",
      replacedPhotoId: "lpho_1",
      photo: secondPhoto as never,
    });
    const next = events.reduce(evolveMarketplaceListing, state);
    expect(next.evidence.find((photo) => photo.photoId === "lpho_1")?.status).toBe("replaced");
    const replacement = next.evidence.find((photo) => photo.photoId === "lpho_2");
    expect(replacement?.status).toBe("active");
    expect(replacement?.replacesPhotoId).toBe("lpho_1");
  });

  it("removes an active entry, keeping it resolvable as removed", () => {
    const state = draftWithPhotos([listingPhoto]);
    const next = decideMarketplaceListing(state, { type: "RemoveListingPhoto", photoId: "lpho_1" }).reduce(
      evolveMarketplaceListing,
      state,
    );
    expect(next.evidence[0]?.status).toBe("removed");
  });

  it("reorders active evidence and rejects an incomplete id set", () => {
    const state = draftWithPhotos([listingPhoto, secondPhoto]);
    const next = decideMarketplaceListing(state, {
      type: "ReorderListingPhotos",
      orderedPhotoIds: ["lpho_2", "lpho_1"],
    }).reduce(evolveMarketplaceListing, state);
    expect(next.evidence.find((photo) => photo.photoId === "lpho_2")?.sortOrder).toBe(0);
    expect(next.evidence.find((photo) => photo.photoId === "lpho_1")?.sortOrder).toBe(1);

    expect(() =>
      decideMarketplaceListing(state, { type: "ReorderListingPhotos", orderedPhotoIds: ["lpho_1"] }),
    ).toThrow("Reorder must list exactly the current active evidence ids.");
  });

  it("allows seller evidence remediation while the listing is active", () => {
    const draft = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      evidence: [listingPhoto] as never,
    }).reduce(evolveMarketplaceListing, initialMarketplaceListingState);
    const active = decideMarketplaceListing(draft, publishListingCommand).reduce(evolveMarketplaceListing, draft);
    const classified = decideMarketplaceListing(active, {
      type: "ClassifyListingPhoto",
      photoId: "lpho_1",
      slotId: "front",
      viewKind: "front",
    }).reduce(evolveMarketplaceListing, active);
    expect(classified.evidence[0]).toMatchObject({ slotId: "front", viewKind: "front" });
    expect(decideMarketplaceListing(classified, { type: "RemoveListingPhoto", photoId: "lpho_1" })).toHaveLength(1);
  });

  it("replays the full lifecycle deterministically from events", () => {
    const state = draftWithPhotos([listingPhoto]);
    const events = [
      ...decideMarketplaceListing(state, {
        type: "ClassifyListingPhoto",
        photoId: "lpho_1",
        slotId: "front",
        viewKind: "front",
      }),
    ];
    const afterClassify = events.reduce(evolveMarketplaceListing, state);
    const replaceEvents = decideMarketplaceListing(afterClassify, {
      type: "ReplaceListingPhoto",
      replacedPhotoId: "lpho_1",
      photo: secondPhoto as never,
    });
    const afterReplace = replaceEvents.reduce(evolveMarketplaceListing, afterClassify);

    // Fold the same event sequence from scratch and expect identical state.
    const allEvents = [
      ...decideMarketplaceListing(initialMarketplaceListingState, {
        ...createListingCommand,
        evidence: [listingPhoto] as never,
      }),
    ];
    const rebuiltBase = allEvents.reduce(evolveMarketplaceListing, initialMarketplaceListingState);
    const rebuilt = [...events, ...replaceEvents].reduce(evolveMarketplaceListing, rebuiltBase);
    expect(rebuilt.evidence).toEqual(afterReplace.evidence);
    // The replacement inherits the classified slot when not overridden.
    expect(rebuilt.evidence.find((photo) => photo.photoId === "lpho_2")?.slotId).toBe("front");
  });
});

describe("marketplace Graded Item Details on a created Listing", () => {
  type GradedCard = NonNullable<CreateListingCommand["gradedCard"]>;

  function gradedCard(overrides: Partial<GradedCard> = {}): GradedCard {
    return {
      gradingCompany: "PSA",
      grade: "Gem Mint 10",
      certificationNumber: "12345678",
      population: null,
      conditionDescriptors: [],
      ...overrides,
    };
  }

  function createdGradedCard(command: Partial<CreateListingCommand>) {
    const [created] = decideMarketplaceListing(initialMarketplaceListingState, { ...createListingCommand, ...command });
    if (created?.type !== "marketplace.listing.created") {
      throw new Error("Expected listing created event.");
    }
    return created.data.gradedCard;
  }

  const psaFormat = { minimumDigits: 8, maximumDigits: 10 };

  function importedGradedDraft() {
    return decideMarketplaceListing(
      initialMarketplaceListingState,
      { ...createListingCommand, gradedCard: gradedCard({ certificationNumber: null }) },
      "inventory-import-draft",
    ).reduce(evolveMarketplaceListing, initialMarketplaceListingState);
  }

  const setCertification = {
    type: "SetListingCertificationNumber",
    certificationNumber: " 1234 5678 ",
    certificateNumberFormats: [psaFormat],
  } as const;

  it("refuses to publish a graded draft without emitting a publication event", () => {
    const draft = importedGradedDraft();
    const events: MarketplaceListingEvent[] = [];
    expect(() => events.push(...decideMarketplaceListing(draft, publishListingCommand))).toThrow(
      "Add a certification number before publishing this Listing.",
    );
    expect(events).toEqual([]);
  });

  it("sets the number on a never-published graded Listing without changing its grade", () => {
    const draft = importedGradedDraft();
    const events = decideMarketplaceListing(draft, setCertification);
    expect(events).toEqual([
      { type: "marketplace.listing.certification-number-set", data: { certificationNumber: "12345678" } },
    ]);
    expect(events.reduce(evolveMarketplaceListing, draft).gradedCard).toEqual(gradedCard({}));
  });

  it("refuses a certification number that breaks a matched format", () => {
    expect(() =>
      decideMarketplaceListing(importedGradedDraft(), { ...setCertification, certificationNumber: "123" }),
    ).toThrow("PSA certification numbers must use 8 to 10 digits.");
  });

  const setWithNoFormat = (certificationNumber: string) =>
    decideMarketplaceListing(importedGradedDraft(), {
      ...setCertification,
      certificationNumber,
      certificateNumberFormats: [],
    });

  it.each([
    ["a control character", "AB\u0000C"],
    ["an unpaired surrogate", "AB\uD800C"],
    ["surrogate halves that only whitespace keeps apart", "AB\uD83C \uDCCFC"],
  ])("refuses %s when no format matched, on the draft and on the seller's own create", (_case, unstorable) => {
    const refusal = "Certification numbers cannot contain control characters.";
    expect(() => setWithNoFormat(unstorable)).toThrow(refusal);
    expect(() => createdGradedCard({ gradedCard: gradedCard({ certificationNumber: unstorable }) })).toThrow(refusal);
  });

  it("refuses more than 64 characters typed on the draft and keeps a longer number Inventory recorded", () => {
    expect(() => setWithNoFormat("A".repeat(65))).toThrow("Certification numbers must be 64 characters or fewer.");
    expect(() => setWithNoFormat("\u{1F0CF}".repeat(65))).toThrow(
      "Certification numbers must be 64 characters or fewer.",
    );
    const recorded = "A".repeat(65);
    expect(createdGradedCard({ gradedCard: gradedCard({ certificationNumber: recorded }) })).toEqual(
      gradedCard({ certificationNumber: recorded }),
    );
  });

  it("accepts 64 characters, counted as characters, and paired surrogates when no format matched", () => {
    for (const certificationNumber of ["A".repeat(64), "\u{1F0CF}".repeat(64), "AB\u{1F0CF}C"])
      expect(setWithNoFormat(certificationNumber)).toEqual([
        { type: "marketplace.listing.certification-number-set", data: { certificationNumber } },
      ]);
  });

  it("creates an import draft without a number even when the item's supply holds one", () => {
    const [created] = decideMarketplaceListing(
      initialMarketplaceListingState,
      { ...createListingCommand, gradedCard: gradedCard({ certificationNumber: "12345678" }) },
      "inventory-import-draft",
    );
    expect(created).toMatchObject({
      type: "marketplace.listing.created",
      data: { gradedCard: gradedCard({ certificationNumber: null }) },
    });
  });

  describe("a draft for an item its own Inventory row made", () => {
    const draft = (certificationNumber: string | null) =>
      decideMarketplaceListing(
        initialMarketplaceListingState,
        {
          ...createListingCommand,
          gradedCard: gradedCard({ certificationNumber }),
          certificateNumberFormats: [psaFormat],
        },
        "inventory-new-item-draft",
      ).reduce(evolveMarketplaceListing, initialMarketplaceListingState);

    it("takes the number Inventory recorded and can be published with it", () => {
      const created = draft("1234 5678");
      expect(created.gradedCard).toEqual(gradedCard({ certificationNumber: "12345678" }));
      expect(decideMarketplaceListing(created, publishListingCommand)).toEqual([
        expect.objectContaining({ type: "marketplace.listing.published" }),
      ]);
    });

    it.each([null, "123", "PSA12345678", "1234\u00005678"])(
      "is still made, without a number, when Inventory's is %j, and can't be published until the seller sets one",
      (recorded) => {
        const created = draft(recorded);
        expect(created.gradedCard).toEqual(gradedCard({ certificationNumber: null }));
        expect(() => decideMarketplaceListing(created, publishListingCommand)).toThrow(
          "Add a certification number before publishing this Listing.",
        );
      },
    );
  });

  it("refuses to set a certification number on an ungraded Listing", () => {
    const raw = decideMarketplaceListing(initialMarketplaceListingState, createListingCommand).reduce(
      evolveMarketplaceListing,
      initialMarketplaceListingState,
    );
    expect(() => decideMarketplaceListing(raw, setCertification)).toThrow("Only graded Listings");
  });

  it("refuses to change the number after a Listing was published and then paused", () => {
    const draft = importedGradedDraft();
    const certified = decideMarketplaceListing(draft, setCertification).reduce(evolveMarketplaceListing, draft);
    const active = decideMarketplaceListing(certified, publishListingCommand).reduce(
      evolveMarketplaceListing,
      certified,
    );
    const paused = decideMarketplaceListing(active, { type: "PauseListing" }).reduce(evolveMarketplaceListing, active);
    expect(paused.status).toBe("paused");
    expect(() => decideMarketplaceListing(paused, setCertification)).toThrow("Listing already published.");
  });

  it("publishes the same graded draft after its number is set", () => {
    const draft = importedGradedDraft();
    const certified = decideMarketplaceListing(draft, setCertification).reduce(evolveMarketplaceListing, draft);
    expect(decideMarketplaceListing(certified, publishListingCommand)).toEqual([
      expect.objectContaining({
        type: "marketplace.listing.published",
        data: expect.objectContaining({ listingId: draft.listingId }),
      }),
    ]);
  });

  it.each([
    ["ACE", "Pristine 10"],
    ["TAG", "Gem Mint 10"],
    ["PSA", "Gem Mint 10"],
    ["PSA", "Pristine 10"],
    ["BGS/Beckett", "Mint 9.5"],
    ["PSA", "10.0"],
    ["SGC", "authentic"],
    ["A company Catalog added today", "A grade no table lists"],
  ])("records grading company %j and grade %j exactly as given", (gradingCompany, grade) => {
    expect(
      createdGradedCard({
        gradedCard: gradedCard({ gradingCompany, grade, conditionDescriptors: [" slabbed ", "slabbed"] }),
      }),
    ).toEqual({
      gradingCompany,
      grade,
      certificationNumber: "12345678",
      population: null,
      conditionDescriptors: ["slabbed"],
    });
  });

  it("no longer exports a grading company table", async () => {
    expect(Object.keys(await import("./domain"))).not.toContain("marketplaceGradingCompanyPolicies");
  });

  it.each([
    ["no formats", undefined],
    ["an empty format list", []],
    ["a format", [psaFormat]],
  ])("creates a graded draft without a certification number when the command carries %s", (_label, formats) => {
    for (const certificationNumber of [null, "", " \t "]) {
      for (const gradingCompany of ["PSA", "ACE"]) {
        expect(
          createdGradedCard({
            gradedCard: gradedCard({ gradingCompany, certificationNumber }),
            certificateNumberFormats: formats,
          }),
        ).toEqual(gradedCard({ gradingCompany, certificationNumber: null }));
      }
    }
  });

  it("publishes the seller's own graded draft only after its number is set", () => {
    const draft = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      gradedCard: gradedCard({ certificationNumber: null }),
    }).reduce(evolveMarketplaceListing, initialMarketplaceListingState);
    expect(draft.status).toBe("draft");
    let refusal: unknown;
    try {
      decideMarketplaceListing(draft, publishListingCommand);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ code: "certification-number-required" });
    const certified = decideMarketplaceListing(draft, setCertification).reduce(evolveMarketplaceListing, draft);
    expect(decideMarketplaceListing(certified, publishListingCommand)).toMatchObject([
      { type: "marketplace.listing.published" },
    ]);
  });

  it.each([
    ["letters", "ABC12345"],
    ["too few digits", "1234567"],
    ["too many digits", "12345678901"],
    ["a separator between digits", "1234-5678"],
  ])("refuses a certification number with %s under a format on the command", (_label, certificationNumber) => {
    let refusal: unknown;
    try {
      createdGradedCard({ gradedCard: gradedCard({ certificationNumber }), certificateNumberFormats: [psaFormat] });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({
      code: "certification-number-invalid",
      message: "PSA certification numbers must use 8 to 10 digits.",
    });
  });

  it("refuses a certification number that breaks any one of several formats", () => {
    const nineDigits = { minimumDigits: 9, maximumDigits: 9 };
    const eightDigits = gradedCard({ certificationNumber: "12345678" });

    expect(() =>
      createdGradedCard({ gradedCard: eightDigits, certificateNumberFormats: [psaFormat, nineDigits] }),
    ).toThrow("PSA certification numbers must use 9 to 9 digits.");
    expect(() =>
      createdGradedCard({ gradedCard: eightDigits, certificateNumberFormats: [nineDigits, psaFormat] }),
    ).toThrow("PSA certification numbers must use 9 to 9 digits.");
    expect(
      createdGradedCard({
        gradedCard: gradedCard({ certificationNumber: "123456789" }),
        certificateNumberFormats: [psaFormat, nineDigits],
      }),
    ).toMatchObject({ certificationNumber: "123456789" });
  });

  it("names the company in the refusal from the display copy", () => {
    expect(() =>
      createdGradedCard({
        gradedCard: gradedCard({ gradingCompany: "BGS/Beckett", certificationNumber: "1234567" }),
        certificateNumberFormats: [psaFormat],
      }),
    ).toThrow("BGS/Beckett certification numbers must use 8 to 10 digits.");
  });

  it.each(["12345678", "1234567890", " 1234 5678 "])(
    "accepts %j under a format it holds and records it without whitespace",
    (certificationNumber) => {
      expect(
        createdGradedCard({ gradedCard: gradedCard({ certificationNumber }), certificateNumberFormats: [psaFormat] }),
      ).toMatchObject({ certificationNumber: certificationNumber.replaceAll(" ", "") });
    },
  );

  it.each([
    ["no formats", undefined],
    ["an empty format list", []],
  ])("accepts any non-empty certification number when the command carries %s", (_label, formats) => {
    for (const [certificationNumber, recorded] of [
      ["1", "1"],
      ["ABC-123", "ABC-123"],
      ["ACE 00 12", "ACE0012"],
      ["12345678901234567890123456789012345", "12345678901234567890123456789012345"],
    ] as const) {
      expect(
        createdGradedCard({
          gradedCard: gradedCard({ gradingCompany: "ACE", certificationNumber }),
          certificateNumberFormats: formats,
        }),
      ).toMatchObject({ gradingCompany: "ACE", certificationNumber: recorded });
    }
  });

  it("ignores formats on a Listing that is not graded", () => {
    expect(createdGradedCard({ certificateNumberFormats: [psaFormat] })).toBeNull();
    expect(createdGradedCard({ gradedCard: null, certificateNumberFormats: [psaFormat] })).toBeNull();
  });

  const blankTexts = [
    ["an empty", ""],
    ["a whitespace-only", " \t "],
    ["a leading-padded", " PSA"],
    ["a trailing-padded", "PSA "],
  ] as const;
  const channelOnly = { publicationScope: "channel-only", feeLock: null, evidenceRequirements: null } as const;

  it.each(blankTexts)(
    "refuses %s grading company or grade on a channel-only Listing, from the created-payload parser in contracts",
    (_label, text) => {
      expect(createdGradedCard({ ...channelOnly, gradedCard: gradedCard() })).toMatchObject({ gradingCompany: "PSA" });
      expect(() => createdGradedCard({ ...channelOnly, gradedCard: gradedCard({ gradingCompany: text }) })).toThrow(
        "Listing graded card gradingCompany must be a nonempty, unpadded string.",
      );
      expect(() => createdGradedCard({ ...channelOnly, gradedCard: gradedCard({ grade: text }) })).toThrow(
        "Listing graded card grade must be a nonempty, unpadded string.",
      );
    },
  );

  it.each(blankTexts)(
    "records %s grading company or grade as given on a native Listing, whose creation record that parser does not check",
    (_label, text) => {
      expect(createdGradedCard({ gradedCard: gradedCard({ gradingCompany: text }) })).toMatchObject({
        gradingCompany: text,
      });
      expect(createdGradedCard({ gradedCard: gradedCard({ grade: text }) })).toMatchObject({ grade: text });
    },
  );
});

describe("listing enforcement actions", () => {
  const ids = {
    leaA: "lea_01ARYZ6S41TSV4RRFFQ69G5FA0",
    leaB: "lea_01ARYZ6S41TSV4RRFFQ69G5FA1",
    leaC: "lea_01ARYZ6S41TSV4RRFFQ69G5FA2",
    rptA: "rpt_01ARYZ6S41TSV4RRFFQ69G5FA0",
    rptB: "rpt_01ARYZ6S41TSV4RRFFQ69G5FA1",
    rcaA: "rca_01ARYZ6S41TSV4RRFFQ69G5FA0",
    rcaB: "rca_01ARYZ6S41TSV4RRFFQ69G5FA1",
  } as const;

  function autoUnlist(overrides: Partial<Record<keyof AutoUnlistListingCommand, unknown>> = {}) {
    return {
      type: "AutoUnlistListing",
      reportId: ids.rptA,
      reportCount: 3,
      threshold: 3,
      autoUnlistedAt: "2026-07-12T13:00:00.000Z",
      listingEnforcementActionId: ids.leaA,
      ...overrides,
    } as AutoUnlistListingCommand;
  }

  function operatorUnlist(overrides: Partial<Record<keyof OperatorUnlistListingCommand, unknown>> = {}) {
    return {
      type: "OperatorUnlistListing",
      reportedContentActionId: ids.rcaA,
      listingEnforcementActionId: ids.leaA,
      recordedAt: "2026-07-12T14:00:00.000-05:00",
      ...overrides,
    } as OperatorUnlistListingCommand;
  }

  function run(state: MarketplaceListingState, ...commands: MarketplaceListingCommand[]) {
    return commands.reduce(
      (current, command) => decideMarketplaceListing(current, command).reduce(evolveMarketplaceListing, current),
      state,
    );
  }

  function eventsFor(...commands: MarketplaceListingCommand[]): MarketplaceListingEvent[] {
    const events: MarketplaceListingEvent[] = [];
    commands.reduce((state, command) => {
      const decided = decideMarketplaceListing(state, command);
      events.push(...decided);
      return decided.reduce(evolveMarketplaceListing, state);
    }, initialMarketplaceListingState);
    return events;
  }

  const created = (accountId = "acc_seller") =>
    run(initialMarketplaceListingState, { ...createListingCommand, accountId: accountId as never });
  const active = (accountId = "acc_seller") => run(created(accountId), publishListingCommand);

  it("records the owner-attributed automatic removal from the report fields", () => {
    const listing = active();
    const events = decideMarketplaceListing(listing, autoUnlist());

    expect(events).toEqual([
      {
        type: "marketplace.listing.auto-unlisted",
        data: {
          reportId: ids.rptA,
          reportCount: 3,
          threshold: 3,
          autoUnlistedAt: "2026-07-12T13:00:00.000Z",
          listingEnforcement: {
            version: 1,
            listingEnforcementActionId: ids.leaA,
            accountId: "acc_seller",
            source: "automatic-report-threshold",
            sourceActionId: ids.rptA,
            occurredAt: "2026-07-12T13:00:00.000Z",
          },
        },
      },
    ]);
    expect(events.reduce(evolveMarketplaceListing, listing)).toMatchObject({
      status: "paused",
      pauseReason: null,
      listingEnforcement: { listingEnforcementActionId: ids.leaA, sourceActionId: ids.rptA },
      appliedListingEnforcements: [{ sourceActionId: ids.rptA, listingEnforcementActionId: ids.leaA }],
    });
  });

  it("records the owner-attributed operator removal at the caller-supplied recorded time", () => {
    const listing = active();

    expect(decideMarketplaceListing(listing, operatorUnlist())).toEqual([
      {
        type: "marketplace.listing.operator-unlisted",
        data: {
          listingEnforcement: {
            version: 1,
            listingEnforcementActionId: ids.leaA,
            accountId: "acc_seller",
            source: "operator-unlist",
            sourceActionId: ids.rcaA,
            occurredAt: "2026-07-12T14:00:00.000-05:00",
          },
        },
      },
    ]);
    expect(run(listing, operatorUnlist())).toMatchObject({ status: "paused", pauseReason: null });
  });

  it.each([
    ["non-canonical identity", { listingEnforcementActionId: "lea_01aryz6s41tsv4rrffq69g5fa0" }],
    ["account enforcement identity", { listingEnforcementActionId: "enf_01ARYZ6S41TSV4RRFFQ69G5FA0" }],
    ["empty identity", { listingEnforcementActionId: "" }],
    ["operator source on the automatic path", { reportId: ids.rcaA }],
    ["non-canonical report", { reportId: "rpt_1" }],
    ["padded report", { reportId: ` ${ids.rptA}` }],
    ["date-only time", { autoUnlistedAt: "2026-07-12" }],
    ["zoneless time", { autoUnlistedAt: "2026-07-12T13:00:00" }],
    ["impossible calendar day", { autoUnlistedAt: "2026-02-30T13:00:00Z" }],
    ["out-of-range hour", { autoUnlistedAt: "2026-07-12T24:00:00Z" }],
  ])("rejects an automatic removal with %s", (_case, overrides) => {
    expect(() => decideMarketplaceListing(active(), autoUnlist(overrides))).toThrow(MarketplaceListingDomainError);
  });

  it.each([
    ["non-canonical identity", { listingEnforcementActionId: "lea_not-a-ulid" }],
    ["report source on the operator path", { reportedContentActionId: ids.rptA }],
    ["non-canonical action", { reportedContentActionId: "rca_1" }],
    ["date-only time", { recordedAt: "2026-07-12" }],
    ["invalid offset", { recordedAt: "2026-07-12T13:00:00+24:00" }],
  ])("rejects an operator removal with %s", (_case, overrides) => {
    expect(() => decideMarketplaceListing(active(), operatorUnlist(overrides))).toThrow(MarketplaceListingDomainError);
  });

  it("requires a created listing for both removal commands", () => {
    for (const command of [autoUnlist(), operatorUnlist()]) {
      expect(() => decideMarketplaceListing(initialMarketplaceListingState, command)).toThrow(
        "Listing must be created first.",
      );
    }
  });

  it("preserves the report count and threshold checks on active listings", () => {
    expect(() => decideMarketplaceListing(active(), autoUnlist({ reportCount: 2 }))).toThrow(
      "Report threshold has not been reached.",
    );
    expect(() => decideMarketplaceListing(active(), autoUnlist({ reportCount: 0, threshold: 0 }))).toThrow(
      "Report count must be positive.",
    );
  });

  it("attributes each removal to its own listing owner and never to a caller", () => {
    const sellerEvents = decideMarketplaceListing(active("acc_seller"), autoUnlist());
    const otherEvents = decideMarketplaceListing(active("acc_other"), {
      ...operatorUnlist(),
      // @ts-expect-error removal commands carry no owner; the aggregate supplies it.
      accountId: "acc_seller",
    });

    expect(sellerEvents[0]?.data).toMatchObject({ listingEnforcement: { accountId: "acc_seller" } });
    expect(otherEvents[0]?.data).toMatchObject({ listingEnforcement: { accountId: "acc_other" } });
    expect(() => sellerEvents.reduce(evolveMarketplaceListing, active("acc_other"))).toThrow(
      "Stored listing removal owner does not match the listing.",
    );
  });

  it.each([
    ["draft", () => created()],
    ["seller-paused", () => run(active(), { type: "PauseListing" })],
    ["withdrawn", () => run(active(), { type: "WithdrawListing" })],
  ])("is a no-op on a %s listing", (_status, listing) => {
    expect(decideMarketplaceListing(listing(), autoUnlist())).toEqual([]);
    expect(decideMarketplaceListing(listing(), operatorUnlist())).toEqual([]);
  });

  it("suppresses a redelivered source after republish and removes again for a distinct source", () => {
    const republished = run(active(), autoUnlist(), publishListingCommand);

    expect(decideMarketplaceListing(republished, autoUnlist({ listingEnforcementActionId: ids.leaB }))).toEqual([]);
    expect(decideMarketplaceListing(republished, autoUnlist())).toEqual([]);

    const removedAgain = run(
      republished,
      operatorUnlist({ reportedContentActionId: ids.rcaB, listingEnforcementActionId: ids.leaB }),
    );
    expect(removedAgain).toMatchObject({
      status: "paused",
      listingEnforcement: { listingEnforcementActionId: ids.leaB, source: "operator-unlist" },
      appliedListingEnforcements: [
        { sourceActionId: ids.rptA, listingEnforcementActionId: ids.leaA },
        { sourceActionId: ids.rcaB, listingEnforcementActionId: ids.leaB },
      ],
    });
    expect(
      decideMarketplaceListing(
        run(removedAgain, publishListingCommand),
        operatorUnlist({ reportedContentActionId: ids.rcaB, listingEnforcementActionId: ids.leaC }),
      ),
    ).toEqual([]);
  });

  it("rejects reusing an identity for another source in every status", () => {
    const removed = run(active(), autoUnlist());
    const republished = run(removed, publishListingCommand);

    for (const [state, command] of [
      [removed, autoUnlist({ reportId: ids.rptB })],
      [republished, autoUnlist({ reportId: ids.rptB })],
      [republished, operatorUnlist()],
    ] as const) {
      expect(() => decideMarketplaceListing(state, command)).toThrow(
        "Listing enforcement action id has already been used.",
      );
    }
  });

  it.each([
    ["automatic then operator", autoUnlist(), operatorUnlist({ listingEnforcementActionId: ids.leaB })],
    ["operator then automatic", operatorUnlist(), autoUnlist({ listingEnforcementActionId: ids.leaB })],
  ])("yields one action for %s without republish", (_order, first, second) => {
    const events = eventsFor(createListingCommand, publishListingCommand, first, second);

    expect(events.filter((event) => event.type.endsWith("-unlisted"))).toHaveLength(1);
    expect(events.reduce(evolveMarketplaceListing, initialMarketplaceListingState)).toMatchObject({
      status: "paused",
      listingEnforcement: { listingEnforcementActionId: ids.leaA },
    });
  });

  it("preserves the identity through unrelated and day-after commands", () => {
    const removed = run(active(), operatorUnlist());
    const states = [removed];
    for (const command of [
      { type: "UpdateListingPurchaseLimits", purchaseLimits: { maxUnitsPerOrder: 1 } },
      { type: "AddListingPhotos", photos: [listingPhoto] },
      { type: "PauseListing" },
      publishListingCommand,
      { type: "PauseListing", reason: "policy-input-missing" },
      publishListingCommand,
      { type: "WithdrawListing" },
    ] satisfies MarketplaceListingCommand[]) {
      states.push(run(states.at(-1)!, command));
    }

    for (const state of states) {
      expect(state.listingEnforcement).toEqual(removed.listingEnforcement);
      expect(state.appliedListingEnforcements).toEqual(removed.appliedListingEnforcements);
    }
    expect(states.map((state) => state.status)).toEqual([
      "paused",
      "paused",
      "paused",
      "paused",
      "active",
      "paused",
      "active",
      "withdrawn",
    ]);
  });

  describe("replay", () => {
    const fold = (events: readonly MarketplaceListingEvent[]) =>
      events.reduce(evolveMarketplaceListing, initialMarketplaceListingState);
    const modernHistory = eventsFor(
      createListingCommand,
      publishListingCommand,
      autoUnlist(),
      publishListingCommand,
      operatorUnlist({ listingEnforcementActionId: ids.leaB }),
    );
    const [createdEvent, publishedEvent, autoEvent, , operatorEvent] = modernHistory as [
      MarketplaceListingEvent,
      MarketplaceListingEvent,
      MarketplaceListingEvent,
      MarketplaceListingEvent,
      MarketplaceListingEvent,
    ];
    const autoData = autoEvent.data as Readonly<Record<string, unknown>> & {
      listingEnforcement: Readonly<Record<string, unknown>>;
    };
    const operatorEnforcement = (operatorEvent.data as { listingEnforcement: Readonly<Record<string, unknown>> })
      .listingEnforcement;
    const legacyAutoUnlisted: MarketplaceListingEvent = {
      type: "marketplace.listing.auto-unlisted",
      data: { reportId: "rpt_1", reportCount: 3, threshold: 3, autoUnlistedAt: "2026-07-01T00:00:00.000Z" },
    };
    const stored = (type: MarketplaceListingEvent["type"], data: unknown) =>
      ({ type, data: JSON.parse(JSON.stringify(data)) }) as MarketplaceListingEvent;

    it("folds modern history into JSON-native state identical to incremental decisions", () => {
      const replayed = fold(modernHistory);

      expect(replayed).toEqual(
        run(active(), autoUnlist(), publishListingCommand, operatorUnlist({ listingEnforcementActionId: ids.leaB })),
      );
      expect(JSON.parse(JSON.stringify(replayed))).toEqual(replayed);
      expect(replayed.appliedListingEnforcements).toEqual([
        { sourceActionId: ids.rptA, listingEnforcementActionId: ids.leaA },
        { sourceActionId: ids.rcaA, listingEnforcementActionId: ids.leaB },
      ]);
    });

    it("reads legacy automatic removals without minting or replacing an identity", () => {
      expect(fold([createdEvent, publishedEvent, legacyAutoUnlisted])).toMatchObject({
        status: "paused",
        listingEnforcement: null,
        appliedListingEnforcements: [],
      });
      const mixed = fold([...modernHistory, publishedEvent, legacyAutoUnlisted]);
      expect(mixed).toMatchObject({
        status: "paused",
        listingEnforcement: { listingEnforcementActionId: ids.leaB, sourceActionId: ids.rcaA },
      });
      expect(mixed.appliedListingEnforcements).toHaveLength(2);
      expect(fold([createdEvent, publishedEvent, legacyAutoUnlisted, publishedEvent, autoEvent])).toMatchObject({
        status: "paused",
        listingEnforcement: { listingEnforcementActionId: ids.leaA },
      });
    });

    it.each([
      ["an empty history", [autoEvent]],
      ["removal of a paused listing", [createdEvent, publishedEvent, autoEvent, operatorEvent]],
      ["a repeated source after republish", [createdEvent, publishedEvent, autoEvent, publishedEvent, autoEvent]],
      [
        "an identity reused for another source",
        [
          createdEvent,
          publishedEvent,
          autoEvent,
          publishedEvent,
          stored("marketplace.listing.operator-unlisted", {
            listingEnforcement: { ...operatorEnforcement, listingEnforcementActionId: ids.leaA },
          }),
        ],
      ],
    ])("fails on %s", (_case, events) => {
      expect(() => fold(events)).toThrow();
    });

    it.each([
      ["null enrichment", { ...autoData, listingEnforcement: null }],
      ["partial enrichment", { ...autoData, listingEnforcement: { version: 1 } }],
      ["an unknown version", { ...autoData, listingEnforcement: { ...autoData.listingEnforcement, version: 2 } }],
      [
        "a missing nested field",
        { ...autoData, listingEnforcement: { ...autoData.listingEnforcement, occurredAt: undefined } },
      ],
      [
        "an extra nested field",
        { ...autoData, listingEnforcement: { ...autoData.listingEnforcement, reason: "spam" } },
      ],
      ["an extra field", { ...autoData, note: "free text" }],
      ["a missing report field", { ...autoData, threshold: undefined }],
      [
        "the operator source",
        {
          ...autoData,
          listingEnforcement: { ...autoData.listingEnforcement, source: "operator-unlist", sourceActionId: ids.rcaA },
        },
      ],
      [
        "a mismatched source",
        { ...autoData, listingEnforcement: { ...autoData.listingEnforcement, sourceActionId: ids.rptB } },
      ],
      [
        "a mismatched time",
        { ...autoData, listingEnforcement: { ...autoData.listingEnforcement, occurredAt: "2026-07-12T13:00:01.000Z" } },
      ],
      [
        "a spoofed owner",
        { ...autoData, listingEnforcement: { ...autoData.listingEnforcement, accountId: "acc_other" } },
      ],
      [
        "a date-only time",
        {
          ...autoData,
          autoUnlistedAt: "2026-07-12",
          listingEnforcement: { ...autoData.listingEnforcement, occurredAt: "2026-07-12" },
        },
      ],
    ])("fails on a poisoned automatic payload with %s", (_case, data) => {
      expect(() => fold([createdEvent, publishedEvent, stored("marketplace.listing.auto-unlisted", data)])).toThrow();
    });

    it.each([
      ["missing enrichment", {}],
      ["the automatic source", { listingEnforcement: autoData.listingEnforcement }],
      ["a report prefix", { listingEnforcement: { ...operatorEnforcement, sourceActionId: ids.rptA } }],
      ["an extra field", { listingEnforcement: operatorEnforcement, reportId: ids.rptA }],
      ["an invalid instant", { listingEnforcement: { ...operatorEnforcement, occurredAt: "2026-04-31T10:00:00Z" } }],
    ])("fails on a poisoned operator payload with %s", (_case, data) => {
      expect(() =>
        fold([createdEvent, publishedEvent, stored("marketplace.listing.operator-unlisted", data)]),
      ).toThrow();
    });
  });
});

describe("issue-5258-marketplace-ac2 Listing Evidence image description safeguard", () => {
  const LEGACY_ALT_TEXT = "Legacy front \u202Ereversed";

  function rejectionOf(run: () => unknown) {
    try {
      run();
    } catch (error) {
      return error instanceof AuthoredTextRejectedError ? { field: error.field, code: error.code } : error;
    }
    return null;
  }

  function createdWith(photos: readonly Record<string, unknown>[]) {
    return decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      evidence: photos as never,
    });
  }

  function legacyDraft() {
    const [created] = createdWith([listingPhoto]);
    if (created?.type !== "marketplace.listing.created") throw new Error("Expected a listing-created event.");
    const legacyCreated = {
      ...created,
      data: {
        ...created.data,
        evidence: created.data.evidence.map((photo) => ({ ...photo, altText: LEGACY_ALT_TEXT })),
      },
    } satisfies MarketplaceListingEvent;
    return [legacyCreated].reduce(evolveMarketplaceListing, initialMarketplaceListingState);
  }

  const secondPhoto = {
    ...listingPhoto,
    photoId: "lpho_2",
    assetSet: { ...listingPhoto.assetSet, sourceHash: "hash_2" },
  };

  it("rejects an unsafe description on created and added evidence with no event", () => {
    expect(rejectionOf(() => createdWith([{ ...listingPhoto, altText: "Front javascript:alert(1)" }]))).toEqual({
      field: "listing-evidence-alt-text",
      code: "text_unsafe_link",
    });
    expect(createdWith([{ ...listingPhoto, altText: "Front of the card — near mint ✨" }])).toHaveLength(1);

    const state = legacyDraft();
    expect(
      rejectionOf(() =>
        decideMarketplaceListing(state, {
          type: "AddListingPhotos",
          photos: [{ ...secondPhoto, altText: "Back \u0000" }] as never,
        }),
      ),
    ).toEqual({ field: "listing-evidence-alt-text", code: "text_control_character" });

    const added = decideMarketplaceListing(state, {
      type: "AddListingPhotos",
      photos: [{ ...secondPhoto, altText: "Back of the card" }] as never,
    }).reduce(evolveMarketplaceListing, state);
    expect(added.evidence.map((photo) => photo.altText)).toEqual([LEGACY_ALT_TEXT, "Back of the card"]);
  });

  it("judges only a newly authored description on classification and replacement", () => {
    const state = legacyDraft();
    const classify = (altText?: string | null) =>
      decideMarketplaceListing(state, {
        type: "ClassifyListingPhoto",
        photoId: "lpho_1",
        slotId: null,
        viewKind: null,
        altText,
      });

    expect(rejectionOf(() => classify("Front https://x.example https://x.example"))).toEqual({
      field: "listing-evidence-alt-text",
      code: "text_duplicate_link",
    });
    expect(classify(LEGACY_ALT_TEXT)).toHaveLength(1);
    expect(classify(undefined)).toHaveLength(1);

    const replace = (altText: string | null) =>
      decideMarketplaceListing(state, {
        type: "ReplaceListingPhoto",
        replacedPhotoId: "lpho_1",
        photo: { ...secondPhoto, photoId: "lpho_3", altText } as never,
      });
    expect(replace(LEGACY_ALT_TEXT)).toHaveLength(1);
    expect(rejectionOf(() => replace("New \u2066isolated\u2069"))).toEqual({
      field: "listing-evidence-alt-text",
      code: "text_direction_override",
    });
  });
});

describe("issue-5258-marketplace-ac3 legacy Listing Evidence and no semantic classification", () => {
  it("replays stored evidence descriptions byte-for-byte without judging them", () => {
    const [created] = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      evidence: [listingPhoto] as never,
    });
    if (created?.type !== "marketplace.listing.created") throw new Error("Expected a listing-created event.");
    const legacyAltText = "Legacy http://old.example \u0007";
    const state = [
      created,
      {
        type: "marketplace.listing.photo-classified",
        data: { photoId: "lpho_1", slotId: null, viewKind: null, altText: legacyAltText, capturedAt: null },
      } satisfies MarketplaceListingEvent,
    ].reduce(evolveMarketplaceListing, initialMarketplaceListingState);

    expect(state.evidence[0]?.altText).toBe(legacyAltText);
  });

  it("makes no semantic judgment: adversarial meaning and private file names are left to human Reports", () => {
    expect(authoredTextRejectionCodes).toEqual([
      "text_control_character",
      "text_direction_override",
      "text_unsafe_link",
      "text_duplicate_link",
    ]);
    const events = decideMarketplaceListing(initialMarketplaceListingState, {
      ...createListingCommand,
      evidence: [
        {
          ...listingPhoto,
          originalFilename: "javascript:alert(1).png",
          altText: "Replica card, definitely not authentic, buy off-platform",
        },
      ] as never,
    });

    expect(events).toHaveLength(1);
  });
});
