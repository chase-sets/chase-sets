import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { liveMarketSignalSql } from "./market-signals";

// The native search and market runners write a live item's market signals with their own copies of
// these statements. Every writer must serialize on the same lock key and compute the same signals.
function rustConst(source: string, name: string): string {
  const match = new RegExp(`(?:pub\\(super\\) )?const ${name}: &str =\\s*"([^"\\\\]*)";`, "u").exec(source);
  if (!match) throw new Error(`missing ${name}`);
  return match[1]!;
}

function rustSource(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
}

describe("live market signal statements", () => {
  it("match the native search runner's", () => {
    const native = rustSource("./search-projection-backend/src/apply/sql.rs");
    expect(rustConst(native, "MARKET_LOCK")).toBe(liveMarketSignalSql.lock);
    expect(rustConst(native, "MARKET")).toBe(liveMarketSignalSql.refresh);
  });

  it("match the native market runner's", () => {
    const native = rustSource("../../../support/market-support/market-projection-runner/src/postgres/market.rs");
    expect(rustConst(native, "SEARCH_SIGNALS_LOCK")).toBe(liveMarketSignalSql.lock);
    expect(rustConst(native, "SEARCH_SIGNALS")).toBe(liveMarketSignalSql.refresh);
  });
});
