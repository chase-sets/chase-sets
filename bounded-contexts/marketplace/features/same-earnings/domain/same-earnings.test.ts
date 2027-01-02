import { describe, expect, it } from "vitest";
import {
  chaseSetsEarnings,
  sameEarningsPrices,
  type ChannelFees,
  type ChaseSetsTerms,
  type EarningsChannel,
  type SameEarningsRules,
} from "./same-earnings";

const tcgplayer: ChannelFees = {
  asOf: "2027-01-02",
  itemFees: [{ bps: 1_075, capMinor: 7_500 }],
  totalFeeBps: 250,
  totalFeeAbove: null,
  orderFeeMinor: 30,
  orderFeeAbove: null,
  buyerTaxBps: 750,
  buyerPostage: { letterMinor: 149, parcelMinor: 499, freeFromMinor: 500 },
};
const ebay: ChannelFees = {
  asOf: "2027-01-02",
  itemFees: [],
  totalFeeBps: 1_325,
  totalFeeAbove: { aboveMinor: 750_000, bps: 235 },
  orderFeeMinor: 30,
  orderFeeAbove: { aboveMinor: 1_000, amountMinor: 40 },
  buyerTaxBps: 750,
  buyerPostage: { letterMinor: 0, parcelMinor: 0, freeFromMinor: null },
};
const rules: SameEarningsRules = {
  restOfOrderMinor: 800,
  mostBelowBps: 2_500,
  lowestPriceMinor: null,
  fees: { tcgplayer, ebay },
};
const raw: ChaseSetsTerms = {
  salesFeeBps: 299,
  salesFeeFixedMinor: 0,
  salesFeeCapMinor: 2_500,
  shippingAllowanceBps: 500,
  orderProtectionBps: 100,
  letterMinor: 149,
  letterUpToMinor: 5_000,
  parcelMinor: 499,
};
const slab: ChaseSetsTerms = { ...raw, letterMinor: null };

describe("the same earnings on every channel", () => {
  it.each([
    [46, 47, 36],
    [500, 510, 405],
    [3_000, 3_038, 2_672],
    [30_000, 30_294, 27_019],
  ])("prices a raw card at %i cents on TCGplayer", (priceMinor, onEbay, here) => {
    const prices = sameEarningsPrices({ channel: "tcgplayer", priceMinor }, [raw], rules);
    expect([prices.tcgplayer, prices.ebay, prices["chase-sets"]].map((each) => each.priceMinor)).toEqual([
      priceMinor,
      onEbay,
      here,
    ]);
    for (const each of Object.values(prices)) {
      expect(each.limit).toBeNull();
      expect(each.keepsMinor).toBeGreaterThanOrEqual(prices.tcgplayer.keepsMinor);
      expect(Math.abs(each.priceMinor - each.feesMinor + each.postageMinor - each.keepsMinor)).toBeLessThanOrEqual(1);
    }
  });

  it("prices a graded card from eBay, and says what a buyer pays for the card alone", () => {
    const prices = sameEarningsPrices({ channel: "ebay", priceMinor: 3_699 }, [slab], rules);
    expect(prices.ebay).toMatchObject({ priceMinor: 3_699, aloneMinor: 3_699 });
    expect(prices["chase-sets"].priceMinor).toBeLessThan(3_699);
    // A parcel for $4.99, less what Order Protection leaves of the allowance.
    const { priceMinor, aloneMinor } = prices["chase-sets"];
    expect(aloneMinor).toBe(priceMinor + 499 - (Math.floor(priceMinor / 20) - Math.ceil(priceMinor / 100)));
  });

  it("is never above the reference, never further below it than allowed, and never below the seller's lowest price", () => {
    const at = (changed: Partial<SameEarningsRules>, terms = raw) =>
      sameEarningsPrices({ channel: "tcgplayer", priceMinor: 500 }, [terms], { ...rules, ...changed });
    expect(at({ mostBelowBps: 1_000 })["chase-sets"]).toMatchObject({ priceMinor: 450, limit: "most-below" });
    expect(at({ lowestPriceMinor: 480 })["chase-sets"]).toMatchObject({ priceMinor: 480, limit: "lowest-price" });
    // Above the reference price it raises that one as well, and the others follow from there.
    const raised = at({ lowestPriceMinor: 600 });
    expect(raised).toMatchObject({
      "chase-sets": { priceMinor: 600, limit: "lowest-price" },
      tcgplayer: { priceMinor: 600, limit: "lowest-price" },
    });
    expect(raised.ebay.priceMinor).toBeGreaterThanOrEqual(600);
    expect(at({}, { ...raw, salesFeeBps: 3_000, salesFeeCapMinor: null })["chase-sets"]).toMatchObject({
      priceMinor: 500,
      limit: "never-above-reference",
    });
  });

  it("finds the lowest price that is allowed and enough, as trying every price does", () => {
    const channels = ["chase-sets", "tcgplayer", "ebay"] as const;
    const dearer = { ...raw, salesFeeBps: 600 };
    for (const [mostBelowBps, lowestPriceMinor] of [
      [10_000, null],
      [2_500, null],
      [500, null],
      [2_500, 480],
    ] as const)
      for (const restOfOrderMinor of [0, 300, 800, 4_900])
        for (const terms of [[raw], [slab], [raw, dearer], [{ ...raw, shippingAllowanceBps: 50 }]] as const)
          for (const channel of ["tcgplayer", "ebay"] as const)
            for (const priceMinor of [1, 2, 19, 46, 250, 499, 500, 670, 931, 1_200, 4_700, 5_100]) {
              const tried = { ...rules, mostBelowBps, lowestPriceMinor, restOfOrderMinor };
              const found = sameEarningsPrices({ channel, priceMinor }, terms, tried);
              const from = Math.max(priceMinor, lowestPriceMinor ?? 1);
              const floor = Math.max(1, from - Math.floor((from * mostBelowBps) / 1e4), lowestPriceMinor ?? 1);
              const target = keeps(channel, from, terms[0], tried);
              const isEnough = (other: EarningsChannel, price: number) =>
                (other === "chase-sets" ? terms : [terms[0]]).every(
                  (each) => keeps(other, price, each, tried) >= target - 1e-3,
                );
              for (const other of channels) {
                const label = `${channel} ${priceMinor} to ${other}, ${restOfOrderMinor} beside it, floor ${floor}`;
                let price = other === channel ? from : floor;
                const highest = other === "chase-sets" ? from : Infinity;
                while (price < highest && !isEnough(other, price)) price += 1;
                expect(found[other].priceMinor, label).toBe(price);
              }
            }
  });

  it("takes the next price that is enough when the lowest allowed one leaves less", () => {
    // On TCGplayer $4.97 is enough, but 25% below $6.70 is $5.03, where the buyer's postage is gone.
    const prices = sameEarningsPrices({ channel: "ebay", priceMinor: 670 }, [raw], { ...rules, restOfOrderMinor: 0 });
    expect(prices.tcgplayer).toMatchObject({ priceMinor: 664, limit: null });
    expect(prices.tcgplayer.keepsMinor).toBeGreaterThanOrEqual(prices.ebay.keepsMinor);
  });

  it("finds one price that is enough at every fee a listing is locked at", () => {
    // $9.66 is a cent short at the second lock and $9.67 at the first.
    const locks = [
      { ...raw, salesFeeBps: 300, shippingAllowanceBps: 300, salesFeeCapMinor: null },
      { ...raw, salesFeeBps: 100, salesFeeCapMinor: null },
    ] as const;
    const at = { ...rules, restOfOrderMinor: 0 };
    expect(sameEarningsPrices({ channel: "ebay", priceMinor: 1_280 }, locks, at)["chase-sets"].priceMinor).toBe(968);
  });

  it("rounds an order's allowance and protection as Ordering does", () => {
    // $4.06 alone: an allowance of 20 cents pays 5 cents of protection, and 15 cents of the $1.49 postage.
    expect(chaseSetsEarnings(406, raw, 0)).toMatchObject({ postageMinor: 134, feesMinor: 13 + 5, aloneMinor: 540 });
    // Half a percent covers 2 of the 5 cents, so the buyer pays the other 3.
    expect(chaseSetsEarnings(406, { ...raw, shippingAllowanceBps: 50 }, 0)).toMatchObject({
      postageMinor: 149,
      aloneMinor: 406 + 149 + 3,
    });
  });

  it("stays exact for the highest prices", () => {
    const { tcgplayer: there, ebay: other } = sameEarningsPrices(
      { channel: "tcgplayer", priceMinor: 25_000_000 },
      [slab],
      rules,
    );
    expect(there.keepsMinor).toBe(25_000_000 - 7_500 - 671_875 - 30);
    expect(other.keepsMinor).toBeGreaterThanOrEqual(there.keepsMinor);
  });
});

