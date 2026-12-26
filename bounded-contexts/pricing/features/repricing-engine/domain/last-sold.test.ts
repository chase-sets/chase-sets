import { describe, expect, it } from "vitest";
import { resolveLastSold, type RepricingRecentSale } from "./last-sold";

const listing = { sellerAccountId: "acc_seller", currencyCode: "USD" };

/** Newest first: each sale is a day older than the one before it. */
function sales(...rows: readonly Partial<RepricingRecentSale>[]): RepricingRecentSale[] {
  return rows.map((row, index) => ({
    amount: "10.00",
    currencyCode: "USD",
    soldAt: new Date(Date.UTC(2026, 6, 17 - index)).toISOString(),
    sellerAccountId: "acc_other",
    buyerAccountId: `acc_buyer_${index}`,
    ...row,
  }));
}

describe("last-sold anchor", () => {
  it.each([
    ["a very high newest sale", ["900.00", "10.00", "11.00"], "11.00"],
    ["a very low newest sale", ["0.01", "10.00", "11.00"], "10.00"],
    ["amounts that sort differently as text", ["9.00", "100.00", "20.00"], "20.00"],
    ["an older fourth sale", ["10.00", "11.00", "12.00", "900.00"], "11.00"],
  ])("takes the middle of the three newest sales with %s", (_name, amounts, expected) => {
    const recent = sales(...amounts.map((amount) => ({ amount })));
    expect(resolveLastSold(recent, listing)).toEqual({
      state: "present",
      amount: expected,
      sales: recent.slice(0, 3).map(({ amount, soldAt }) => ({ amount, soldAt })),
    });
  });

  it("counts each buyer once, by their newest sale", () => {
    const recent = sales(
      { amount: "50.00", buyerAccountId: "acc_repeat" },
      { amount: "51.00", buyerAccountId: "acc_repeat" },
      { amount: "10.00" },
      { amount: "11.00" },
    );
    expect(resolveLastSold(recent, listing)).toMatchObject({
      state: "present",
      amount: "11.00",
      sales: [{ amount: "50.00" }, { amount: "10.00" }, { amount: "11.00" }],
    });
    expect(resolveLastSold(recent.slice(0, 3), listing)).toEqual({ state: "absent", reason: "too-few-sales" });
  });

  it("passes over the seller's own sales and purchases, for that seller only", () => {
    const recent = sales(
      { amount: "90.00", sellerAccountId: "acc_seller" },
      { amount: "80.00", buyerAccountId: "acc_seller" },
      { amount: "10.00" },
      { amount: "11.00" },
      { amount: "12.00" },
    );
    expect(resolveLastSold(recent, listing)).toMatchObject({ amount: "11.00" });
    expect(resolveLastSold(recent, { ...listing, sellerAccountId: "acc_third" })).toMatchObject({ amount: "80.00" });
    expect(resolveLastSold(recent.slice(0, 2), listing)).toEqual({ state: "absent" });
  });

  it("never uses a sale without the listing's currency, and says so when that leaves too few", () => {
    const usable = [{ amount: "10.00" }, { amount: "11.00" }, { amount: "12.00" }];
    expect(resolveLastSold(sales({ currencyCode: null }, { currencyCode: "EUR" }, ...usable), listing)).toMatchObject({
      state: "present",
      amount: "11.00",
    });
    expect(
      resolveLastSold(sales({ currencyCode: null }, { currencyCode: "EUR" }, ...usable.slice(1)), listing),
    ).toEqual({ state: "currency-incomplete" });
    expect(resolveLastSold(sales({ currencyCode: "EUR" }, ...usable.slice(1)), listing)).toEqual({
      state: "currency-mismatch",
    });
  });
});
