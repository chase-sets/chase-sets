import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EconomicsServices } from "../../economics/api/services";
import { TermsNotRecordedError } from "../../economics/domain/recorded-terms";
import type { RepricingRule, RepricingRuleDirective } from "../../repricing-policies/domain/domain";
import { DEMAND_CURVE_LAUNCH_POLICY_VALUE } from "../../market-estimates/domain/demand-curve-policy";
import { MARKET_ESTIMATE_LAUNCH_POLICY_VALUE } from "../../market-estimates/domain/estimate-policy";
import { MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE } from "../../market-trades/domain/stat-hygiene-policy";
import { PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE } from "../../price-signals/domain/provider-observation-policy";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE } from "../domain/policy";
import { economicsNeverResolved } from "../tests/round-capture-fixture";
import { dryRunBody } from "../tests/dry-run-fixture";
import { createOpeningPriceServices, type OpeningPriceServices, type UnlistedStock } from "./opening-prices";

const day = 24 * 60 * 60 * 1_000;
const directive = dryRunBody.rules[0]!.directive;
const sellerMarketPolicies = {
  demandCurve: DEMAND_CURVE_LAUNCH_POLICY_VALUE,
  marketEstimate: MARKET_ESTIMATE_LAUNCH_POLICY_VALUE,
  statHygiene: MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE,
  providerObservation: PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE,
};

function rule(overrides: Partial<RepricingRuleDirective> = {}): RepricingRule {
  return { conditions: [], directive: { ...directive, terminal: { kind: "hold" }, ...overrides } };
}

function stock(catalogItemId: string, overrides: Partial<UnlistedStock> = {}): UnlistedStock {
  return {
    listingId: `lst_${catalogItemId}`,
    inventoryItemId: `inv_${catalogItemId}`,
    catalogItemId,
    productId: `${catalogItemId}::`,
    grading: "raw",
    quantity: 1,
    ...overrides,
  };
}

/** Answers each read by the table it names; anything it does not know has no rows. */
function services(
  input: Readonly<{
    policies?: readonly Readonly<{ id: string; categoryIds?: readonly string[]; rules: readonly RepricingRule[] }>[];
    estimates?: Readonly<Record<string, string>>;
    freshForMs?: number;
    costs?: Readonly<Record<string, string>>;
    categories?: Readonly<Record<string, readonly string[]>>;
    resolveEconomics?: EconomicsServices["resolveFromRecordedTerms"];
  }>,
) {
  const statements: string[] = [];
  const db: PgQueryable = {
    query: async <Row>(sql: string) => {
      statements.push(sql);
      const rows = sql.includes("FROM pricing_repricing_policies AS policy")
        ? (input.policies ?? []).map((policy) => ({
            policy_id: policy.id,
            scope_kind: policy.categoryIds ? "catalog-filter" : "all-listings",
            scope_category_ids: policy.categoryIds ?? null,
            policy_revision: "1",
            rules: policy.rules,
            max_changes_per_day: 3,
          }))
        : sql.includes("FROM pricing_catalog_item_inputs AS catalog_item")
          ? Object.entries(input.categories ?? {}).map(([catalog_item_id, category_ids]) => ({
              catalog_item_id,
              category_ids,
            }))
          : sql.includes("FROM pricing_inventory_item_inputs AS inventory")
            ? Object.entries(input.costs ?? {}).map(([item_id, amount]) => ({ item_id, amount, currency_code: "USD" }))
            : sql.includes("pricing_market_price_estimates")
              ? Object.entries(input.estimates ?? {}).map(([item, amount]) => ({
                  catalog_catalog_item_id: item,
                  product_id: `${item}::`,
                  amount,
                  currency_code: "USD",
                  fresh_until: new Date(Date.now() + (input.freshForMs ?? day)).toISOString(),
                }))
              : [];
      return { rows: rows as Row[] };
    },
  };
  const opening = createOpeningPriceServices({
    db,
    economics: input.resolveEconomics ? { resolveFromRecordedTerms: input.resolveEconomics } : economicsNeverResolved,
    resolvePolicy: async () => REPRICING_ENGINE_LAUNCH_POLICY_VALUE,
    resolveSellerMarketPolicies: async () => sellerMarketPolicies,
  });
  const priceUnlistedStock = async (asked: Parameters<OpeningPriceServices["priceUnlistedStock"]>[0]) => {
    const prices = await opening.priceUnlistedStock(asked);
    if ("waitsFor" in prices) throw new Error(`The prices wait for ${prices.waitsFor}.`);
    return prices;
  };
  return { priceUnlistedStock, opening, statements };
}

