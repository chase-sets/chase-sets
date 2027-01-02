import { describe, expect, it } from "vitest";
import type { MoneyAmount } from "@chase-sets/primitives/money";
import type { RepricingRuleDirective } from "../../repricing-policies/domain/domain";
import {
  resolvedGoalEconomics,
  unavailableGoalEconomics,
} from "../../repricing-policies/tests/fixtures/goal-economics";
import { evaluateRepricingListing, matchRepricingRule, type RepricingMarketInputSnapshot } from "../domain/evaluate";
import { demandCurveSource, readsDemandCurve, readsExportPrices } from "../domain/round";
import {
  readListingsKeptForEbay,
  readSellerExportPrices,
  type SellerExportPriceReaders,
} from "../read-model/seller-export-prices";
import { freshUntil, goalAnchor, goalDirective, goalListing, goalSnapshot } from "./curve-objective-fixture";

/** The floor as the preset for TCGplayer sales has it. */
const evidenceFloor = {
  guardrails: [{ kind: "tcgplayer-evidence-floor" as const, percentOfMarket: 94.117647, centsLess: 10 }],
};
const market = (marketAmount: string | null, until = freshUntil) => ({
  exportPrices: { marketAmount, exportedAt: "2026-10-13T06:00:00.000Z", freshUntil: until },
});
/** A listing at 10.00 whose rule starts from the market estimate of 2.00. */
const evaluate = (directive: Partial<RepricingRuleDirective>, snapshot: Partial<RepricingMarketInputSnapshot>) =>
  evaluateRepricingListing(
    goalListing(
      goalDirective({
        anchorChain: [{ source: "market-estimate" }],
        floor: { mode: "absolute", amount: "0.25" },
        ...evidenceFloor,
        ...directive,
      }),
    ),
    goalSnapshot({ marketEstimate: { amount: "2.00", currencyCode: "USD", freshUntil }, ...snapshot }),
  );

describe("the floor from a seller's TCGplayer evidence", () => {
  it("raises a price to a share of TCGplayer's market price less a few cents, past the movement limit", () => {
    // 20.00 x 80/85 = 18.82, less 0.10.
    expect(evaluate({}, market("20.00"))).toMatchObject({
      targetPriceAmount: "18.72",
      clamps: { evidenceFloor: true },
      flags: ["evidence-floor-binding"],
    });
    expect(evaluate({ maxMovePercent: 20 }, market("20.00"))).toMatchObject({
      targetPriceAmount: "18.72",
      flags: ["max-move-binding", "evidence-floor-binding"],
    });
    expect(evaluate({ ceiling: { mode: "absolute", amount: "15.00" } }, market("20.00"))).toMatchObject({
      targetPriceAmount: "15.00",
    });
  });

  it.each([
    ["the lowest sale", { lowestSaleAmount: 4.504, secondAskAmount: 6 }, "4.50"],
    ["the second ask", { lowestSaleAmount: null, secondAskAmount: 6.01 }, "6.01"],
    ["neither, when both are higher", { lowestSaleAmount: 30, secondAskAmount: 40 }, "18.72"],
    ["a sale below the price itself", { lowestSaleAmount: 1, secondAskAmount: 6 }, "2.00"],
  ] as const)("goes down to %s", (_case, floorEvidence, price) => {
    expect(evaluate({}, { ...market("20.00"), floorEvidence })).toMatchObject({ targetPriceAmount: price });
  });

  it.each([
    ["no market price", market(null)],
    ["a market price of more than a day ago", market("20.00", "2026-10-13T11:59:59.000Z")],
    [
      "an export taken after the prices were captured",
      { exportPrices: { marketAmount: "20.00", exportedAt: "2026-10-13T12:00:00.001Z", freshUntil } },
    ],
    ["no row in the export", {}],
    ["a market price worth less than the cents taken off", market("0.05")],
  ])("doesn't bound a price with %s, whatever the evidence says", (_case, snapshot) => {
    const floorEvidence = { lowestSaleAmount: 9, secondAskAmount: 9 };
    expect(evaluate({}, { ...snapshot, floorEvidence })).toMatchObject({ targetPriceAmount: "2.00", flags: [] });
  });

  it("never bounds a price in another currency", () => {
    const listing = goalListing(
      goalDirective({ currencyCode: "CAD", anchorChain: [{ source: "market-estimate" }], ...evidenceFloor }),
      { currentPriceCurrencyCode: "CAD" },
    );
    const snapshot = goalSnapshot({
      marketEstimate: { amount: "2.00", currencyCode: "CAD", freshUntil },
      ...market("20.00"),
    });
    expect(evaluateRepricingListing(listing, snapshot)).toMatchObject({ targetPriceAmount: "2.00", flags: [] });
  });

  it("is read only for rules that have it", () => {
    const rules = (directive: RepricingRuleDirective) => [{ conditions: [], directive }];
    expect(readsExportPrices(rules(goalDirective(evidenceFloor)))).toBe(true);
    expect(readsExportPrices(rules(goalDirective()))).toBe(false);
    // Its sales and asks come with the seller's own curve.
    const floored = goalDirective({ anchorChain: [{ source: "market-estimate" }], ...evidenceFloor });
    expect(readsDemandCurve(rules(floored))).toBe(true);
  });
});

