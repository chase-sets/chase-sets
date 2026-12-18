import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// Market prices gathered by a seller's extension feed only that seller's pricing.
const PRICING_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SELLER_PRIVATE = /pricing_seller_market_|readSellerMarketEvidence|seller-market-evidence-queries/;

describe("seller-private market evidence isolation", () => {
  it("keeps shared estimates, rollups, trades, public pages and curves from reading seller-private evidence", () => {
    const shared = ["market-estimates", "market-rollups", "market-trades", "public-market-pages", "recommendations"];
    const violations = shared.flatMap((feature) =>
      sourceFiles(join(PRICING_ROOT, "features", feature)).flatMap((file) =>
        SELLER_PRIVATE.test(readFileSync(file, "utf8")) ? [relative(PRICING_ROOT, file).replaceAll("\\", "/")] : [],
      ),
    );
    expect(violations).toEqual([]);
  });

  it("never writes seller-private rows from the shared provider capture path", () => {
    for (const file of ["provider-observation-writes.ts", "provider-observation-queries.ts"])
      expect(readFileSync(join(PRICING_ROOT, "features/price-signals/read-model", file), "utf8")).not.toMatch(
        SELLER_PRIVATE,
      );
  });

  it("keeps the repricing overlay seller-keyed and in memory", () => {
    const curveSource = readFileSync(
      join(PRICING_ROOT, "features/repricing-engine/read-model/seller-market-curve.ts"),
      "utf8",
    );
    const querySource = readFileSync(join(PRICING_ROOT, "features/repricing-engine/read-model/queries.ts"), "utf8");
    expect(`${curveSource}\n${querySource}`).toMatch(/readSellerMarketEvidence/);
    expect(curveSource).not.toMatch(
      /pricing_demand_curve_versions|pricing_market_price_estimates|pricing_market_trades/,
    );
  });
});

function sourceFiles(root: string): readonly string[] {
  return readdirSync(root).flatMap((entry) => {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx|mjs)$/.test(entry) ? [path] : [];
  });
}