/** A rule that is weighed against what the seller is charged. */
const needsFees = rule({
  guardrails: [
    {
      kind: "shipping-threshold-snap",
      thresholdsCents: "founder-usd",
      netCostCents: [0, 0, 0, 0],
      minimumSamples: 20,
      rangeBps: 500,
    },
  ],
});

describe("opening prices for unlisted stock", () => {
  it("applies the most specific policy that covers each item, in the order asked", async () => {
    const { priceUnlistedStock } = services({
      policies: [
        { id: "rpp_foils", categoryIds: ["foils"], rules: [rule({ offset: { mode: "percent", percent: 10 } })] },
        { id: "rpp_all", rules: [rule({ offset: { mode: "absolute", amount: "-0.25" } })] },
      ],
      categories: { foil: ["foils"], plain: ["commons"] },
      estimates: { foil: "20.00", plain: "2.00" },
    });
    expect(await priceUnlistedStock({ sellerAccountId: "acc_1", items: [stock("plain"), stock("foil")] })).toEqual([
      { listingId: "lst_plain", amount: "1.75", currencyCode: "USD", basis: "rules" },
      { listingId: "lst_foil", amount: "22.00", currencyCode: "USD", basis: "rules" },
    ]);
  });

  it("keeps the seller's floor above cost and is not held back by a move limit", async () => {
    const { priceUnlistedStock } = services({
      policies: [
        {
          id: "rpp_all",
          rules: [
            rule({
              floor: { mode: "cost-basis-plus-margin", marginPercent: 25, absoluteFallbackAmount: "1.00" },
              maxMovePercent: 5,
            }),
          ],
        },
      ],
      costs: { inv_bought_high: "12.00" },
      estimates: { bought_high: "10.00", valuable: "900.00" },
    });
    const prices = await priceUnlistedStock({
      sellerAccountId: "acc_1",
      items: [stock("bought_high"), stock("valuable")],
    });
    expect(prices.map((price) => price.amount)).toEqual(["15.00", "900.00"]);
  });

  it("prices every item when one floor asks for more than double its cost", async () => {
    const { priceUnlistedStock } = services({
      policies: [
        {
          id: "rpp_all",
          rules: [
            rule({ floor: { mode: "cost-basis-plus-margin", marginPercent: 150, absoluteFallbackAmount: "1.00" } }),
          ],
        },
      ],
      costs: { inv_cheap: "2.00" },
      estimates: { cheap: "3.00", other: "9.00" },
    });
    const prices = await priceUnlistedStock({ sellerAccountId: "acc_1", items: [stock("cheap"), stock("other")] });
    expect(prices.map((price) => price.amount)).toEqual(["5.00", "9.00"]);
  });

  it("keeps to the seller's rules while a halt stops their price changes", async () => {
    const { priceUnlistedStock, statements } = services({
      policies: [{ id: "rpp_all", rules: [rule({ floor: { mode: "absolute", amount: "8.00" } })] }],
      estimates: { plain: "2.00" },
    });
    expect(await priceUnlistedStock({ sellerAccountId: "acc_1", items: [stock("plain")] })).toMatchObject([
      { amount: "8.00", basis: "rules" },
    ]);
    expect(statements.find((sql) => sql.includes("FROM pricing_repricing_policies AS policy"))).not.toContain("halt");
  });

  it("does not open a wrapped card at a raw or default price even if stock says raw", async () => {
    const item = stock("promo", { productId: "promo::dim_seed_form:chc_seed_form_wrapped|dim_seed_condition:-" });
    const setPrice = rule({ anchorChain: [], terminal: { kind: "fallback-price", amount: "12.00" } });
    const opening = (grading: "raw" | "sealed-wrapper") =>
      services({
        policies: [
          { id: "rpp_all", rules: [{ ...setPrice, conditions: [{ type: "item-grading", grading }] }, setPrice] },
        ],
      }).priceUnlistedStock({ sellerAccountId: "acc_1", items: [item] });
    expect(await opening("raw")).toMatchObject([{ amount: null, reason: "rules-set-no-price" }]);
    expect(await opening("sealed-wrapper")).toMatchObject([{ amount: "12.00", basis: "rules" }]);
  });

  it("says why there is no price instead of guessing one", async () => {
    const holding = services({ policies: [{ id: "rpp_all", rules: [rule()] }] });
    expect(await holding.priceUnlistedStock({ sellerAccountId: "acc_1", items: [stock("unknown")] })).toEqual([
      { listingId: "lst_unknown", amount: null, currencyCode: "USD", reason: "rules-set-no-price" },
    ]);
    const stale = services({ estimates: { old: "5.00" }, freshForMs: -day });
    expect(await stale.priceUnlistedStock({ sellerAccountId: "acc_1", items: [stock("old")] })).toEqual([
      { listingId: "lst_old", amount: null, currencyCode: null, reason: "no-market-price" },
    ]);
  });

  it("prices nothing while one item's rule needs fees that are not recorded, and says what it waits for", async () => {
    const policies = [
      { id: "rpp_foils", categoryIds: ["foils"], rules: [needsFees] },
      { id: "rpp_all", rules: [rule()] },
    ];
    const resolveEconomics = async () => {
      throw new TermsNotRecordedError("account-terms");
    };
    const both = services({
      policies,
      categories: { foil: ["foils"], plain: ["commons"] },
      estimates: { foil: "20.00", plain: "2.00" },
      resolveEconomics,
    });
    expect(
      await both.opening.priceUnlistedStock({ sellerAccountId: "acc_1", items: [stock("plain"), stock("foil")] }),
    ).toEqual({ waitsFor: "account-terms" });
    // The same seller's stock that no such rule covers does not wait.
    const plain = services({
      policies,
      categories: { plain: ["commons"] },
      estimates: { plain: "2.00" },
      resolveEconomics,
    });
    expect(await plain.opening.priceUnlistedStock({ sellerAccountId: "acc_1", items: [stock("plain")] })).toMatchObject(
      [{ amount: "2.00", basis: "rules" }],
    );
  });

  it("fails on any other Economics failure instead of waiting", async () => {
    const outage = new Error("connection lost");
    const { opening } = services({
      policies: [{ id: "rpp_all", rules: [needsFees] }],
      estimates: { plain: "2.00" },
      resolveEconomics: async () => {
        throw outage;
      },
    });
    await expect(
      opening.priceUnlistedStock({ sellerAccountId: "acc_1", items: [stock("plain")] }),
    ).rejects.toMatchObject({ name: "RepricingEconomicsResolveError", cause: outage });
  });

  it("starts from the market price when no policy covers the item", async () => {
    const { priceUnlistedStock } = services({ estimates: { plain: "2.5" } });
    expect(await priceUnlistedStock({ sellerAccountId: "acc_1", items: [stock("plain")] })).toEqual([
      { listingId: "lst_plain", amount: "2.50", currencyCode: "USD", basis: "market" },
    ]);
  });

  it("prices two copies of one product, reads nothing for none, and never writes", async () => {
    const { priceUnlistedStock, statements } = services({ estimates: { plain: "2.00" } });
    expect(await priceUnlistedStock({ sellerAccountId: "acc_1", items: [] })).toEqual([]);
    expect(statements).toEqual([]);
    const prices = await priceUnlistedStock({
      sellerAccountId: "acc_1",
      items: [stock("plain"), stock("plain", { listingId: "lst_second", inventoryItemId: "inv_second" })],
    });
    expect(prices.map((price) => [price.listingId, price.amount])).toEqual([
      ["lst_plain", "2.00"],
      ["lst_second", "2.00"],
    ]);
    expect(statements.filter((sql) => /\b(INSERT|UPDATE|DELETE)\b/.test(sql))).toEqual([]);
  });
});
