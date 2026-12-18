import { describe, expect, it } from "vitest";
import {
  applyCartReadinessToLines,
  cartReadinessDecisionsFromSnapshot,
  cartReadinessLineHasFulfillment,
  createCartReadinessSnapshot,
  createCartReadinessRead,
  parseCartReadinessDecisionInput,
  validateCartReadinessSnapshot,
  type CartReadinessLine,
} from "./readiness";

const rawProductMeasureSnapshot = {
  catalogItemId: "cat_1",
  productId: "cat_1::form:raw",
  selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
  measureVersion: "pm_test_raw_v1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.02,
  unitWeightOunces: 0.08,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
};

const readyLine: CartReadinessLine = {
  line_id: "cli_ready",
  catalog_catalog_item_id: "cat_1",
  product_id: "cat_1::form:raw",
  item_title: "Charizard",
  quantity: 1,
  fulfillment_mode: "locked-listing",
  locked_listing_id: "lst_current",
  seller_preference_id: null,
  availability_state: "available",
  seller_options: [
    {
      listing_id: "lst_current",
      seller_account_id: "acc_seller",
      seller_display_name: "Card Vault",
      price_amount: "25.00",
      price_currency_code: "USD",
      listing_stream_version: 7,
      available_quantity: 1,
      product_summary: "Raw",
      product_measure_snapshot: rawProductMeasureSnapshot,
    },
  ],
  updated_at: "2026-06-09T00:00:00.000Z",
};

