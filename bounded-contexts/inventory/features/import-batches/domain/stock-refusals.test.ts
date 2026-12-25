import { describe, expect, it } from "vitest";
import { insufficientStockMessage, repeatedStockTargetRefusals } from "./stock-refusals";

const row = (
  rowNumber: number,
  overrides: Partial<Parameters<typeof repeatedStockTargetRefusals>[0][number]> = {},
) => ({
  row_id: `imr_${rowNumber}`,
  row_number: rowNumber,
  status: "accepted",
  quantity_mode: "replace" as const,
  catalog_item_id: "cat_1",
  product_id: "cat_1::condition:near_mint",
  storage_location_id: "loc_1",
  ...overrides,
});

describe("rows that cannot change stock", () => {
  it("names the first rows of a long list in file order and counts the rest", () => {
    const refusals = repeatedStockTargetRefusals([10, 2, 7, 3, 12, 5, 4].map((rowNumber) => row(rowNumber)));
    expect(refusals).toHaveLength(7);
    expect(new Set(refusals.map(({ message }) => message.split(" set ")[0]))).toEqual(
      new Set(["Rows 2, 3, 4, 5, 7 and 2 more"]),
    );
  });

  it("keeps rows apart by item, printing and location, and leaves Add and refused rows alone", () => {
    expect(
      repeatedStockTargetRefusals([
        row(2),
        row(3, { catalog_item_id: "cat_2" }),
        row(4, { product_id: "cat_1::condition:played" }),
        row(5, { storage_location_id: "loc_2" }),
        row(6, { status: "rejected" }),
        row(7, { quantity_mode: "add" }),
        row(8, { quantity_mode: "add" }),
      ]),
    ).toEqual([]);
  });

  it("counts a row already imported against the rows that are not", () => {
    expect(repeatedStockTargetRefusals([row(2, { status: "committed" }), row(3)])).toMatchObject([
      { row_id: "imr_3", message: expect.stringMatching(/^Rows 2 and 3 set the stock/) },
    ]);
  });

  it("says one held copy in the singular and blames changed stock, not the seller's file, for a Replace row", () => {
    expect(insufficientStockMessage("replace", { reason: "held", heldQuantity: 1 })).toMatch(
      /^1 of this item is held, for example for an order, so stock can't go below 1\./,
    );
    expect(insufficientStockMessage("replace", { reason: "below-zero", heldQuantity: 0 })).toBe(
      "Stock changed while this row was importing. Nothing was changed. Upload this row again.",
    );
  });
});
