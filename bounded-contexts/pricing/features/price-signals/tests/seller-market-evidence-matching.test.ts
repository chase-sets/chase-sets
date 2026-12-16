import { describe, expect, it } from "vitest";
import { matchOwnSales, ownSaleMatchWindowMs } from "../read-model/seller-market-evidence-queries";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
const hour = 3_600_000;
const sale = (hours: number, quantity = 1, unitPriceCents = 425) => ({
  quantity,
  unitPriceCents,
  soldAtMs: Date.UTC(2026, 9, 7) + hours * hour,
});
const matched = (market: number[], own: number[]) =>
  [
    ...matchOwnSales(
      market.map((at) => sale(at)),
      own.map((at) => sale(at)),
    ),
  ].sort((a, b) => a - b);

describe("own-sale matching", () => {
  it("excludes as many market sales as any matching can, where nearest-first would strand one", () => {
    expect(ownSaleMatchWindowMs).toBe(24 * hour);
    // Nearest-first pairs own 0h with market +1h and leaves own +23h nothing in reach.
    expect(matched([-23, 1], [0, 23])).toEqual([0, 1]);
    // Same sales, reversed input order.
    expect(matched([1, -23], [23, 0])).toEqual([0, 1]);
  });

  it("never excludes a market sale twice or outside the window", () => {
    expect(matched([0], [0, 1])).toEqual([0]);
    expect(matched([0, 0], [0])).toHaveLength(1);
    expect(matched([-24.01, 24.01], [0])).toEqual([]);
    expect(matched([-24, 24], [0])).toEqual([0]);
  });

  it("matches only the same quantity and unit price", () => {
    const market = [sale(0, 1, 425), sale(0, 2, 425), sale(0, 1, 426)];
    expect([...matchOwnSales(market, [sale(1, 2, 425)])]).toEqual([1]);
    expect([...matchOwnSales(market, [sale(1, 3, 425), sale(1, 1, 427)])]).toEqual([]);
  });

  it("keeps the most exclusions across interleaved groups and dense runs", () => {
    const market = [-30, -20, -10, 0, 10, 20, 30];
    const own = [-5, 5, 15, 25, 35, 45];
    // Every own sale has a distinct market sale in reach.
    expect(matched(market, own)).toHaveLength(6);
    // A brute-force maximum over a small case agrees.
    const best = (m: number[], o: number[]): number => {
      if (o.length === 0) return 0;
      const [first, ...rest] = o;
      let value = best(m, rest);
      m.forEach((at, index) => {
        if (Math.abs(at - first!) <= 24)
          value = Math.max(
            value,
            1 +
              best(
                m.filter((_, i) => i !== index),
                rest,
              ),
          );
      });
      return value;
    };
    for (const [m, o] of [
      [
        [-23, 1, 30],
        [0, 23, 50],
      ],
      [
        [-40, -10, 5, 47],
        [-20, 0, 24, 30],
      ],
      [
        [0, 1, 2],
        [-24, 26],
      ],
    ] as const)
      expect(matched([...m], [...o])).toHaveLength(best([...m], [...o]));
  });
});