describe("cart readiness snapshots", () => {
  it("returns an authoritative presentation matrix for every line reason", () => {
    const cases = [
      { name: "ready", line: readyLine, reason: "ready", fulfillmentAvailable: true, price: "exact" },
      {
        name: "unavailable",
        line: { ...readyLine, availability_state: "unavailable" as const, seller_options: [] },
        reason: "unavailable",
        fulfillmentAvailable: false,
        price: "deferred",
      },
      {
        name: "waiting-for-supply",
        line: { ...readyLine, availability_state: "waiting-for-supply" as const, seller_options: [] },
        reason: "waiting-for-supply",
        fulfillmentAvailable: false,
        price: "deferred",
      },
      {
        name: "changed",
        line: { ...readyLine, availability_state: "changed" as const },
        reason: "changed",
        fulfillmentAvailable: false,
        price: "exact",
      },
      {
        name: "shipping-measure-missing",
        line: {
          ...readyLine,
          seller_options: [{ ...readyLine.seller_options[0]!, product_measure_snapshot: null }],
        },
        reason: "shipping-measure-missing",
        fulfillmentAvailable: false,
        price: "exact",
      },
      {
        name: "unassigned-fulfillment",
        line: { ...readyLine, fulfillment_mode: "optimize" as const, locked_listing_id: null, seller_options: [] },
        reason: "unassigned-fulfillment",
        fulfillmentAvailable: false,
        price: "deferred",
      },
    ] as const;

    for (const candidate of cases) {
      const presentation = createCartReadinessSnapshot([candidate.line]).linePresentations[0];
      expect(presentation, candidate.name).toMatchObject({
        lineId: candidate.line.line_id,
        reason: candidate.reason,
        fulfillmentAvailable: candidate.fulfillmentAvailable,
        price: candidate.price === "deferred" ? null : { state: candidate.price },
      });
    }

    const usd = readyLine;
    const eur = {
      ...readyLine,
      line_id: "cli_eur_matrix",
      locked_listing_id: "lst_eur_matrix",
      seller_options: [{ ...readyLine.seller_options[0]!, listing_id: "lst_eur_matrix", price_currency_code: "EUR" }],
    };
    const mixed = createCartReadinessSnapshot([usd, eur]);
    expect(
      mixed.linePresentations.map(({ lineId, reason, fulfillmentAvailable, price }) => ({
        lineId,
        reason,
        fulfillmentAvailable,
        price,
      })),
    ).toEqual([
      {
        lineId: "cli_eur_matrix",
        reason: "currency-mismatch",
        fulfillmentAvailable: true,
        price: { state: "exact", amount: "25.00", currency: "EUR" },
      },
      {
        lineId: "cli_ready",
        reason: "currency-mismatch",
        fulfillmentAvailable: true,
        price: { state: "exact", amount: "25.00", currency: "USD" },
      },
    ]);
  });

  it("distinguishes priced Smart Match and unpriced controls in the presentation", () => {
    const smartMatch = createCartReadinessSnapshot([
      {
        ...readyLine,
        line_id: "cli_smart_matrix",
        fulfillment_mode: "optimize",
        locked_listing_id: null,
        seller_options: [{ ...readyLine.seller_options[0]!, listing_id: "lst_smart_matrix", price_amount: "20.00" }],
      },
    ]).linePresentations[0];
    expect(smartMatch).toMatchObject({ price: { state: "indicative", amount: "20.00", currency: "USD" } });

    const unpriced = createCartReadinessSnapshot([
      {
        ...readyLine,
        line_id: "cli_unpriced_matrix",
        seller_options: [{ ...readyLine.seller_options[0]!, listing_stream_version: null }],
      },
    ]).linePresentations[0];
    expect(unpriced).toMatchObject({ reason: "unassigned-fulfillment", fulfillmentAvailable: false, price: null });
  });

  it("marks a fully assigned cart ready for checkout", () => {
    const snapshot = createCartReadinessSnapshot([readyLine]);

    expect(snapshot).toMatchObject({
      schemaVersion: "checkout.cart-readiness.v1",
      source: "cart",
      status: "ready",
      includedLineIds: ["cli_ready"],
      unresolvedLineIds: [],
      fulfillmentGroups: [
        expect.objectContaining({
          lineIds: ["cli_ready"],
          listingIds: ["lst_current"],
          sellerAccountId: "acc_seller",
          sellerDisplayName: "Card Vault",
          itemCount: 1,
          packageCount: 1,
          downstreamReferenceStatus: "not-started",
        }),
      ],
    });
    expect(snapshot.snapshotId).toMatch(/^cr_/);
    expect(snapshot.sourceRevision).toBe("cr_3jy5xy");
    expect(snapshot.snapshotId).toBe("cr_ojw5z1");
    expect(snapshot.fulfillmentGroups[0]?.groupId).toMatch(/^cfg_/);
    expect(snapshot.fulfillmentGroups[0]?.supportReference).toMatch(/^CSG-/);
    expect(cartReadinessLineHasFulfillment(readyLine)).toBe(true);
  });

  it("keeps presentation prices deferred when a locked seller option has no valid stream version", () => {
    const invalidOption = createCartReadinessSnapshot([
      {
        ...readyLine,
        seller_options: [{ ...readyLine.seller_options[0]!, listing_stream_version: null }],
      },
    ]);
    expect(invalidOption.linePresentations[0]?.price).toBeNull();

    const invalidSnapshot = createCartReadinessSnapshot([
      {
        ...readyLine,
        seller_options: [],
        selected_listing_id: "lst_current",
        selected_listing_price_amount: "25.00",
        selected_listing_price_currency_code: "USD",
        selected_listing_stream_version: null,
      },
    ]);
    expect(invalidSnapshot.linePresentations[0]?.price).toBeNull();
  });

  it("uses a valid locked-listing snapshot stream version for exact presentation pricing", () => {
    const snapshot = createCartReadinessSnapshot([
      {
        ...readyLine,
        seller_options: [],
        selected_listing_id: "lst_current",
        selected_listing_price_amount: "25.00",
        selected_listing_price_currency_code: "USD",
        selected_listing_stream_version: 9,
      },
    ]);
    expect(snapshot.linePresentations[0]?.price).toEqual({
      state: "exact",
      amount: "25.00",
      currency: "USD",
    });
  });

  it("builds separate support-safe groups for multiple sellers before checkout", () => {
    const secondSellerLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_second",
      locked_listing_id: "lst_second",
      seller_options: [
        {
          listing_id: "lst_second",
          seller_account_id: "acc_second_seller",
          seller_display_name: "Second Seller",
          price_amount: "10.00",
          price_currency_code: "USD",
          listing_stream_version: 8,
          available_quantity: 2,
          product_summary: "Raw",
          product_measure_snapshot: rawProductMeasureSnapshot,
        },
      ],
    };

    const snapshot = createCartReadinessSnapshot([readyLine, secondSellerLine]);

    expect(snapshot.status).toBe("ready");
    expect(snapshot.fulfillmentGroups).toHaveLength(2);
    expect(snapshot.fulfillmentGroups.map((group) => group.sellerAccountId).sort()).toEqual([
      "acc_second_seller",
      "acc_seller",
    ]);
    expect(snapshot.fulfillmentGroups.flatMap((group) => group.lineIds).sort()).toEqual(["cli_ready", "cli_second"]);
  });

  it("blocks checkout when fulfillment is unassigned", () => {
    const unassigned: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_unassigned",
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [],
    };

    const snapshot = createCartReadinessSnapshot([readyLine, unassigned]);

    expect(snapshot.status).toBe("needs-resolution");
    expect(snapshot.unresolvedLineIds).toEqual(["cli_unassigned"]);
    expect(snapshot.fulfillmentGroups).toEqual([]);
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_unassigned",
      outcome: "checkout",
      reason: "unassigned-fulfillment",
    });
  });

  it("allows unavailable lines to stay in the cart outside checkout", () => {
    const unavailable: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_waiting",
      availability_state: "waiting-for-supply",
      seller_options: [],
    };

    const snapshot = createCartReadinessSnapshot([readyLine, unavailable], {
      lineOutcomes: [{ lineId: "cli_waiting", outcome: "save-for-later" }],
    });

    expect(snapshot.status).toBe("ready");
    expect(snapshot.includedLineIds).toEqual(["cli_ready"]);
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_waiting",
      outcome: "save-for-later",
      reason: "waiting-for-supply",
    });
  });

  it("honors save and remove decisions for ready lines before checkout starts", () => {
    const saved: CartReadinessLine = { ...readyLine, line_id: "cli_saved" };
    const removed: CartReadinessLine = { ...readyLine, line_id: "cli_removed" };

    const snapshot = createCartReadinessSnapshot([readyLine, saved, removed], {
      lineOutcomes: [
        { lineId: "cli_saved", outcome: "save-for-later" },
        { lineId: "cli_removed", outcome: "removed" },
      ],
    });

    expect(snapshot.status).toBe("ready");
    expect(snapshot.includedLineIds).toEqual(["cli_ready"]);
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_saved",
      outcome: "save-for-later",
      reason: "ready",
    });
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_removed",
      outcome: "removed",
      reason: "ready",
    });
    expect(applyCartReadinessToLines([readyLine, saved, removed], snapshot)).toEqual([readyLine]);
  });

  it("surfaces optional savings and applies an accepted fulfillment selection to checkout lines", () => {
    const expensiveLockedLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_optimized",
      locked_listing_id: "lst_expensive",
      seller_options: [
        {
          listing_id: "lst_expensive",
          seller_account_id: "acc_expensive",
          seller_display_name: "Expensive Seller",
          price_amount: "30.00",
          price_currency_code: "USD",
          listing_stream_version: 8,
          available_quantity: 1,
          product_summary: "Raw",
          product_measure_snapshot: rawProductMeasureSnapshot,
        },
        {
          listing_id: "lst_lower",
          seller_account_id: "acc_lower",
          seller_display_name: "Lower Seller",
          price_amount: "24.00",
          price_currency_code: "USD",
          listing_stream_version: 9,
          available_quantity: 1,
          product_summary: "Raw",
          product_measure_snapshot: rawProductMeasureSnapshot,
        },
      ],
    };

    const proposed = createCartReadinessSnapshot([expensiveLockedLine]);
    const accepted = createCartReadinessSnapshot([expensiveLockedLine], {
      optimization: { decision: "accepted", lineId: "cli_optimized", listingId: "lst_lower" },
    });
    const checkoutLines = applyCartReadinessToLines([expensiveLockedLine], accepted);

    expect(proposed.optimization).toMatchObject({
      available: false,
      proposedLineId: "cli_optimized",
      proposedListingId: "lst_lower",
      currentListingId: "lst_expensive",
      savingsAmount: null,
      currency: "USD",
    });
    expect(proposed.customerSafeFacts).toEqual(["Ready for checkout."]);
    expect(createCartReadinessRead([expensiveLockedLine]).savings).toBeNull();
    expect(accepted.status).toBe("ready");
    expect(accepted.optimization.decision).toBe("accepted");
    expect(checkoutLines[0]).toMatchObject({
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_lower",
    });
  });

  it("keeps incomplete legacy Listing money pairs out of fulfillment and savings", () => {
    const incompleteLine: CartReadinessLine = {
      ...readyLine,
      seller_options: [{ ...readyLine.seller_options[0]!, price_currency_code: null }],
    };

    const snapshot = createCartReadinessSnapshot([incompleteLine]);

    expect(cartReadinessLineHasFulfillment(incompleteLine)).toBe(false);
    expect(snapshot.status).toBe("blocked");
    expect(snapshot.optimization.available).toBe(false);
  });

  it("keeps complete cross-currency Listing prices out of savings comparisons", () => {
    const crossCurrencyLine: CartReadinessLine = {
      ...readyLine,
      seller_options: [
        { ...readyLine.seller_options[0]!, price_amount: "30.00" },
        {
          ...readyLine.seller_options[0]!,
          listing_id: "lst_eur_lower",
          price_amount: "24.00",
          price_currency_code: "EUR",
          listing_stream_version: 8,
        },
      ],
    };

    const snapshot = createCartReadinessSnapshot([crossCurrencyLine]);

    expect(cartReadinessLineHasFulfillment(crossCurrencyLine)).toBe(true);
    expect(snapshot.status).toBe("ready");
    expect(snapshot.optimization.available).toBe(false);
  });

  it("keeps a complete two-line EUR cart ready under one authoritative currency", () => {
    const eurLine: CartReadinessLine = {
      ...readyLine,
      seller_options: [
        {
          ...readyLine.seller_options[0]!,
          price_currency_code: "EUR",
        },
      ],
    };
    const secondEurLine: CartReadinessLine = {
      ...eurLine,
      line_id: "cli_eur_second",
      locked_listing_id: "lst_eur_second",
      seller_options: [
        {
          ...eurLine.seller_options[0]!,
          listing_id: "lst_eur_second",
          listing_stream_version: 8,
        },
      ],
    };

    const snapshot = createCartReadinessSnapshot([eurLine, secondEurLine]);

    expect(snapshot.status).toBe("ready");
    expect(snapshot.unresolvedLineIds).toEqual([]);
    expect(snapshot.includedLineIds).toEqual(["cli_eur_second", "cli_ready"]);
  });

  it("names a cart-wide currency mismatch and keeps mixed Listing prices out of Checkout Session", () => {
    const eurLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_eur",
      locked_listing_id: "lst_eur",
      seller_options: [
        {
          ...readyLine.seller_options[0]!,
          listing_id: "lst_eur",
          price_currency_code: "EUR",
          listing_stream_version: 8,
        },
      ],
    };

    const snapshot = createCartReadinessSnapshot([readyLine, eurLine]);

    expect(snapshot.status).toBe("needs-resolution");
    expect(snapshot.includedLineIds).toEqual([]);
    expect(snapshot.unresolvedLineIds).toEqual(["cli_eur", "cli_ready"]);
    expect(snapshot.lineOutcomes).toEqual([
      { lineId: "cli_eur", outcome: "checkout", reason: "currency-mismatch" },
      { lineId: "cli_ready", outcome: "checkout", reason: "currency-mismatch" },
    ]);
    expect(snapshot.fulfillmentGroups).toEqual([]);
    expect(snapshot.customerSafeFacts).toContain("Cart items use different currencies.");
  });

  it("projects declined subtotal, blocked count, and accepted optimization from one cart read", () => {
    const read = createCartReadinessRead([readyLine]);

    expect(read.loaded.status).toBe("ready");
    expect(read.declined.status).toBe("ready");
    expect(read.accepted).toBeNull();
    expect(read.estimatedSubtotal).toEqual({ amount: "25.00", currency: "USD" });
    expect(read.blockedLineCount).toBe(0);
    expect(read.savings).toBeNull();
  });

  it("fails closed for unresolved and mixed-currency carts", () => {
    const unresolved = createCartReadinessRead([{ ...readyLine, availability_state: "unavailable" }]);
    const eurLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_eur_read",
      locked_listing_id: "lst_eur_read",
      seller_options: [{ ...readyLine.seller_options[0]!, listing_id: "lst_eur_read", price_currency_code: "EUR" }],
    };
    const mixed = createCartReadinessRead([readyLine, eurLine]);

    expect(unresolved.blockedLineCount).toBe(1);
    expect(unresolved.estimatedSubtotal).toBeNull();
    expect(mixed.blockedLineCount).toBe(2);
    expect(mixed.estimatedSubtotal).toBeNull();
  });

  it("locks Smart Match lines to the readiness-selected listing before checkout starts", () => {
    const smartMatchLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_smart_match",
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [
        { ...readyLine.seller_options[0]!, listing_id: "lst_high", price_amount: "30.00" },
        { ...readyLine.seller_options[0]!, listing_id: "lst_low", price_amount: "20.00" },
      ],
    };

    const snapshot = createCartReadinessSnapshot([smartMatchLine]);
    const checkoutLines = applyCartReadinessToLines([smartMatchLine], snapshot);

    expect(snapshot.fulfillmentGroups).toHaveLength(1);
    expect(snapshot.fulfillmentGroups[0]).toMatchObject({
      lineIds: ["cli_smart_match"],
      listingIds: ["lst_low"],
      sellerAccountId: "acc_seller",
    });
    expect(checkoutLines[0]).toMatchObject({
      fulfillment_mode: "locked-listing",
      locked_listing_id: "lst_low",
    });
  });

  it("records a declined optimization while preserving the current valid fulfillment selection", () => {
    const expensiveLockedLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_declined",
      locked_listing_id: "lst_expensive",
      seller_options: [
        { ...readyLine.seller_options[0]!, listing_id: "lst_expensive", price_amount: "30.00" },
        { ...readyLine.seller_options[0]!, listing_id: "lst_lower", price_amount: "24.00" },
      ],
    };

    const snapshot = createCartReadinessSnapshot([expensiveLockedLine], {
      optimization: { decision: "declined", lineId: "cli_declined", listingId: "lst_lower" },
    });

    expect(snapshot.status).toBe("ready");
    expect(snapshot.optimization.decision).toBe("declined");
    expect(applyCartReadinessToLines([expensiveLockedLine], snapshot)[0]?.locked_listing_id).toBe("lst_expensive");
  });

  it("replays stored customer decisions when revalidating an active checkout session", () => {
    const expensiveLockedLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_optimized",
      locked_listing_id: "lst_expensive",
      seller_options: [
        { ...readyLine.seller_options[0]!, listing_id: "lst_expensive", price_amount: "30.00" },
        { ...readyLine.seller_options[0]!, listing_id: "lst_lower", price_amount: "24.00" },
      ],
    };
    const saved: CartReadinessLine = { ...readyLine, line_id: "cli_saved" };
    const removed: CartReadinessLine = { ...readyLine, line_id: "cli_removed" };
    const currentLines = [expensiveLockedLine, saved, removed];

    for (const decision of ["accepted", "declined"] as const) {
      const snapshot = createCartReadinessSnapshot(currentLines, {
        lineOutcomes: [
          { lineId: "cli_saved", outcome: "save-for-later" },
          { lineId: "cli_removed", outcome: "removed" },
        ],
        optimization: { decision, lineId: "cli_optimized", listingId: "lst_lower" },
      });

      const decisions = cartReadinessDecisionsFromSnapshot(snapshot);

      expect(decisions).toEqual({
        lineOutcomes: [
          { lineId: "cli_removed", outcome: "removed" },
          { lineId: "cli_saved", outcome: "save-for-later" },
        ],
        optimization: { decision, lineId: "cli_optimized", listingId: "lst_lower" },
      });
      expect(
        validateCartReadinessSnapshot(currentLines, {
          snapshotId: snapshot.snapshotId,
          sourceRevision: snapshot.sourceRevision,
          decisions,
        }).valid,
      ).toBe(true);
    }
  });

  it("parses readiness decisions without promoting malformed outcomes", () => {
    expect(
      parseCartReadinessDecisionInput({
        line_outcomes: [
          { line_id: "cli_waiting", outcome: "save-for-later" },
          { line_id: "cli_drop", outcome: "removed" },
          { line_id: "cli_bad", outcome: "checkout" },
        ],
        optimization: { decision: "accepted", line_id: "cli_1", listing_id: "lst_lower" },
      }),
    ).toEqual({
      lineOutcomes: [
        { lineId: "cli_waiting", outcome: "save-for-later" },
        { lineId: "cli_drop", outcome: "removed" },
      ],
      optimization: { decision: "accepted", lineId: "cli_1", listingId: "lst_lower" },
    });
  });

  it("rejects stale readiness tokens when cart facts change", () => {
    const snapshot = createCartReadinessSnapshot([readyLine]);
    const changedLine = {
      ...readyLine,
      quantity: 2,
      seller_options: readyLine.seller_options.map((option) => ({
        ...option,
        available_quantity: 2,
      })),
    };

    expect(
      validateCartReadinessSnapshot([changedLine], {
        snapshotId: snapshot.snapshotId,
        sourceRevision: snapshot.sourceRevision,
      }),
    ).toMatchObject({
      valid: false,
      current: { status: "ready" },
    });
  });

  it("binds union readiness to the presented source while staying stable across a semantic copy relocation", () => {
    const unionLine: CartReadinessLine = {
      ...readyLine,
      item_subtitle: "Unlimited",
      selected_options: [{ dimensionId: "form", optionId: "raw" }],
      product_summary: "Raw card",
      seller_options: [
        readyLine.seller_options[0]!,
        {
          ...readyLine.seller_options[0]!,
          listing_id: "lst_alternate",
          price_amount: "30.00",
        },
      ],
    };
    const source = { accountId: " acc_buyer ", presentedAnonymousCartId: " anon_cart_a " };
    const beforeCopy = createCartReadinessSnapshot([unionLine], undefined, source);
    const duringCopy = createCartReadinessSnapshot(
      [{ ...unionLine, updated_at: "2026-07-01T00:00:00.000Z" }],
      undefined,
      source,
    );
    const afterCopy = createCartReadinessSnapshot(
      [
        {
          ...unionLine,
          seller_options: [...unionLine.seller_options].reverse(),
          updated_at: "2026-08-01T00:00:00.000Z",
        },
      ],
      undefined,
      source,
    );

    expect(duringCopy.sourceRevision).toBe(beforeCopy.sourceRevision);
    expect(afterCopy.sourceRevision).toBe(beforeCopy.sourceRevision);
    expect(afterCopy.snapshotId).toBe(beforeCopy.snapshotId);
    expect(
      createCartReadinessSnapshot([unionLine], undefined, {
        accountId: "acc_buyer",
        presentedAnonymousCartId: "anon_cart_b",
      }).sourceRevision,
    ).not.toBe(beforeCopy.sourceRevision);
    expect(createCartReadinessSnapshot([unionLine]).sourceRevision).not.toBe(beforeCopy.sourceRevision);
  });

  it.each([
    ["catalog item", { catalog_catalog_item_id: "cat_changed" }],
    ["product", { product_id: "cat_1::form:graded" }],
    ["title", { item_title: "Changed title" }],
    ["subtitle", { item_subtitle: "Changed subtitle" }],
    ["selected options", { selected_options: [{ dimensionId: "form", optionId: "graded" }] }],
    ["product summary", { product_summary: "Changed summary" }],
    ["quantity", { quantity: 2 }],
    ["fulfillment", { fulfillment_mode: "optimize", locked_listing_id: null }],
    ["seller preference", { seller_preference_id: "lst_preferred" }],
    ["availability", { availability_state: "changed" }],
    [
      "seller option",
      {
        seller_options: readyLine.seller_options.map((option) => ({
          ...option,
          available_quantity: option.available_quantity + 1,
        })),
      },
    ],
  ] as const)("changes the union revision when the winning line %s changes", (_label, change) => {
    const source = { accountId: "acc_buyer", presentedAnonymousCartId: "anon_cart_a" };
    const baseline = createCartReadinessSnapshot([readyLine], undefined, source);
    const changed = createCartReadinessSnapshot([{ ...readyLine, ...change }], undefined, source);

    expect(changed.sourceRevision).not.toBe(baseline.sourceRevision);
  });

  it("keeps a locked line ready and offers a Save-$X proposal when a cheaper option exists", () => {
    const lockedWithCheaperAlternative: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_locked_cheaper",
      locked_listing_id: "lst_current",
      seller_options: [
        { ...readyLine.seller_options[0]!, listing_id: "lst_current", price_amount: "30.00" },
        { ...readyLine.seller_options[0]!, listing_id: "lst_cheaper", price_amount: "22.00" },
      ],
    };

    const snapshot = createCartReadinessSnapshot([lockedWithCheaperAlternative]);

    expect(cartReadinessLineHasFulfillment(lockedWithCheaperAlternative)).toBe(true);
    expect(snapshot.status).toBe("ready");
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_locked_cheaper",
      outcome: "checkout",
      reason: "ready",
    });
    expect(snapshot.optimization).toMatchObject({
      available: false,
      proposedLineId: "cli_locked_cheaper",
      proposedListingId: "lst_cheaper",
      currentListingId: "lst_current",
      savingsAmount: null,
    });
  });

  it("does not report a locked line ready when its listing is gone from populated options", () => {
    const goneLockedLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_gone",
      locked_listing_id: "lst_withdrawn",
      seller_options: [{ ...readyLine.seller_options[0]!, listing_id: "lst_other", price_amount: "19.00" }],
    };

    const snapshot = createCartReadinessSnapshot([readyLine, goneLockedLine]);

    expect(cartReadinessLineHasFulfillment(goneLockedLine)).toBe(false);
    expect(snapshot.status).toBe("needs-resolution");
    expect(snapshot.includedLineIds).toEqual(["cli_ready"]);
    expect(snapshot.unresolvedLineIds).toEqual(["cli_gone"]);
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_gone",
      outcome: "checkout",
      reason: "changed",
    });
    // A gone locked listing has no current price, so it yields no Save-$X proposal of its own.
    expect(snapshot.optimization.proposedLineId).not.toBe("cli_gone");
  });

  it("blocks a locked line while its selected listing is missing from projected supply", () => {
    const lockedWithoutProjectedOptions: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_no_data",
      locked_listing_id: "lst_pinned",
      seller_options: [],
    };

    const snapshot = createCartReadinessSnapshot([lockedWithoutProjectedOptions]);

    expect(cartReadinessLineHasFulfillment(lockedWithoutProjectedOptions)).toBe(false);
    expect(snapshot.status).toBe("blocked");
    expect(snapshot.unresolvedLineIds).toEqual(["cli_no_data"]);
    expect(snapshot.fulfillmentGroups).toEqual([]);
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_no_data",
      outcome: "checkout",
      reason: "waiting-for-supply",
    });
  });

  it("blocks a priced and available listing when its shipping measure is missing", () => {
    const missingMeasureLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_missing_measure",
      seller_options: [
        {
          ...readyLine.seller_options[0]!,
          product_measure_snapshot: null,
        },
      ],
    };

    const snapshot = createCartReadinessSnapshot([missingMeasureLine]);

    expect(cartReadinessLineHasFulfillment(missingMeasureLine)).toBe(false);
    expect(snapshot.status).toBe("blocked");
    expect(snapshot.unresolvedLineIds).toEqual(["cli_missing_measure"]);
    expect(snapshot.fulfillmentGroups).toEqual([]);
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_missing_measure",
      outcome: "checkout",
      reason: "shipping-measure-missing",
    });
  });

  it("marks a Smart Match line ready when active options exist", () => {
    const optimizeWithOptions: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_optimize_ready",
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [
        { ...readyLine.seller_options[0]!, listing_id: "lst_a", price_amount: "21.00" },
        { ...readyLine.seller_options[0]!, listing_id: "lst_b", price_amount: "18.00" },
      ],
    };

    const snapshot = createCartReadinessSnapshot([optimizeWithOptions]);

    expect(cartReadinessLineHasFulfillment(optimizeWithOptions)).toBe(true);
    expect(snapshot.status).toBe("ready");
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_optimize_ready",
      outcome: "checkout",
      reason: "ready",
    });
  });

  it("selects a fulfilling Smart Match Listing when a sibling lacks shipping measures", () => {
    const optimizeWithIncompleteSibling: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_optimize_measured",
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [
        { ...readyLine.seller_options[0]!, listing_id: "lst_measured", price_amount: "18.00" },
        {
          ...readyLine.seller_options[0]!,
          listing_id: "lst_missing_measure",
          price_amount: "17.00",
          product_measure_snapshot: null,
        },
      ],
    };

    const snapshot = createCartReadinessSnapshot([optimizeWithIncompleteSibling]);

    expect(snapshot.status).toBe("ready");
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_optimize_measured",
      outcome: "checkout",
      reason: "ready",
    });
    expect(snapshot.fulfillmentGroups[0]?.listingIds).toEqual(["lst_measured"]);
  });

  it("keeps Smart Match unresolved when no single Listing can fulfill its quantity", () => {
    const splitSupplyLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_optimize_split_supply",
      quantity: 2,
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [
        { ...readyLine.seller_options[0]!, listing_id: "lst_a", available_quantity: 1, price_amount: "10.00" },
        { ...readyLine.seller_options[0]!, listing_id: "lst_b", available_quantity: 1, price_amount: "10.00" },
      ],
    };

    const snapshot = createCartReadinessSnapshot([splitSupplyLine]);

    expect(cartReadinessLineHasFulfillment(splitSupplyLine)).toBe(false);
    expect(snapshot.status).toBe("needs-resolution");
    expect(snapshot.includedLineIds).toEqual([]);
    expect(snapshot.unresolvedLineIds).toEqual(["cli_optimize_split_supply"]);
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_optimize_split_supply",
      outcome: "checkout",
      reason: "unassigned-fulfillment",
    });
    expect(snapshot.fulfillmentGroups).toEqual([]);
    expect(applyCartReadinessToLines([splitSupplyLine], snapshot)).toEqual([]);
  });

  it("does not aggregate split Smart Match supply while evaluating shipping measures", () => {
    const splitSupplyMissingMeasureLine: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_optimize_split_missing_measure",
      quantity: 3,
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [
        { ...readyLine.seller_options[0]!, listing_id: "lst_a", available_quantity: 2, price_amount: "21.00" },
        {
          ...readyLine.seller_options[0]!,
          listing_id: "lst_b",
          available_quantity: 1,
          price_amount: "18.00",
          product_measure_snapshot: null,
        },
      ],
    };

    const snapshot = createCartReadinessSnapshot([splitSupplyMissingMeasureLine]);

    expect(cartReadinessLineHasFulfillment(splitSupplyMissingMeasureLine)).toBe(false);
    expect(snapshot.status).toBe("needs-resolution");
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_optimize_split_missing_measure",
      outcome: "checkout",
      reason: "unassigned-fulfillment",
    });
  });

  it("flags a Smart Match line needing attention when no active options exist", () => {
    const optimizeWithoutOptions: CartReadinessLine = {
      ...readyLine,
      line_id: "cli_optimize_empty",
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [],
    };

    const snapshot = createCartReadinessSnapshot([readyLine, optimizeWithoutOptions]);

    expect(cartReadinessLineHasFulfillment(optimizeWithoutOptions)).toBe(false);
    expect(snapshot.unresolvedLineIds).toEqual(["cli_optimize_empty"]);
    expect(snapshot.lineOutcomes).toContainEqual({
      lineId: "cli_optimize_empty",
      outcome: "checkout",
      reason: "unassigned-fulfillment",
    });
  });

  it("rejects stale readiness when seller group facts change", () => {
    const snapshot = createCartReadinessSnapshot([readyLine]);
    const changedSellerLine: CartReadinessLine = {
      ...readyLine,
      seller_options: [
        {
          ...readyLine.seller_options[0]!,
          seller_account_id: "acc_new_seller",
          seller_display_name: "New Seller",
        },
      ],
    };

    const validation = validateCartReadinessSnapshot([changedSellerLine], {
      snapshotId: snapshot.snapshotId,
      sourceRevision: snapshot.sourceRevision,
    });

    expect(validation.valid).toBe(false);
    expect(validation.current.fulfillmentGroups[0]).toMatchObject({
      sellerAccountId: "acc_new_seller",
      sellerDisplayName: "New Seller",
    });
  });
});