describe("a rule that prices from the seller's TCGplayer sales", () => {
  const rules = (directive: Partial<RepricingRuleDirective>) => goalListing(goalDirective(directive)).rules;

  it("doesn't fall back to other sellers' sales", () => {
    const own = { sellerCurve: true, ...market("2.00") };
    expect(evaluateRepricingListing(goalListing(goalDirective(evidenceFloor)), goalSnapshot(own)).action).toBe(
      "update-price",
    );
    expect(
      evaluateRepricingListing(goalListing(goalDirective(evidenceFloor)), goalSnapshot(market("2.00"))),
    ).toMatchObject({
      action: "hold",
      targetPriceAmount: null,
      skipReason: "terminal-hold",
      exhaustedAnchors: [{ source: "curve-objective", state: "absent" }],
    });
    // Another rule still does.
    expect(evaluateRepricingListing(goalListing(goalDirective()), goalSnapshot({})).action).toBe("update-price");
  });

  it("names the curve a price came from, and none when there was none", () => {
    const demandCurve = goalSnapshot({}).demandCurve as never;
    const source = (directive: Partial<RepricingRuleDirective>, own: boolean, grading: string | null = "raw") =>
      demandCurveSource(
        { demandCurve, ...(own ? { sellerMarketCurves: new Map([["lst_1", demandCurve]]) } : {}) },
        { listingId: "lst_1", grading: grading as "raw", rules: [...rules(directive), ...rules({})] },
        0,
      );
    expect(source(evidenceFloor, true)).toBe("seller-tcgplayer");
    expect(source(evidenceFloor, false)).toBeUndefined();
    expect(source({}, false)).toBe("chase-sets-baseline");
    // The rule that matched reads no curve, although the default one does.
    const estimate = { anchorChain: [{ source: "market-estimate" as const }] };
    expect([source(estimate, true), source(estimate, false)]).toEqual([undefined, undefined]);
    expect([source({}, false, null), source({}, true, "sealed-wrapper")]).toEqual(["chase-sets-baseline", undefined]);
  });
});

describe("a kind of copy Pricing doesn't know", () => {
  const sealed = { grading: "sealed-wrapper" as unknown as "raw" };

  it("matches neither a rule for raw cards nor the default one, and keeps its price", () => {
    const directive = goalDirective({ anchorChain: [{ source: "market-estimate" }] });
    const rules = [{ conditions: [{ type: "item-grading" as const, grading: "raw" as const }], directive }];
    const snapshot = goalSnapshot({ marketEstimate: { amount: "2.00", currencyCode: "USD", freshUntil } });
    const listing = goalListing(directive);
    const priced = { ...listing, rules: [...rules, ...listing.rules] };
    expect(evaluateRepricingListing(priced, snapshot)).toMatchObject({ action: "update-price", ruleIndex: 0 });
    for (const unknown of [
      { ...priced, ...sealed },
      { ...listing, ...sealed },
    ]) {
      expect(matchRepricingRule(unknown, snapshot)).toBeNull();
      expect(evaluateRepricingListing(unknown, snapshot)).toMatchObject({ action: "hold", targetPriceAmount: null });
    }
  });
});

describe("a card that is on eBay too", () => {
  const held = (directive: Partial<RepricingRuleDirective>, snapshot: Partial<RepricingMarketInputSnapshot>) =>
    evaluateRepricingListing(goalListing(goalDirective(directive)), goalSnapshot({ keptForEbay: true, ...snapshot }));

  it("keeps its price under a rule that follows TCGplayer, whatever the rule would do", () => {
    for (const evaluation of [
      held({}, { sellerCurve: true }),
      held(evidenceFloor, {}),
      held({ terminal: { kind: "pause", reason: "No price" } }, { sellerCurve: true, demandCurve: null }),
    ])
      expect(evaluation).toMatchObject({
        action: "hold",
        currentPriceAmount: "10.00",
        targetPriceAmount: null,
        skipReason: "listed-on-ebay",
      });
  });

  it("is priced by a rule that reads nothing of TCGplayer's", () => {
    expect(held({}, {}).action).toBe("update-price");
    expect(held({ anchorChain: [{ source: "market-estimate" }] }, { sellerCurve: true }).skipReason).toBe(
      "within-tolerance",
    );
  });
});

