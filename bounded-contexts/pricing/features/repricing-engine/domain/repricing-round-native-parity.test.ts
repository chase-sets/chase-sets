import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { MoneyAmount } from "@chase-sets/primitives/money";
import { askNative, compareDrawn, every } from "../../../tests/native-parity";
import { drawFrom } from "../../../tests/seeded-draw";
import type { ConditionSaleBucket } from "../../forecast-ledger/domain/condition-rate";
import {
  forecastKindDefinitions,
  withForecasts,
  type ForecastCurve,
} from "../../forecast-ledger/domain/forecast-kinds";
import {
  pricingGoalDefinitions,
  resolveRepricingGuardrail,
  type RepricingGuardrail,
} from "../../repricing-policies/domain/domain";
import { cashTargetGoal } from "../../repricing-policies/domain/goals/cash-target";
import type { GoalForecast } from "../../repricing-policies/domain/goals/curve-math";
import { holdValueGoal } from "../../repricing-policies/domain/goals/hold-value";
import type { GoalUnavailableReason } from "../../repricing-policies/domain/goals/registry";
import type { ShippingThresholdTrace } from "../../repricing-policies/domain/guardrails/shipping-threshold-snap";
import { PORTFOLIO_SOLVER_POLICY } from "../../repricing-policies/domain/portfolio/policy";
import type { PortfolioPlan } from "../../repricing-policies/domain/portfolio/portfolio";
import {
  portfolioHorizonModel,
  sweepDailyReturnHurdles,
  type HurdleSweepListing,
} from "../../repricing-policies/domain/portfolio/preview";
import type { RepricingRoundInputs } from "../read-model/queries";
import { generateRound, type GeneratedRound } from "../tests/round-generator";
import type { RepricingAnchorTrace, RepricingExhaustedAnchor, RepricingListingEvaluation } from "./evaluate";
import { planRepricingRound, readsDemandCurve, requiresGoalEconomics } from "./round";

// The absolute path of the round planner's built `pricing_repricing_round_parity` example.
const binary = process.env.PRICING_REPRICING_ROUND_PARITY_BINARY ?? "";
/** Enough rounds to expect every outcome below. */
const ENOUGH_ROUNDS = 5_000;
// Round n is drawn from the first seed plus n, so one round alone replays with its seed and a count of 1.
const firstSeed = Number(process.env.PRICING_REPRICING_ROUND_PARITY_SEED ?? 1);
const rounds = Number(process.env.PRICING_REPRICING_ROUND_PARITY_ROUNDS ?? ENOUGH_ROUNDS);

type Answer =
  | Readonly<{ thrown: string }>
  | Readonly<{
      evaluations: readonly RepricingListingEvaluation[];
      /** In the order the round resolved them. */
      plans: readonly PortfolioPlan[];
      needsEconomics: readonly boolean[];
      readsCurve: readonly boolean[];
    }>;

/** The Portfolio Plans of the round being planned, which `planRepricingRound` drops. */
let plans: PortfolioPlan[] = [];
// A mock would keep every call of a long run, so each goal is wrapped once instead.
for (const goal of [holdValueGoal, cashTargetGoal]) {
  const solve = goal.solvePortfolio!;
  const solvePortfolio: typeof solve = (input) => {
    const plan = solve(input);
    plans.push(plan);
    return plan;
  };
  Object.assign(goal, { solvePortfolio });
}

/** What the TypeScript answers for a round. */
function incumbent({ round, capturedAt, policy }: GeneratedRound): Answer {
  const { sellerMarketCurves, exportPrices, keptForEbay, ...rest } = round;
  const inputs: RepricingRoundInputs = {
    ...rest,
    sellerMarketCurves: new Map(Object.entries(sellerMarketCurves)),
    ...(exportPrices ? { exportPrices: new Map(Object.entries(exportPrices)) } : {}),
    ...(keptForEbay ? { keptForEbay: new Set(keptForEbay) } : {}),
  };
  plans = [];
  try {
    const needsEconomics = inputs.listings.map((listing) => requiresGoalEconomics(inputs, listing, capturedAt, policy));
    const evaluations = planRepricingRound(inputs, capturedAt, policy);
    const readsCurve = inputs.listings.map(({ rules }) => readsDemandCurve(rules));
    return { evaluations, plans, needsEconomics, readsCurve };
  } catch (error) {
    return { thrown: (error as Error).message };
  }
}

