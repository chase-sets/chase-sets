import { describe, expect, it } from "vitest";
import { checkSemanticPaintFiles, compareCortenPaintCounts, countPaintLiterals } from "./check-corten-paint-drift.mjs";

describe("Corten paint drift guard", () => {
  it("counts hex and functional color literals without counting ordinary numbers", () => {
    expect(countPaintLiterals("color: #fff; background: rgb(0 0 0 / .4); gap: 1rem;")).toBe(2);
  });

  it("fails closed for a new governed file", () => {
    expect(compareCortenPaintCounts({ "deployables/corten-pilot/marketplace/src/views/new.css": 1 }, {})).toEqual([
      "deployables/corten-pilot/marketplace/src/views/new.css: introduces 1 raw paint literal; use semantic tokens.",
    ]);
  });

  it("allows existing counts to stay flat or decrease", () => {
    expect(
      compareCortenPaintCounts(
        { "deployables/corten-pilot/platform/src/ui/card.css": 1 },
        { "deployables/corten-pilot/platform/src/ui/card.css": 2 },
      ),
    ).toEqual([]);
  });

  it("rejects increases in an existing exception", () => {
    expect(
      compareCortenPaintCounts(
        { "deployables/corten-pilot/platform/src/ui/card.css": 3 },
        { "deployables/corten-pilot/platform/src/ui/card.css": 2 },
      ),
    ).toEqual([
      "deployables/corten-pilot/platform/src/ui/card.css: raw paint literals increased from 2 to 3; use semantic tokens.",
    ]);
  });

  it("keeps migrated marketplace views on semantic paint tokens", () => {
    expect(
      checkSemanticPaintFiles({
        "deployables/corten-pilot/marketplace/src/views/search_page.css": 1,
      }),
    ).toEqual([
      "deployables/corten-pilot/marketplace/src/views/search_page.css: must use semantic design tokens; raw paint literals are not allowed.",
    ]);
    expect(checkSemanticPaintFiles({})).toEqual([]);
  });
});
