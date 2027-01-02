import { logSpacedHorizons, maximizeOverCandidates } from "../portfolio/search";
import { netProceedsAtPrice, pointAtSellTime, unreadStretches, type GoalCurvePoint } from "./curve-math";
import { definePricingGoal } from "./registry";

/** Log-spaced sell times scored before refinement, as the app's `pointAtBestReturn`. */
const BEST_RETURN_SAMPLE_COUNT = 64;
/** How often a stretch beside an unread price is halved to rule it out. What is left then counts as possible. */
const UNREAD_STRETCH_HALVINGS = 12;

/**
 * The app's `profit-per-day` policy. Net Proceeds at each sell time are
 * discounted at the Daily Return Hurdle over the median wait. A loss is not
 * discounted, so when no price clears overhead the least loss wins whatever
 * its wait. The hurdle and every fee are Economics facts, never parameters.
 */
export const profitPerDayGoal = definePricingGoal({
  id: "profit-per-day",
  version: 1,
  parameterSchema: {},
  requiredCurveFeatures: ["buyerArrivalIntervalDays", "storeWinShare"],
  requiresEconomics: true,
  select: ({ curve, economics }) => {
    const points = curve.bySellTime;
    if (points.length === 0) return { kind: "unavailable", reason: "curve-feature-missing:medianSellDays" };
    const hurdle = economics.dailyReturnHurdle.effectiveValue;
    const discounted = (net: number, sellDays: number): number => (net > 0 ? net * Math.exp(-hurdle * sellDays) : net);
    const discountedNet = (point: GoalCurvePoint, sellDays = point.medianSellDays!): number =>
      discounted(netProceedsAtPrice(point.price, economics), sellDays);
    const best = maximizeOverCandidates(
      logSpacedHorizons(points[0]!.medianSellDays, points.at(-1)!.medianSellDays, BEST_RETURN_SAMPLE_COUNT),
      (sellDays) => discountedNet(pointAtSellTime(points, sellDays), sellDays),
    );
    if (best === undefined) throw new Error("Profit per day needs finite Net Proceeds and Daily Return Hurdle.");
    // A price whose competitors were not all read may be the best one. It is not when it earns less even without them.
    // Samples would miss a whole cent between them. No part of a stretch is worth more than the better net of its two
    // ends after the better of their waits: the shorter one, or the longer one under a hurdle below zero.
    const mayWin = (
      pointAt: (position: number) => GoalCurvePoint,
      from: number,
      to: number,
      halvings: number,
    ): boolean => {
      const [low, high] = [pointAt(from), pointAt(to)];
      const net = Math.max(netProceedsAtPrice(low.price, economics), netProceedsAtPrice(high.price, economics));
      const betterWait = hurdle < 0 ? Math.max : Math.min;
      if (discounted(net, betterWait(low.medianSellDays!, high.medianSellDays!)) <= best.value) return false;
      if (halvings === 0 || discountedNet(high) > best.value) return true;
      const middle = (from + to) / 2;
      return mayWin(pointAt, from, middle, halvings - 1) || mayWin(pointAt, middle, to, halvings - 1);
    };
    const unreadMayWin = unreadStretches(curve).some((pointAt) => mayWin(pointAt, 0, 1, UNREAD_STRETCH_HALVINGS));
    return unreadMayWin
      ? { kind: "unavailable", reason: "curve-feature-missing:storeWinShare" }
      : pointAtSellTime(points, best.argument);
  },
  drivers: ({ rationale }) => ({
    dailyReturnHurdle: rationale.dailyReturnHurdle,
    netProceeds: rationale.netProceeds,
  }),
});