/** What the generated rounds have to reach for their comparison to mean something. */
const outcomes = [
  ...every<RepricingListingEvaluation["action"]>("action", {
    "update-price": true,
    hold: true,
    pause: true,
    "notify-only": true,
    "no-reprice": true,
  }),
  // An exhausted chain reports its terminal's own reason.
  ...every<Exclude<RepricingListingEvaluation["skipReason"], "anchor-chain-exhausted" | null>>("skip", {
    "within-tolerance": true,
    "terminal-hold": true,
    "terminal-pause": true,
    "terminal-notify-only": true,
    "currency-input-incomplete-or-mismatched": true,
    "hopeless-forecast-hold": true,
    "listed-on-ebay": true,
  }),
  ...every<RepricingListingEvaluation["flags"][number]>("flag", {
    "floor-binding": true,
    "ceiling-binding": true,
    "max-move-binding": true,
    "band-binding": true,
    "evidence-floor-binding": true,
    "tcgplayer-low-binding": true,
  }),
  ...every<RepricingAnchorTrace["source"]>("anchor", {
    "market-estimate": true,
    "lowest-competing-ask": true,
    "comp-percentile": true,
    "last-sold": true,
    "curve-objective": true,
    "tcgplayer-market-price": true,
    "tcgplayer-low-price": true,
  }),
  ...every<RepricingAnchorTrace["stratum"]>("stratum", {
    "market-estimate": true,
    "hard-ask": true,
    "any-ask": true,
    "last-sold": true,
    "curve-objective": true,
    "tcgplayer-market-price": true,
    "tcgplayer-low-price": true,
  }),
  ...pricingGoalDefinitions().map(({ id }) => `goal ${id}`),
  "goal unprofitable",
  ...every<GoalForecast["status"]>("forecast", {
    interpolated: true,
    "lower-bound": true,
    "upper-bound": true,
    unavailable: true,
  }),
  ...every<Exclude<RepricingExhaustedAnchor["state"], "present">>("exhausted", {
    stale: true,
    absent: true,
    "currency-incomplete": true,
    "currency-mismatch": true,
  }),
  ...every<NonNullable<RepricingExhaustedAnchor["reason"]>>("exhausted by", {
    "economics-unavailable": true,
    "goal-retired": true,
    "too-few-sales": true,
    "curve-feature-missing:buyerArrivalIntervalDays": true,
    "curve-feature-missing:storeWinShare": true,
    "curve-feature-missing:medianSellDays": true,
  }),
  ...every<ShippingThresholdTrace["outcome"]>("snap", { snapped: true, kept: true, floor: true }),
  ...every<ShippingThresholdTrace["reason"]>("snap for", {
    "higher-net": true,
    "no-improvement": true,
    "insufficient-samples": true,
    "forecast-unavailable": true,
    "economics-unavailable": true,
    "hard-limit": true,
  }),
  ...every<PortfolioPlan["status"]>("cash-target", { matched: true, boundary: true, infeasible: true }),
  ...every<PortfolioPlan["status"]>("hold-value", { matched: true, boundary: true, infeasible: true }),
  // A portfolio goal reads no Economics.
  ...every<Exclude<GoalUnavailableReason, `economics-${string}`>>("held for", {
    "curve-empty": true,
    "curve-feature-missing:buyerArrivalIntervalDays": true,
    "curve-feature-missing:storeWinShare": true,
    "curve-feature-missing:medianSellDays": true,
    "current-price-missing": true,
  }),
  "several plans",
  "economics needed",
  "curve not read",
  // The start of each message a round is refused with.
  "thrown A portfolio lists each listing once; repeated: ",
  "thrown Cannot read properties of undefined (reading 'minPercentOfGround')",
  "thrown Missing market evidence floor percentage.",
  "thrown Money amount must be a non-negative decimal at or below ",
  "thrown Money cents must be between 0 and ",
  "thrown Money ratio numerator must be zero or greater.",
  "thrown Pricing Goal ",
  "thrown Repricing guardrail kind retired-guardrail is not registered.",
  "thrown Repricing policy must include an unconditional default rule.",
  "thrown Rounding denominator must be greater than zero.",
  "thrown Rounding numerator must be zero or greater.",
];

