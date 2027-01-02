import { describe, expect, it } from "vitest";
import type { RepricingAnchor, RepricingRule, RepricingRuleDirective } from "../../repricing-policies/domain/domain";
import {
  evaluateRepricingListing,
  type RepricingExportPrices,
  type RepricingListingEvaluationInput,
  type RepricingMarketInputSnapshot,
} from "../domain/evaluate";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE } from "../domain/policy";
import { planRepricingRound, planSettledPrices, readsDemandCurve, readsExportPrices } from "../domain/round";
import type { RepricingRoundInputs, RepricingRoundListing } from "../read-model/queries";
import {
  readListingsKeptForEbay,
  readSellerExportPrices,
  type SellerExportPriceReaders,
} from "../read-model/seller-export-prices";

const capturedAt = "2027-01-02T12:00:00.000Z";
const follow: readonly RepricingAnchor[] = [{ source: "tcgplayer-market-price" }, { source: "tcgplayer-low-price" }];
const lowFloor = { guardrails: [{ kind: "tcgplayer-low-price-floor" as const }] };
const directive = (overrides: Partial<RepricingRuleDirective> = {}): RepricingRuleDirective => ({
  currencyCode: "USD",
  anchorChain: follow,
  offset: { mode: "percent", percent: 0 },
  floor: { mode: "absolute", amount: "0.25" },
  ceiling: null,
  tolerance: { mode: "percent", percent: 2 },
  rounding: { mode: "none" },
  maxMovePercent: null,
  terminal: { kind: "hold" },
  ...overrides,
});
const prices = (overrides: Partial<RepricingExportPrices> = {}): RepricingExportPrices => ({
  marketAmount: "4.00",
  lowAmount: "3.60",
  exportedAt: "2027-01-02T06:00:00.000Z",
  freshUntil: "2027-01-03T06:00:00.000Z",
  ...overrides,
});
const listing = (rules: readonly RepricingRule[], price = "5.00"): RepricingListingEvaluationInput => ({
  listingId: "lst_1",
  sellerAccountId: "acc_1",
  currentPriceAmount: price,
  currentPriceCurrencyCode: "USD",
  currentPriceSourceVersion: 1,
  quantityCap: 1,
  categoryIds: [],
  grading: "raw",
  createdAt: null,
  costBasisAmount: null,
  costBasisCurrencyCode: null,
  rules,
});
const snapshot = (exportPrices: RepricingExportPrices | null): RepricingMarketInputSnapshot => ({
  catalogItemId: "cat_1",
  productId: "cat_1::",
  capturedAt,
  hardAskOutlierPriceRatio: 10,
  marketEstimate: null,
  recentSales: [],
  competingAsks: [],
  demandCurve: null,
  economics: null,
  exportPrices,
});
const evaluate = (
  overrides: Partial<RepricingRuleDirective>,
  exportPrices: RepricingExportPrices | null,
  price?: string,
) =>
  evaluateRepricingListing(
    listing([{ conditions: [], directive: directive(overrides) }], price),
    snapshot(exportPrices),
  );

