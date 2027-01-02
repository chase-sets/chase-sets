import { drawFrom } from "../../../tests/seeded-draw";
import type { DemandCurvePoint, DemandCurveWithPoints } from "../../market-estimates/read-model/demand-curve-queries";
import type {
  RepricingAnchor,
  RepricingGuardrail,
  RepricingRule,
  RepricingRuleCondition,
  RepricingRuleDirective,
} from "../../repricing-policies/domain/domain";
import type { ShippingBaskets } from "../../repricing-policies/domain/guardrails/shipping-threshold-snap";
import {
  resolvedGoalEconomics,
  unavailableGoalEconomics,
} from "../../repricing-policies/tests/fixtures/goal-economics";
import type { RepricingExportPrices, RepricingFloorEvidence } from "../domain/evaluate";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE, type RepricingEnginePolicyValue } from "../domain/policy";
import type { RepricingRoundInputs, RepricingRoundListing } from "../read-model/queries";

/** A round as JSON carries it, with what each listing alone reads by listing id. */
export type GeneratedRound = Readonly<{
  round: Omit<RepricingRoundInputs, "sellerMarketCurves" | "floorEvidence" | "exportPrices" | "keptForEbay"> &
    Readonly<{
      sellerMarketCurves: Readonly<Record<string, DemandCurveWithPoints>>;
      /** Absent as in a round none of whose rules uses them. */
      floorEvidence?: Readonly<Record<string, RepricingFloorEvidence>>;
      exportPrices?: Readonly<Record<string, RepricingExportPrices>>;
      keptForEbay?: readonly string[];
    }>;
  capturedAt: string;
  policy: RepricingEnginePolicyValue;
}>;

const DAY = 86_400_000;
const LARGEST_CENTS = 999_999_999_999;
const categories = ["cat_a", "cat_b", "cat_c"];
/** Who trades a product: the sellers of its rounds, and others. */
const traders = ["acc_a", "acc_b", "acc_c", "acc_d", "acc_e", "acc_f", "acc_g"];
/** Ids whose order by UTF-16 code unit differs from their order by code point, or by letter. */
const idPrefixes = ["lst_", "lst_", "lst_", "LST_", "lst-", "lst_\u{1f0a1}", "lst_\uff21"];

/** Text whose JSON escapes some characters and keeps others. */
const awkwardText = '"no" \\ evidence\t\n\u0001\u007f\u2028 caf\u00e9 \u{1f0a1}/';

/** Inputs no policy or projection should hold, which a round refuses or passes over. */
const defects = [
  "ask-amount",
  "band",
  "ceiling",
  "estimate-percent",
  "floor-amount",
  "goal-parameters",
  "guardrail-kind",
  "increment",
  "listing-price",
  "margin",
  "net-costs",
  "overflow",
  "repeated-listing",
  "rules",
  "sale-amount",
] as const;

const money = (cents: number): string => (Math.min(LARGEST_CENTS, Math.max(0, Math.round(cents))) / 100).toFixed(2);
const clamp = (value: number, minimum: number, maximum: number) => Math.min(maximum, Math.max(minimum, value));

/**
 * A round drawn from a seed: most of it as Pricing stores it, with each kind of
 * missing, stale, foreign and invalid input at a rate that leaves most listings
 * priced. It is captured at `at`, or at a time of its own.
 */
