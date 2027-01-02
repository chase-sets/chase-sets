import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashRepricingDryRunBody, validateRepricingDryRunBody } from "../../repricing-engine/api/dry-run";
import {
  compilePresetBody,
  recognizeAuthoringIntent,
  repricingPresetKnobs,
  repricingPresetOrder,
} from "../domain/authoring-intent";

/** What only the preset for TCGplayer sales says: the parity app's own settings. */
const tcgplayerSales = {
  anchorChain: [
    { source: "curve-objective", goalId: "profit-per-day", goalVersion: 1, parameters: {} },
    { source: "curve-objective", goalId: "fixed-percentile", goalVersion: 1, parameters: { percentile: 65 } },
  ],
  guardrails: [
    { kind: "hopeless-forecast-hold" },
    { kind: "tcgplayer-evidence-floor", percentOfMarket: 94.117647, centsLess: 10 },
  ],
  saleCosts: { percent: 15, amountPerCard: "0.00" },
};

describe("preset round trips", () => {
  it("pins all semantic preset body bytes, normalized bytes and dry-run hashes", () => {
    const fingerprints = repricingPresetOrder.map((preset) => {
      const body = compilePresetBody({
        preset,
        name: "Synthetic",
        currencyCode: "CAD",
        floor: { mode: "absolute", amount: "4.00" },
        scope: { kind: "all-listings" },
        knob: repricingPresetKnobs[preset].defaultValue,
      });
      const validated = validateRepricingDryRunBody(body, "acc_synthetic");
      const { authoringIntent, ...compiledBody } = body;
      const { authoringIntent: validatedIntent, ...validatedBody } = validated;
      expect(authoringIntent).toBeDefined();
      expect(validatedIntent).toEqual(authoringIntent);
      if (preset !== "tcgplayer-sales")
        for (const rule of validated.rules) expect(rule.directive).not.toHaveProperty("guardrails");
      expect(recognizeAuthoringIntent(body)?.source).toMatchObject({ kind: "preset", preset });
      return {
        preset,
        bytes: createHash("sha256").update(JSON.stringify(compiledBody)).digest("hex"),
        normalized: createHash("sha256").update(JSON.stringify(validatedBody)).digest("hex"),
        hash: hashRepricingDryRunBody(validated),
      };
    });
    expect(fingerprints).toMatchInlineSnapshot(`
      [
        {
          "bytes": "6bd9f24fa5b2204162b3302d8b19bf1ee97215d071ad97c230a6dde9d3c47643",
          "hash": "bdcdf399f36e44aa382f9be01bac9c23f1175833e8b86998453b44321c024e51",
          "normalized": "14804056c038289412cae67155ea33f1d5a894a81e3205419ad00f8f8ab2cb3c",
          "preset": "track-market",
        },
        {
          "bytes": "3faf9d688c13b033ba1daa26f4c1c5ed60bdfe804c308aedce83b4a1a42ac6b6",
          "hash": "a94d19ec26efb96f10f6e6d4f97f5253431d85e9ea30d2a791b5f4d618e73b0f",
          "normalized": "e0810c571d1ec4c7f4624437baae5caf1fb16f09c2464dffd66a4d1ee7068916",
          "preset": "tcgplayer-sales",
        },
        {
          "bytes": "e41308a09715d1fc86367a42deff896ad23402abfd4f7f81840064ccb0bd6b16",
          "hash": "18bf479ab780e729f7400610f8360c1c44a8aea486faff0bea87f3e950b96a5e",
          "normalized": "981909b8a007411331976d91d8d6d51162ea1c7943b6a01da4518e3c972e50cc",
          "preset": "beat-lowest",
        },
        {
          "bytes": "95dbff843244c92f443bfabdb70f5d049baf0f2fbb90a1b29b342a91d85c1032",
          "hash": "79a2c5f7ee44872e299d798a4a540c670aefc29460e0db352b975473edd48e0f",
          "normalized": "de8072e09aaa3df67994ca803ae01d2cab8721aba71bf76506b0af3b36529541",
          "preset": "premium",
        },
        {
          "bytes": "7416bca259b822db68af445865d581973056421e0e20bfa4aefc6f210683f842",
          "hash": "ad4a19add565bf4ca419bbb8a31e48ead1b4556f6a910701d67d6ac15088c60b",
          "normalized": "e61e98dc3f1826e63ef212c0f4ab73087f0129705b9d441fa26d8ef128f4ed6f",
          "preset": "slow-stock",
        },
      ]
    `);
  });
  it.each(repricingPresetOrder)("compiles %s with the complete approved defaults and opens losslessly", (preset) => {
    const floor = { mode: "cost-basis-plus-margin" as const, marginPercent: 10, absoluteFallbackAmount: "4.00" };
    const body = compilePresetBody({
      preset,
      name: "Synthetic",
      currencyCode: "CAD",
      floor,
      knob: repricingPresetKnobs[preset].defaultValue,
      scope: { kind: "all-listings" },
    });
    expect(validateRepricingDryRunBody(body, "acc_synthetic")).toEqual({
      authoringIntent: body.authoringIntent,
      scope: body.scope,
      excludedListingIds: [],
      rules: body.rules,
      maxChangesPerDay: 250,
    });
    const expected = {
      "track-market": {
        sources: ["market-estimate", "lowest-competing-ask", "last-sold"],
        offset: 0,
        tolerance: 2,
        maxMove: 20,
      },
      "tcgplayer-sales": {
        sources: ["curve-objective", "curve-objective"],
        offset: 0,
        tolerance: 2,
        maxMove: 20,
        own: tcgplayerSales,
      },
      "beat-lowest": { sources: ["lowest-competing-ask", "market-estimate"], offset: -2, tolerance: 1, maxMove: 20 },
      premium: { sources: ["comp-percentile", "market-estimate"], offset: 5, tolerance: 3, maxMove: 15 },
      "slow-stock": {
        sources: ["market-estimate", "lowest-competing-ask", "last-sold"],
        offset: -10,
        tolerance: 2,
        maxMove: 25,
      },
    }[preset];
    expect(body.rules[0]!.directive).toEqual({
      currencyCode: "CAD",
      anchorChain: expected.sources.map((source) =>
        source === "comp-percentile" ? { source, percentile: 75 } : { source },
      ),
      offset: { mode: "percent", percent: expected.offset },
      floor,
      ceiling: null,
      tolerance: { mode: "percent", percent: expected.tolerance },
      rounding: { mode: "none" },
      maxMovePercent: expected.maxMove,
      terminal: { kind: "hold" },
      ...("own" in expected ? expected.own : {}),
    });
    if (preset === "slow-stock") {
      expect(body.rules).toHaveLength(2);
      expect(body.rules[0]!.conditions).toEqual([{ type: "listing-age-at-least", days: 45 }]);
      expect(body.rules[1]).toEqual({
        conditions: [],
        directive: {
          ...body.rules[0]!.directive,
          offset: { mode: "percent", percent: 0 },
          tolerance: { mode: "percent", percent: 5 },
          maxMovePercent: 10,
        },
      });
    } else expect(body.rules).toEqual([{ conditions: [], directive: body.rules[0]!.directive }]);
    // Once a seller edits what the preset compiled, the rules are theirs and no longer the preset.
    expect(recognizeAuthoringIntent({ ...body, maxChangesPerDay: 17 })).toBeNull();
  });
  it("counts the seller's own cost of a sale, and opens with it again", () => {
    const controls = {
      preset: "tcgplayer-sales" as const,
      name: "Sales",
      currencyCode: "USD",
      floor: { mode: "absolute" as const, amount: "0.25" },
      knob: 12,
      scope: { kind: "all-listings" as const },
    };
    const body = validateRepricingDryRunBody(compilePresetBody({ ...controls, costPerCard: "0.30" }), "acc_synthetic");
    expect(body.rules[0]!.directive.saleCosts).toEqual({ percent: 12, amountPerCard: "0.30" });
    expect(recognizeAuthoringIntent(body)?.source).toMatchObject({ knob: 12, costPerCard: "0.30" });
    // Without an amount it names none, and another amount is no longer what the rules say.
    const plain = compilePresetBody(controls);
    expect(plain.rules[0]!.directive.saleCosts).toEqual({ percent: 12, amountPerCard: "0.00" });
    expect(plain.authoringIntent.source).not.toHaveProperty("costPerCard");
    for (const costPerCard of ["0.31", "5.01", "much"]) {
      const source = { ...body.authoringIntent!.source, costPerCard } as typeof plain.authoringIntent.source;
      expect(recognizeAuthoringIntent({ ...body, authoringIntent: { ...body.authoringIntent!, source } })).toBeNull();
    }
    // No other preset takes an amount.
    const other = compilePresetBody({ ...controls, preset: "track-market", costPerCard: "0.30" });
    expect(other.rules[0]!.directive).not.toHaveProperty("saleCosts");
    expect(other.authoringIntent.source).not.toHaveProperty("costPerCard");
  });
  it.each([
    ["a share above half the price", { percent: 51, amountPerCard: "0.00" }],
    ["an amount that isn't money", { percent: 15, amountPerCard: "-0.10" }],
  ])("refuses %s as the cost of a sale", (_case, saleCosts) => {
    const body = compilePresetBody({
      preset: "tcgplayer-sales",
      name: "Sales",
      currencyCode: "USD",
      floor: { mode: "absolute", amount: "0.25" },
      knob: 15,
      scope: { kind: "all-listings" },
    });
    const rules = [{ conditions: [], directive: { ...body.rules[0]!.directive, saleCosts } }];
    expect(() => validateRepricingDryRunBody({ ...body, rules }, "acc_synthetic")).toThrow(/Sale cost/);
  });
  it("preserves currency, explicit floors, and the selected scope without supplying amounts", () => {
    const body = compilePresetBody({
      preset: "slow-stock",
      name: "Seller",
      currencyCode: "",
      floor: { mode: "absolute", amount: "" },
      knob: 30,
      ageDays: 180,
      scope: { kind: "listing-set", listingIds: ["lst_a"] },
    });
    expect(
      body.rules.every(
        (rule) =>
          rule.directive.currencyCode === "" &&
          rule.directive.floor.mode === "absolute" &&
          rule.directive.floor.amount === "",
      ),
    ).toBe(true);
    expect(body.rules[0]!.conditions).toEqual([{ type: "listing-age-at-least", days: 180 }]);
  });
});