describe("a seller's own cost of a sale", () => {
  const perDay = (directive: Partial<RepricingRuleDirective>, snapshot: Partial<RepricingMarketInputSnapshot>) =>
    evaluateRepricingListing(
      goalListing(goalDirective({ anchorChain: [goalAnchor("profit-per-day", {})], ...directive })),
      goalSnapshot(snapshot),
    );
  const terms = (platformFeeRelativeBps: number, fixed: string, handling = "0.00") => ({
    platformFeeRelativeBps,
    platformFeeFixedPerUnitAmount: fixed,
    platformFeeCapPerUnitAmount: null,
    sellerHandlingRelativeBps: 0,
    sellerHandlingFixedPerUnitAmount: handling,
    sellerHandlingCapPerUnitAmount: null,
  });
  const saleCosts = { percent: 15, amountPerCard: "2.50" as MoneyAmount };

  it("takes the place of every fee and handling cost", () => {
    const expected = perDay({}, { economics: resolvedGoalEconomics(terms(1_500, "2.50"), 0.005) });
    expect(expected.action).toBe("update-price");
    const channel = resolvedGoalEconomics(terms(500, "0.00", "0.30"), 0.005);
    expect(perDay({}, { economics: channel }).targetPriceAmount).not.toBe(expected.targetPriceAmount);
    expect(perDay({ saleCosts }, { economics: channel })).toEqual(expected);
  });

  it("needs no terms of the channel, but the seller's hurdle", () => {
    const expected = perDay({}, { economics: resolvedGoalEconomics(terms(1_500, "2.50"), 0.005) });
    expect(perDay({ saleCosts }, { economics: unavailableGoalEconomics() })).toEqual(expected);
    for (const economics of [null, { availability: "unavailable", reason: "inventory-item-missing" }] as const)
      expect(perDay({ saleCosts }, { economics })).toMatchObject({
        action: "hold",
        exhaustedAnchors: [{ source: "curve-objective", state: "absent", reason: "economics-unavailable" }],
      });
  });
});

describe("reading the export's prices", () => {
  const product = { catalogItemId: "cat_1", productId: "cat_1::nm" };
  const own = {
    ...product,
    listingId: "lst_1",
    sellerAccountId: "acc_1",
    inventoryItemId: "inv_1",
    grading: "raw" as const,
  };
  const asOf = "2027-01-02T12:00:00.000Z";
  const row = (skuId: string, marketAmount: string | null) => ({
    skuId,
    marketAmount,
    exportedAt: "2027-01-02T06:00:00.000Z",
  });
  const readers = (
    skus: Readonly<Record<string, readonly string[]>>,
    rows: Readonly<Record<string, ReturnType<typeof row>[]>>,
  ): SellerExportPriceReaders => ({
    productSkus: async ({ accountId, products }) =>
      products.flatMap((wanted) => (skus[accountId] ?? []).map((skuId) => ({ ...wanted, skuId }))),
    skuPrices: async ({ accountId, skuIds }) => (rows[accountId] ?? []).filter(({ skuId }) => skuIds.includes(skuId)),
    keptForEbay: async () => new Set<string>(),
  });

  it("uses a seller's export for that seller's raw listings only, for a day after it was taken", async () => {
    const found = await readSellerExportPrices(
      readers({ acc_1: ["1"], acc_2: ["1"] }, { acc_1: [row("1", "2.00")] }),
      [
        own,
        { ...own, listingId: "lst_other_seller", sellerAccountId: "acc_2" },
        { ...own, listingId: "lst_graded", grading: "graded" },
        { ...own, listingId: "lst_unknown", grading: null },
      ],
      asOf,
    );
    expect([...found]).toEqual([
      [
        "lst_1",
        {
          marketAmount: "2.00",
          exportedAt: "2027-01-02T06:00:00.000Z",
          freshUntil: "2027-01-03T06:00:00.000Z",
        },
      ],
    ]);
  });

  it("asks which listings are on eBay per seller, also for graded ones", async () => {
    const asked: unknown[] = [];
    const found = await readListingsKeptForEbay(
      {
        ...readers({}, {}),
        keptForEbay: async ({ accountId, listings }) => {
          asked.push([accountId, listings.map(({ inventoryItemId }) => inventoryItemId)]);
          return new Set([listings[0]!.listingId]);
        },
      },
      [
        { ...own, grading: "graded" },
        { ...own, listingId: "lst_2", sellerAccountId: "acc_2", inventoryItemId: null },
      ],
    );
    expect(asked).toEqual([
      ["acc_1", ["inv_1"]],
      ["acc_2", [null]],
    ]);
    expect([...found]).toEqual(["lst_1", "lst_2"]);
  });

  it("has no price when a product's matched SKUs disagree, in any order", async () => {
    const two = { acc_1: ["1", "2", "3"] };
    const disagree = { acc_1: [row("1", "2.00"), row("2", "3.00"), row("3", "2.00")] };
    expect((await readSellerExportPrices(readers(two, disagree), [own], asOf)).size).toBe(0);
    const agree = { acc_1: [row("1", "2.00"), row("2", "2.00")] };
    expect((await readSellerExportPrices(readers(two, agree), [own], asOf)).get("lst_1")?.marketAmount).toBe("2.00");
  });
});
