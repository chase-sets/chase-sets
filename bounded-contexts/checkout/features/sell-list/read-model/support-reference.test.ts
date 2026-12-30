import { describe, expect, it } from "vitest";
import { confirmationIdsFromSellListSupportReference, sellListConfirmationSupportReference } from "./support-reference";

describe("Sell List confirmation support references", () => {
  it("derives a customer-safe support reference from the confirmation id", () => {
    expect(sellListConfirmationSupportReference("slc_chk_sell_1")).toBe("CS-SL-CHK_SELL_1");
  });

  it("resolves a support reference back to the owned confirmation id", () => {
    expect(confirmationIdsFromSellListSupportReference("CS-SL-CHK_SELL_1")).toEqual(["slc_chk_sell_1"]);
  });

  it.each([
    "slc_chk_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "slc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "slc_chk_01arz3ndektsv4rrffq69g5fav",
  ])("finds %s, whichever way its ULID is written", (id) => {
    const reference = sellListConfirmationSupportReference(id);
    expect(confirmationIdsFromSellListSupportReference(reference)).toContain(id);
    expect(confirmationIdsFromSellListSupportReference(reference.toLowerCase())).toContain(id);
  });

  it("does not treat raw confirmation ids as support references", () => {
    expect(confirmationIdsFromSellListSupportReference("slc_chk_sell_1")).toEqual([]);
  });

  it("rejects malformed support reference suffixes", () => {
    expect(confirmationIdsFromSellListSupportReference("CS-SL-CHK/SELL/1")).toEqual([]);
  });
});