function* reached(answer: Answer): Generator<string> {
  if ("thrown" in answer) {
    yield `thrown ${answer.thrown}`;
    return;
  }
  for (const evaluation of answer.evaluations) {
    yield `action ${evaluation.action}`;
    yield `skip ${evaluation.skipReason}`;
    yield* evaluation.flags.map((flag) => `flag ${flag}`);
    const { anchor, shippingThresholdSnap: snap } = evaluation;
    if (anchor) {
      yield `anchor ${anchor.source}`;
      yield `stratum ${anchor.stratum}`;
      if (anchor.goal) {
        yield `goal ${anchor.goal.goalId}`;
        yield `forecast ${anchor.goal.forecastStatus}`;
        if (anchor.goal.unprofitable) yield "goal unprofitable";
      }
    }
    for (const { state, reason } of evaluation.exhaustedAnchors) {
      yield `exhausted ${state}`;
      if (reason) yield `exhausted by ${reason}`;
    }
    if (snap) {
      yield `snap ${snap.outcome}`;
      yield `snap for ${snap.reason}`;
    }
  }
  for (const plan of answer.plans) {
    yield `${plan.goalId} ${plan.status}`;
    for (const { heldReason } of plan.listings) if (heldReason) yield `held for ${heldReason}`;
  }
  if (answer.plans.length > 1) yield "several plans";
  if (answer.needsEconomics.includes(true)) yield "economics needed";
  if (answer.readsCurve.includes(false)) yield "curve not read";
}

const unreached = (seen: ReadonlySet<string>) =>
  outcomes.filter((outcome) => ![...seen].some((one) => one.startsWith(outcome)));

/**
 * Generated rounds cut down to what each outcome takes, one to a line with its answer, less the members a round does
 * not read. The native planner's own tests answer the same lines, so neither side changes alone. After an intended
 * change, run this file with `-u`.
 */
const recordedRounds = "../tests/recorded-rounds.ndjson";

describe("the recorded repricing rounds", () => {
  it("reach every outcome and are answered as recorded", async () => {
    const recorded = readFileSync(new URL(recordedRounds, import.meta.url), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => {
        const { plan } = JSON.parse(line) as { plan: GeneratedRound };
        return { plan, answer: incumbent(plan) };
      });
    expect(unreached(new Set(recorded.flatMap(({ answer }) => [...reached(answer)])))).toEqual([]);
    await expect(recorded.map((round) => `${JSON.stringify(round)}\n`).join("")).toMatchFileSnapshot(recordedRounds);
  });
});

/** A goal's price and what its forecasts read, from a generated round's curve. */
function drawPrice(seed: number) {
  const { round, capturedAt } = generateRound(seed);
  const { chance, int, pick, spread } = drawFrom(seed);
  const pricedAt = Date.parse(capturedAt);
  const day = 86_400_000;
  const sales: ConditionSaleBucket[] = Array.from({ length: chance(0.15) ? 0 : int(1, 60) }, () => ({
    // Whole days, as the read has them, from before the year to after the price.
    weekStart: new Date(Math.floor(pricedAt / day - int(-3, 380)) * day).toISOString().slice(0, 10),
    transactionCount: chance(0.1) ? 0 : int(1, 40),
  }));
  const points = round.demandCurve?.points ?? [];
  const price = chance(0.5) && points.length > 0 ? pick(points).priceAmount : spread(0.01, 3_000).toFixed(2);
  const status: GoalForecast["status"] = pick(["interpolated", "lower-bound", "upper-bound", "unavailable"]);
  return {
    price,
    pricedAt,
    goal: { medianSellDays: pick([null, 0, spread(0.01, 900)]), status },
    curve: round.demandCurve
      ? ({ modelVersion: "demand-curve-v3", points, conditionSales: sales } satisfies ForecastCurve)
      : null,
  };
}