/** The same sale worked out apart, with ordinary fractions of a cent. */
function keeps(
  channel: EarningsChannel,
  price: number,
  terms: ChaseSetsTerms,
  { restOfOrderMinor, fees }: SameEarningsRules,
) {
  const order = price + restOfOrderMinor;
  const share = price / order;
  const letter = terms.letterMinor !== null && order <= terms.letterUpToMinor;
  if (channel === "chase-sets") {
    const fee = Math.min(
      Math.ceil((price * terms.salesFeeBps) / 1e4) + terms.salesFeeFixedMinor,
      terms.salesFeeCapMinor ?? Infinity,
    );
    const full = letter ? terms.letterMinor! : terms.parcelMinor;
    const allowance = Math.floor((order * terms.shippingAllowanceBps) / 1e4);
    const protection = Math.min(allowance, Math.ceil(order / 100));
    return price - fee - share * protection + share * Math.max(0, full - (allowance - protection));
  }
  const { itemFees, totalFeeBps, totalFeeAbove, orderFeeMinor, orderFeeAbove, buyerTaxBps, buyerPostage } =
    fees[channel];
  const free = buyerPostage.freeFromMinor !== null && order >= buyerPostage.freeFromMinor;
  const postage = free ? 0 : letter ? buyerPostage.letterMinor : buyerPostage.parcelMinor;
  const taxed = 1 + buyerTaxBps / 1e4;
  const total = (price + share * postage) * taxed;
  const lower = Math.max(0, total - (totalFeeAbove?.aboveMinor ?? Infinity));
  const fixed =
    orderFeeAbove && (order + postage) * taxed > orderFeeAbove.aboveMinor ? orderFeeAbove.amountMinor : orderFeeMinor;
  const items = itemFees.reduce(
    (sum, { bps, capMinor }) => sum + Math.min((price * bps) / 1e4, capMinor ?? Infinity),
    0,
  );
  return (
    price +
    share * postage -
    items -
    ((total - lower) * totalFeeBps + lower * (totalFeeAbove?.bps ?? 0)) / 1e4 -
    share * fixed
  );
}
