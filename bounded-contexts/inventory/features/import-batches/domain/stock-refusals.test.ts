import { describe, expect, it } from "vitest";
import { insufficientStockMessage, repeatedStockMessage } from "./stock-refusals";

describe("what a row that cannot change stock says", () => {
  it("names the first rows of a long list and counts the rest", () => {
    expect(repeatedStockMessage([2, 3, 4, 5, 7, 10, 12])).toMatch(/^Rows 2, 3, 4, 5, 7 and 2 more set the stock/);
    expect(repeatedStockMessage([2, 10])).toMatch(/^Rows 2 and 10 set the stock/);
  });

  it("says one held copy in the singular, and what to change for each kind of row", () => {
    expect(insufficientStockMessage("replace", { reason: "held", heldQuantity: 1 })).toBe(
      "1 of this item is held, for example for an order, so stock can't go below 1. This row was not imported. Use a higher quantity, or upload this row again when the hold ends.",
    );
    expect(insufficientStockMessage("add", { reason: "held", heldQuantity: 2 })).toBe(
      "2 of this item are held, for example for an order, so stock can't go below 2. This row was not imported. Take away fewer, or upload this row again when the hold ends.",
    );
  });

  it("blames changed stock, not the seller's file, when a Replace row finds less than it compared with", () => {
    expect(insufficientStockMessage("replace", { reason: "below-zero", heldQuantity: 0 })).toBe(
      "Stock changed while this row was importing. It was not imported. Upload this row again.",
    );
  });
});