/** The listings of a few generated rounds as one portfolio, as Pricing Health's what-if assembles one. */
function drawPortfolio(seed: number) {
  const { chance, int, many, pick, spread } = drawFrom(seed);
  const listings = many(int(0, 4), (index) => {
    const { round } = generateRound(seed + index);
    return round.listings.map((listing, place): HurdleSweepListing => {
      const curve = round.sellerMarketCurves[listing.listingId] ?? round.demandCurve;
      return {
        listingId: `${listing.listingId}_${index}_${place}`,
        currentPriceAmount: listing.priceAmount as MoneyAmount,
        curve:
          curve?.currencyCode?.toUpperCase() === "USD"
            ? { currencyCode: "USD", version: curve.version, points: curve.points }
            : null,
        // Pricing Health asks for none where a listing names no stock.
        economics: listing.economics && "currency" in listing.economics ? listing.economics : null,
      };
    });
  }).flat();
  // Ascending, as the sweep orders the ones it is given.
  const hurdles = pick([
    [...PORTFOLIO_SOLVER_POLICY.sweepDailyReturnHurdles],
    [...new Set(many(int(1, 3), () => (chance(0.1) ? 0 : spread(0.0001, 0.08))))].sort((left, right) => left - right),
  ]);
  return { currencyCode: "USD", listings, dailyReturnHurdles: hurdles };
}

function previewed(portfolio: ReturnType<typeof drawPortfolio>) {
  try {
    const { samples, kneeDays } = portfolioHorizonModel(portfolio);
    return { samples, kneeDays, ...sweepDailyReturnHurdles(portfolio) };
  } catch (error) {
    return { thrown: (error as Error).message };
  }
}