describe("a price from the seller's TCGplayer export", () => {
  it("follows the market price, moved by the seller's percentage", () => {
    expect(evaluate({ offset: { mode: "percent", percent: -5 } }, prices())).toMatchObject({
      action: "update-price",
      targetPriceAmount: "3.80",
      anchor: {
        source: "tcgplayer-market-price",
        stratum: "tcgplayer-market-price",
        amount: "4.00",
        exportedAt: "2027-01-02T06:00:00.000Z",
      },
      exhaustedAnchors: [],
    });
  });

  it("falls back to the low price when the card has no market price", () => {
    expect(evaluate({}, prices({ marketAmount: null }))).toMatchObject({
      targetPriceAmount: "3.60",
      anchor: { source: "tcgplayer-low-price", amount: "3.60" },
      exhaustedAnchors: [{ source: "tcgplayer-market-price", state: "absent" }],
    });
  });

  it.each([
    ["the export is older than a day", prices({ freshUntil: "2027-01-02T11:59:59.000Z" }), "stale"],
    ["the card is in no export", null, "absent"],
    ["the card has neither price", prices({ marketAmount: null, lowAmount: null }), "absent"],
  ] as const)("keeps the price when %s", (_case, exportPrices, state) => {
    expect(evaluate({}, exportPrices)).toMatchObject({
      action: "hold",
      targetPriceAmount: null,
      skipReason: "terminal-hold",
      exhaustedAnchors: [
        { source: "tcgplayer-market-price", state },
        { source: "tcgplayer-low-price", state },
      ],
    });
  });

  it("never prices a listing in another currency from it", () => {
    const rules = [{ conditions: [], directive: directive({ currencyCode: "CAD" }) }];
    expect(
      evaluateRepricingListing({ ...listing(rules), currentPriceCurrencyCode: "CAD" }, snapshot(prices())),
    ).toMatchObject({
      action: "no-reprice",
      targetPriceAmount: null,
      exhaustedAnchors: [
        { source: "tcgplayer-market-price", state: "currency-mismatch" },
        { source: "tcgplayer-low-price", state: "currency-mismatch" },
      ],
    });
  });

  it("goes below the low price unless the seller's switch stops it there", () => {
    const below = { offset: { mode: "percent" as const, percent: -25 } };
    expect(evaluate(below, prices())).toMatchObject({ targetPriceAmount: "3.00", flags: [] });
    expect(evaluate({ ...below, ...lowFloor }, prices())).toMatchObject({
      targetPriceAmount: "3.60",
      clamps: { tcgplayerLow: true },
      flags: ["tcgplayer-low-binding"],
    });
    // It also holds a price that itself came from the low price.
    expect(evaluate({ ...below, ...lowFloor }, prices({ marketAmount: null }))).toMatchObject({
      targetPriceAmount: "3.60",
      flags: ["tcgplayer-low-binding"],
    });
    // Without a low price, or above it, the switch changes nothing.
    expect(evaluate({ ...below, ...lowFloor }, prices({ lowAmount: null }))).toMatchObject({
      targetPriceAmount: "3.00",
      flags: [],
    });
    expect(evaluate(lowFloor, prices())).toMatchObject({ targetPriceAmount: "4.00", flags: [] });
  });

  it("raises a card to the low price in steps, and never past the seller's ceiling", () => {
    const raised = { ...lowFloor, offset: { mode: "percent" as const, percent: -25 }, maxMovePercent: 20 };
    expect(evaluate(raised, prices(), "1.00")).toMatchObject({
      targetPriceAmount: "1.20",
      flags: ["max-move-binding", "tcgplayer-low-binding"],
    });
    expect(
      evaluate({ ...raised, maxMovePercent: null, ceiling: { mode: "absolute", amount: "3.20" } }, prices()),
    ).toMatchObject({ targetPriceAmount: "3.20", flags: ["ceiling-binding", "tcgplayer-low-binding"] });
  });

  it("keeps the price of a card that is on eBay too, whatever the rule would do", () => {
    const onEbay = { ...snapshot(prices()), keptForEbay: true };
    const held = (overrides: Partial<RepricingRuleDirective>) =>
      evaluateRepricingListing(listing([{ conditions: [], directive: directive(overrides) }]), onEbay);
    for (const overrides of [
      {},
      { terminal: { kind: "pause" as const } },
      { anchorChain: [{ source: "market-estimate" as const }], ...lowFloor },
    ])
      expect(held(overrides)).toMatchObject({
        action: "hold",
        currentPriceAmount: "5.00",
        targetPriceAmount: null,
        skipReason: "listed-on-ebay",
      });
    // A rule that uses no TCGplayer price is not held.
    expect(held({ anchorChain: [{ source: "market-estimate" }] }).skipReason).toBe("terminal-hold");
  });

  it("needs the export for the anchors and the switch, and no Demand Curve for either", () => {
    const rules = (overrides: Partial<RepricingRuleDirective>) => [
      { conditions: [], directive: directive(overrides) },
    ];
    expect(readsExportPrices(rules({}))).toBe(true);
    expect(readsExportPrices(rules({ anchorChain: [{ source: "market-estimate" }], ...lowFloor }))).toBe(true);
    expect(readsExportPrices(rules({ anchorChain: [{ source: "market-estimate" }] }))).toBe(false);
    expect(readsDemandCurve(rules(lowFloor))).toBe(false);
  });
});

describe("where a limited price would end", () => {
  const round = (price: string, rule = directive({ maxMovePercent: 20 })): RepricingRoundInputs => ({
    listings: [
      {
        listingId: "lst_1",
        sellerAccountId: "acc_1",
        inventoryItemId: null,
        catalogItemId: "cat_1",
        productId: "cat_1::",
        priceAmount: price,
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingVersion: 1,
        listingStatus: "draft",
        pauseReason: null,
        categoryIds: [],
        grading: "raw",
        createdAt: null,
        costBasisAmount: null,
        costBasisCurrencyCode: null,
        policyId: "rpp_1",
        policyRevision: "1",
        rules: [{ conditions: [], directive: rule }],
        maxChangesPerDay: 250,
        economics: null,
      } satisfies RepricingRoundListing,
    ],
    competingAsks: [],
    marketEstimate: null,
    recentSales: [],
    demandCurve: null,
    exportPrices: new Map([["lst_1", prices()]]),
  });
  const settled = (inputs: RepricingRoundInputs) => {
    const evaluations = planRepricingRound(inputs, capturedAt, REPRICING_ENGINE_LAUNCH_POLICY_VALUE);
    return {
      first: evaluations[0]!.targetPriceAmount,
      last: planSettledPrices(inputs, evaluations, capturedAt, REPRICING_ENGINE_LAUNCH_POLICY_VALUE).get("lst_1"),
    };
  };

  it("is given only for a price its movement limit held back", () => {
    expect(settled(round("10.00"))).toEqual({ first: "8.00", last: "4.00" });
    expect(settled(round("4.50"))).toEqual({ first: "4.00", last: undefined });
  });

  it("keeps the seller's floor", () => {
    const floor = { mode: "absolute" as const, amount: "6.00" };
    expect(settled(round("10.00", directive({ maxMovePercent: 20, floor })))).toEqual({ first: "8.00", last: "6.00" });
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
  const row = (skuId: string, marketAmount: string | null) => ({
    skuId,
    marketAmount,
    lowAmount: "1.00",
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
    );
    expect([...found]).toEqual([
      [
        "lst_1",
        {
          marketAmount: "2.00",
          lowAmount: "1.00",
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
    expect((await readSellerExportPrices(readers(two, disagree), [own])).size).toBe(0);
    const agree = { acc_1: [row("1", "2.00"), row("2", "2.00")] };
    expect((await readSellerExportPrices(readers(two, agree), [own])).get("lst_1")?.marketAmount).toBe("2.00");
  });
});