export function generateRound(seed: number, at?: number): GeneratedRound {
  const { chance, between, int, spread, pick, many, shuffled, decimal } = drawFrom(seed);
  const defect = chance(0.12) ? pick(defects) : null;
  const drawn = Date.UTC(2026, int(0, 11), int(1, 28), int(0, 23), int(0, 59), int(0, 59), int(0, 999));
  const now = at ?? drawn;
  const threshold = pick([500, 5_000, 25_000]);
  // Half of the rounds price a product just above a shipping threshold.
  const core = chance(0.5)
    ? threshold * between(0.98, 1.15)
    : chance(0.03) || defect === "overflow"
      ? spread(1e9, 9e11)
      : spread(30, 200_000);

  /** A time as JavaScript or PostgreSQL writes it. */
  const stamp = (ms: number): string => {
    const iso = new Date(ms).toISOString();
    return chance(0.5) ? iso : `${iso.slice(0, 10)} ${iso.slice(11, 23)}${pick(["", "4", "999"])}+00`;
  };
  const fresh = (): string =>
    chance(0.92) ? stamp(now + between(0, 3) * DAY) : pick([stamp(now), stamp(now - DAY), "", "infinity"]);
  /** An amount as a seller types it. */
  const authored = (cents: number): string => {
    const amount = money(cents);
    return chance(0.85)
      ? amount
      : pick([` ${amount} `, `0${amount}`, money(cents).slice(0, -1), money(cents).slice(0, -3)]);
  };

  const curve = (): DemandCurveWithPoints => {
    const observed = chance(0.8);
    const hopeless = chance(0.12);
    const priceless = chance(0.015);
    let percentile = 0;
    let cents = core * between(0.3, 0.95);
    let interval = spread(0.05, 60);
    let sellers = 0;
    const steps = many(chance(0.02) ? 0 : int(1, 20), (): DemandCurvePoint => {
      percentile += observed || chance(0.8) ? 5 : 0;
      cents *= chance(0.1) ? 1 : between(1, 1.18);
      interval *= between(1, 1.7);
      sellers += int(0, 2);
      const share = 1 / (sellers + 1);
      const days = (Math.LN2 * interval) / share;
      const point: DemandCurvePoint = {
        percentile,
        priceAmount: priceless ? "0.00" : money(cents),
        buyerArrivalIntervalDays: interval,
        competingSellerCount: sellers,
        storeWinShare: share,
        medianSellDays: days,
        qualifyingSaleCount: int(0, 14),
        historyCapped: chance(0.1),
        hopeless: hopeless || days > 365,
        supplyStatus: "observed",
        salesCoverage: pick(["complete", "truncated"]),
      };
      if (observed) return point;
      return {
        ...point,
        priceAmount: chance(0.05) ? "0.00" : money(cents * between(0.8, 1.2)),
        buyerArrivalIntervalDays: chance(0.7) ? interval : pick([null, 0]),
        storeWinShare: chance(0.7) ? share : pick([null, 0]),
        medianSellDays: pick([days, null, 0, spread(0.1, 500)]),
        supplyStatus: chance(0.6) ? "observed" : pick(["truncated", "unavailable", "disabled"]),
      };
    });
    // Curves without one feature, or without any sell time.
    const without = observed ? null : pick([null, null, "interval", "share", "both", "supply"]);
    const points = steps.map((point) => ({
      ...point,
      ...(without === "interval" || without === "both" ? { buyerArrivalIntervalDays: null } : {}),
      ...(without === "share" || without === "both" ? { storeWinShare: null } : {}),
      ...(without === "supply" ? { supplyStatus: "truncated" as const } : {}),
    }));
    return {
      catalogItemId: "cat_generated",
      productId: "cat_generated::",
      version: int(1, 90),
      currencyCode: chance(0.95) ? "USD" : pick(["usd", null, "EUR", ""]),
      freshUntil: chance(0.03) ? null : fresh(),
      points: observed ? points : shuffled(points),
    } as unknown as DemandCurveWithPoints;
  };

  const economics = (): RepricingRoundListing["economics"] => {
    if (chance(0.07))
      return pick([
        null,
        { availability: "unavailable" as const, reason: "inventory-item-missing" as const },
        unavailableGoalEconomics(),
      ]);
    const cap = () => (chance(0.7) ? null : money(spread(2, core)));
    return resolvedGoalEconomics(
      {
        platformFeeRelativeBps: int(0, 2_500),
        platformFeeFixedPerUnitAmount: money(int(0, 90)),
        platformFeeCapPerUnitAmount: cap(),
        sellerHandlingRelativeBps: int(0, 900),
        sellerHandlingFixedPerUnitAmount: money(chance(0.1) ? core * between(0.7, 2) : int(0, 200)),
        sellerHandlingCapPerUnitAmount: cap(),
      },
      chance(0.1) ? 0 : spread(0.0001, 0.08),
      chance(0.97) ? pick(["usd", "USD"]) : "eur",
    );
  };

  const baskets = (sellerAccountId: string): ShippingBaskets | null => {
    if (chance(0.05)) return null;
    const samples = () =>
      many(int(1, 8), () => ({
        unitCents: Math.max(1, Math.round(threshold * between(0.35, 2.3))),
        remainingCents: chance(0.4) ? 0 : Math.round(spread(20, threshold * 6)),
        units: int(1, 25),
      }));
    const step = int(-500, 500);
    const observations = many(int(0, 95), () => {
      const subtotal = Math.max(1, Math.round(threshold * between(0.3, 1.8)));
      return { subtotal, netCents: int(-120, 260) + (subtotal < threshold ? 0 : step) };
    });
    return {
      sellerAccountId: chance(0.97) ? sellerAccountId : "acc_other",
      currencyCode: chance(0.98) ? "USD" : "EUR",
      version: `sha256:${int(1, 1e9)}`,
      samples: samples(),
      ...(chance(0.8) ? { observations, observedSamples: samples() } : {}),
    };
  };

  const recentSales = (): RepricingRoundInputs["recentSales"] => {
    let soldAt = now;
    return many(pick([0, int(1, 4), int(3, 8), int(8, 30)]), () => {
      soldAt -= chance(0.1) ? 0 : between(0, 4) * DAY;
      const [sellerAccountId, buyerAccountId] = shuffled(traders);
      return {
        amount: defect === "sale-amount" ? "-1.00" : money(core * between(0.7, 1.4)),
        currencyCode: chance(0.93) ? "USD" : pick([null, "EUR"]),
        soldAt: new Date(soldAt).toISOString(),
        sellerAccountId: sellerAccountId!,
        buyerAccountId: buyerAccountId!,
      };
    });
  };

  const goalAnchor = (): RepricingAnchor => {
    const [goalId, parameters] = pick<() => readonly [string, Record<string, number>]>([
      () => ["fixed-percentile", chance(0.1) ? {} : { percentile: clamp(decimal(between(1, 99)), 1, 99) }],
      () => ["target-horizon", chance(0.1) ? {} : { horizonDays: clamp(decimal(spread(1, 365)), 1, 365) }],
      () => ["hold-value", {}],
      () => [
        "cash-target",
        {
          ...(chance(0.05) ? {} : { amount: Math.max(0.01, decimal((core * between(0.02, 5)) / 100)) }),
          ...(chance(0.1) ? {} : { days: clamp(decimal(spread(1, 365)), 1, 365) }),
        },
      ],
      () => ["profit-per-day", {}],
    ])();
    return {
      source: "curve-objective",
      goalId: chance(0.99) ? goalId : "best-cycle",
      goalVersion: chance(0.98) ? 1 : 2,
      parameters: defect === "goal-parameters" ? { ...parameters, percentile: 500, zeal: 1, ardor: 2 } : parameters,
    };
  };
  const anchor = (): RepricingAnchor =>
    chance(0.5)
      ? goalAnchor()
      : pick<() => RepricingAnchor>([
          () => ({ source: "market-estimate" }),
          () => ({ source: "lowest-competing-ask", ...(chance(0.5) ? {} : { strata: "hard" as const }) }),
          () =>
            defect === "band"
              ? ({ source: "lowest-competing-ask", strata: "any" } as unknown as RepricingAnchor)
              : {
                  source: "lowest-competing-ask",
                  strata: "any",
                  band: { ground: "market-estimate", minPercentOfGround: clamp(decimal(between(50, 100)), 50, 100) },
                },
          () => ({ source: "comp-percentile", percentile: clamp(decimal(between(1, 99)), 1, 99) }),
          () => ({ source: "last-sold" }),
        ])();

  const shippingGuardrail = (): RepricingGuardrail => {
    const settings = {
      kind: "shipping-threshold-snap" as const,
      ...(chance(0.6) ? {} : { enabled: chance(0.8) }),
      minimumSamples: int(20, 45),
      rangeBps: chance(0.8) ? int(400, 2_500) : int(0, 10_000),
    };
    if (chance(0.35))
      return { ...settings, costSource: "orders", thresholdsCents: [chance(0.8) ? threshold : 750], netCostCents: [] };
    const thresholds = [threshold, threshold * 2 + 1, threshold * 9].slice(0, int(1, 3));
    const count = defect === "net-costs" ? 1 : (chance(0.5) ? 3 : thresholds.length) + 1;
    return {
      ...settings,
      thresholdsCents: count === 4 ? (thresholds.length === 3 ? thresholds : "founder-usd") : thresholds,
      netCostCents: many(count, () => int(-300, 700)),
    };
  };
  const guardrails = (): readonly RepricingGuardrail[] =>
    shuffled<RepricingGuardrail>([
      {
        kind: "market-evidence-floor",
        ...(defect === "estimate-percent" ? {} : { percentOfEstimate: clamp(decimal(between(50, 100)), 50, 100) }),
      } as RepricingGuardrail,
      { kind: "hopeless-forecast-hold" },
      {
        kind: "tcgplayer-evidence-floor",
        percentOfMarket: chance(0.5) ? 94.117647 : clamp(decimal(between(50, 100)), 50, 100),
        centsLess: chance(0.5) ? 10 : int(0, 1_000),
      },
      shippingGuardrail(),
      ...(defect === "guardrail-kind" ? [{ kind: "retired-guardrail" } as unknown as RepricingGuardrail] : []),
    ]).slice(0, int(0, 4));

  const directive = (): RepricingRuleDirective => ({
    currencyCode: chance(0.985) ? "USD" : pick([" usd ", null, "EUR"]),
    anchorChain: many(int(1, 5), anchor),
    ...(chance(0.25) ? {} : { guardrails: guardrails() }),
    offset: chance(0.6)
      ? {
          mode: "percent",
          percent: decimal(defect === "overflow" ? 1_000 : chance(0.9) ? between(-15, 15) : between(-1_000, 1_000)),
        }
      : { mode: "absolute", amount: `${chance(0.5) ? "-" : ""}${authored(core * between(0, 0.1))}`.replace("- ", "-") },
    ...(chance(0.7)
      ? {}
      : {
          saleCosts: {
            percent: clamp(decimal(between(0, 50)), 0, 50),
            amountPerCard: chance(0.5) ? "0.00" : authored(0.3),
          },
        }),
    floor:
      defect === "floor-amount"
        ? { mode: "absolute", amount: "free" }
        : chance(0.6)
          ? { mode: "absolute", amount: authored(core * between(0.05, chance(0.7) ? 0.8 : 1.2)) }
          : {
              mode: "cost-basis-plus-margin",
              marginPercent: defect === "margin" ? -1 : Math.max(0, decimal(between(0, chance(0.8) ? 60 : 1_000))),
              absoluteFallbackAmount: authored(core * between(0.05, 0.9)),
            },
    ceiling: chance(0.5)
      ? null
      : chance(0.5)
        ? { mode: "absolute", amount: authored(core * between(0.8, 2.5)) }
        : { mode: "percent", percent: defect === "ceiling" ? -5 : Math.max(0.01, decimal(between(0, 40))) },
    tolerance: chance(0.5)
      ? { mode: "percent", percent: chance(0.05) ? 1e-7 : Math.max(0, decimal(between(0, 8))) }
      : { mode: "absolute", amount: authored(core * between(0, 0.05)) },
    rounding: pick<() => RepricingRuleDirective["rounding"]>([
      () => ({ mode: "none" }),
      () => ({ mode: "charm" }),
      () => ({
        mode: "increment",
        incrementAmount: defect === "increment" ? "0" : pick(["0.01", "0.03", "0.05", "0.25", "0.5", "1", "5.00"]),
      }),
    ])(),
    maxMovePercent: chance(0.5) ? null : clamp(decimal(between(0, chance(0.7) ? 25 : 100)), 0.01, 100),
    terminal: pick<() => RepricingRuleDirective["terminal"]>([
      () => ({ kind: "hold" }),
      () => ({ kind: "pause", reason: pick(["no market evidence", awkwardText]) }),
      () => ({ kind: "fallback-price", amount: authored(core * between(0.8, 1.3)) }),
      () => ({ kind: "price-at-floor" }),
      () => ({ kind: "notify-only" }),
    ])(),
  });

  const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  const time = () => (chance(0.15) ? clock(now) : clock(between(0, DAY)));
  const condition = (): RepricingRuleCondition =>
    pick<() => RepricingRuleCondition>([
      () => ({ type: "category", categoryId: pick(categories) }),
      () => ({ type: "item-grading", grading: pick(["graded", "raw"]) }),
      () => ({ type: "quantity-at-least", quantity: int(1, 9) }),
      () => ({ type: "listing-age-at-least", days: int(1, 90) }),
      () => ({ type: "cost-basis-present" }),
      () => ({ type: "cost-basis-absent" }),
      () => ({ type: "competing-listing-count-at-least", count: int(1, 6) }),
      () => ({
        type: "schedule-window",
        daysOfWeek: [0, 1, 2, 3, 4, 5, 6].filter(() => chance(0.7)),
        startTime: time(),
        endTime: time(),
      }),
    ])();
  const rules = (): readonly RepricingRule[] => {
    if (defect === "rules") return [];
    const count = pick([1, 1, 2, 3, 4]);
    return many(count, (index) => ({
      conditions: index === count - 1 && chance(0.9) ? [] : many(int(1, 2), condition),
      directive: directive(),
    }));
  };

  const listing = (policyId: string, sellerAccountId: string, own: readonly RepricingRule[]): RepricingRoundListing => {
    const costed = chance(0.6);
    return {
      listingId: "",
      sellerAccountId,
      inventoryItemId: "itm_generated",
      catalogItemId: "cat_generated",
      productId: "cat_generated::",
      priceAmount: defect === "listing-price" ? "12.345" : money(chance(0.03) ? 0 : core * between(0.6, 1.6)),
      priceCurrencyCode: chance(0.96) ? "USD" : pick([" usd ", "EUR", "US", null]),
      quantityCap: int(1, 12),
      listingVersion: chance(0.99) ? int(1, 40) : 0,
      listingStatus: "active",
      pauseReason: null,
      categoryIds: categories.filter(() => chance(0.4)),
      grading: pick(["graded", "raw", null]),
      createdAt: chance(0.9) ? stamp(now - between(0, 120) * DAY) : pick([null, ""]),
      costBasisAmount: costed ? money(core * between(0.1, 0.9)) : null,
      costBasisCurrencyCode: chance(0.01) ? pick([null, "EUR"]) : costed ? pick(["USD", "usd"]) : null,
      policyId,
      policyRevision: "2026-10-01 00:00:00+00",
      rules: own,
      maxChangesPerDay: 100,
      economics: economics(),
      economicsRevision: chance(0.97) ? "sha256:synthetic-economics" : pick([null, ""]),
      shippingBaskets: baskets(sellerAccountId),
    };
  };
  const policies = many(int(1, 3), (index) => {
    const sellerAccountId = pick(["acc_a", "acc_b", "acc_c"]);
    const own = rules();
    return many(chance(0.02) ? int(25, 60) : chance(0.2) ? int(5, 12) : int(1, 4), () =>
      listing(`rpp_${index}`, sellerAccountId, own),
    );
  }).flat();
  const listings = shuffled(policies).map((entry, index) => ({
    ...entry,
    listingId: defect === "repeated-listing" ? `lst_${index >> 1}` : `${pick(idPrefixes)}${int(0, 99)}_${index}`,
  }));

  const exportPrices = (): RepricingExportPrices => ({
    marketAmount: chance(0.9) ? money(core * between(0.7, 1.4)) : null,
    exportedAt: new Date(now - between(0, 1) * DAY).toISOString(),
    freshUntil: fresh(),
  });
  const exported = chance(0.9);
  const own = listings.filter(() => chance(0.3)).map(({ listingId }) => listingId);

  const estimated = chance(0.85);
  return {
    round: {
      listings,
      competingAsks: many(chance(0.15) ? 0 : int(1, 12), (index) => ({
        listingId: `lst_ask_${index}`,
        sellerAccountId: pick(["acc_a", "acc_b", "acc_c", "acc_d", "acc_e"]),
        amount:
          defect === "ask-amount" && index === 0
            ? "-1.00"
            : money(core * (chance(0.85) ? between(0.7, 1.6) : spread(0.01, 100))),
        currencyCode: chance(0.985) ? "USD" : pick(["usd", "EUR", null, ""]),
        pricingMode: chance(0.7) ? "hard" : "derived",
      })),
      marketEstimate: estimated
        ? {
            amount: money(core * between(0.8, 1.3)),
            currencyCode: chance(0.96) ? "USD" : pick(["usd", "EUR", ""]),
            freshUntil: fresh(),
          }
        : null,
      recentSales: recentSales(),
      demandCurve: chance(0.93) ? curve() : null,
      sellerMarketCurves: Object.fromEntries(own.map((listingId) => [listingId, curve()] as const)),
      floorEvidence: Object.fromEntries(
        own.map((listingId) => [
          listingId,
          // As paid and as asked, so not always a whole number of cents.
          {
            lowestSaleAmount: chance(0.9) ? core * between(0.5, 1.2) : null,
            secondAskAmount: chance(0.8) ? Number(money(core * between(0.6, 1.4))) : null,
          },
        ]),
      ),
      ...(exported
        ? {
            exportPrices: Object.fromEntries(
              listings.filter(() => chance(0.85)).map(({ listingId }) => [listingId, exportPrices()] as const),
            ),
            keptForEbay: listings.filter(() => chance(0.08)).map(({ listingId }) => listingId),
          }
        : {}),
    },
    capturedAt: stamp(now),
    policy: {
      ...REPRICING_ENGINE_LAUNCH_POLICY_VALUE,
      lastSoldFreshForDays: chance(0.5) ? 30 : clamp(decimal(between(1, 60)), 1, 365),
      hardAskOutlierPriceRatio: chance(0.5) ? 10 : clamp(decimal(spread(2, 1_000)), 2, 1_000),
    },
  };
}