describe.skipIf(!binary)("the native repricing round planner", () => {
  it("knows every goal and guardrail Pricing registers", () => {
    const kinds = Object.keys({
      "market-evidence-floor": true,
      "hopeless-forecast-hold": true,
      "shipping-threshold-snap": true,
      "tcgplayer-low-price-floor": true,
    } satisfies Record<RepricingGuardrail["kind"], true>);
    const [registry] = askNative(binary, ["registry"]) as [
      Readonly<{ goals: readonly { id: string }[]; guardrails: unknown }>,
    ];
    const goals = pricingGoalDefinitions();
    // It has no lifecycle: a round prices by selectable goals alone.
    expect(goals.filter(({ lifecycle }) => lifecycle !== "selectable")).toEqual([]);
    expect([...registry.goals].sort((left, right) => (left.id < right.id ? -1 : 1))).toEqual(
      goals
        .map(({ id, version, parameterSchema, requiredCurveFeatures, requiresEconomics, solvePortfolio }) => ({
          id,
          version,
          parameterSchema,
          requiredCurveFeatures,
          requiresEconomics,
          plansPortfolio: solvePortfolio !== undefined,
        }))
        .sort((left, right) => (left.id < right.id ? -1 : 1)),
    );
    expect(registry.guardrails).toEqual(
      kinds.map((kind) => {
        const { version, slot } = resolveRepricingGuardrail(kind)!;
        return { kind, version, slot };
      }),
    );
  });

  it("prices a cost floor whose margin is above 100 percent", () => {
    // Every listing cost 12.34 and anchors far below its floor.
    const floors: readonly (readonly [marginPercent: number, floor: string])[] = [
      [99.99, "24.68"],
      [100, "24.68"],
      [100.05, "24.69"],
      [250, "43.19"],
      [999.99, "135.74"],
      [1_000, "135.74"],
    ];
    const generated = generateRound(1);
    const [listing] = generated.round.listings;
    const capturedAt = "2026-12-24T00:00:00.000Z";
    const plan: GeneratedRound = {
      ...generated,
      capturedAt,
      round: {
        ...generated.round,
        competingAsks: [],
        marketEstimate: { amount: "1.00", currencyCode: "USD", freshUntil: capturedAt },
        recentSales: [],
        demandCurve: null,
        sellerMarketCurves: {},
        listings: floors.map(([marginPercent]) => ({
          ...listing!,
          listingId: `lst_margin_${marginPercent}`,
          priceAmount: "5.00",
          priceCurrencyCode: "USD",
          listingVersion: 1,
          costBasisAmount: "12.34",
          costBasisCurrencyCode: "USD",
          rules: [
            {
              conditions: [],
              directive: {
                currencyCode: "USD",
                anchorChain: [{ source: "market-estimate" }],
                offset: { mode: "percent", percent: 0 },
                floor: { mode: "cost-basis-plus-margin", marginPercent, absoluteFallbackAmount: "2.00" },
                ceiling: null,
                tolerance: { mode: "percent", percent: 0 },
                rounding: { mode: "none" },
                maxMovePercent: null,
                terminal: { kind: "hold" },
              },
            },
          ],
        })),
      },
    };
    const expected = incumbent(plan);
    assert("evaluations" in expected);
    expect(expected.evaluations.map(({ targetPriceAmount }) => targetPriceAmount)).toEqual(
      floors.map(([, floor]) => floor),
    );
    expect(askNative(binary, [{ plan }])).toEqual([JSON.parse(JSON.stringify(expected))]);
  });

  it("forecasts the sell time of a goal's price as the TypeScript does", { timeout: 3_600_000 }, async () => {
    const seen = await compareDrawn({
      binary,
      firstSeed,
      count: rounds,
      draw: drawPrice,
      request: ({ price, pricedAt, goal, curve }) => ({
        forecast: {
          price,
          pricedAt,
          ...goal,
          curve: curve && {
            model: curve.modelVersion,
            points: curve.points,
            sales: curve.conditionSales.map(({ weekStart, transactionCount }) => [
              Date.parse(weekStart),
              transactionCount,
            ]),
          },
        },
      }),
      answer: ({ price, pricedAt, goal, curve }) =>
        withForecasts(
          forecastKindDefinitions(),
          {
            targetPriceAmount: price,
            anchor: {
              goal: {
                goalId: "fixed-percentile",
                goalVersion: 1,
                curveVersion: 1,
                equivalentPercentile: 50,
                forecastMedianSellDays: goal.medianSellDays,
                forecastStatus: goal.status,
                unprofitable: false,
              },
            },
          },
          { pricedAt: new Date(pricedAt).toISOString(), curve },
        ).forecasts,
      reached: (forecasts) => {
        const kinds = Object.keys(forecasts ?? {});
        return kinds.length > 0 ? kinds : ["none"];
      },
    });
    if (rounds >= ENOUGH_ROUNDS)
      expect([...seen].sort()).toEqual(["none", ...forecastKindDefinitions().map(({ name }) => name)].sort());
  });

  it("previews a portfolio's horizons and hurdles as the TypeScript does", { timeout: 3_600_000 }, async () => {
    const seen = await compareDrawn({
      binary,
      firstSeed,
      count: rounds,
      draw: drawPortfolio,
      request: (preview) => ({ preview }),
      answer: previewed,
      *reached(preview) {
        if ("thrown" in preview) return yield "thrown";
        yield preview.samples.length === 0 ? "no model" : preview.kneeDays === null ? "no knee" : "knee";
        for (const { raised, lowered, held, modeled, wait } of preview.scenarios) {
          if (raised > 0) yield "raised";
          if (lowered > 0) yield "lowered";
          if (held > 0) yield "held";
          yield wait === null ? "no wait" : "wait";
          if (modeled > 1) yield "several modeled";
        }
      },
    });
    if (rounds >= ENOUGH_ROUNDS)
      expect([...seen].sort()).toEqual([
        "held",
        "knee",
        "lowered",
        "no knee",
        "no model",
        "no wait",
        "raised",
        "several modeled",
        "thrown",
        "wait",
      ]);
  });

  it(`plans ${rounds} generated rounds as the TypeScript does`, { timeout: 3_600_000 }, async () => {
    const seen = await compareDrawn({
      binary,
      firstSeed,
      count: rounds,
      draw: generateRound,
      request: (plan) => ({ plan }),
      answer: incumbent,
      reached,
    });
    if (rounds >= ENOUGH_ROUNDS) expect(unreached(seen)).toEqual([]);
  });
});
