import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { liveMarketSignalSql } from "./market-signals";

// The native search runner writes a live item's market signals with its own copies of these
// statements. Both runners must serialize on the same lock key and compute the same signals.
function rustConst(source: string, name: string): string {
  const match = new RegExp(`pub\\(super\\) const ${name}: &str =\\s*"([^"\\\\]*)";`, "u").exec(source);
  if (!match) throw new Error(`missing ${name}`);
  return match[1]!;
}

describe("live market signal statements", () => {
  it("match the native search runner's", () => {
    const native = readFileSync(
      new URL("./search-projection-backend/src/apply/sql.rs", import.meta.url),
      "utf8",
    ).replaceAll("\r\n", "\n");
    expect(rustConst(native, "MARKET_LOCK")).toBe(liveMarketSignalSql.lock);
    expect(rustConst(native, "MARKET")).toBe(liveMarketSignalSql.refresh);
  });
});
